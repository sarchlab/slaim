/**
 * Task sources: services from which slaim fetches work for a user. slaim is
 * always the one who asks; what it asks and how a service answers is in
 * docs/task-sources.md.
 *
 * A source gives slaim runs. Each becomes a task of the user's; those of one
 * job of the source go into one job here. While slaim has a run, it renews
 * the run's lease; when the task has ended, it reports the run and is done
 * with it: whether to try again is for the source to say, with another run.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { filesOn } from "./accounts.ts";
import { newSecret } from "./auth.ts";
import { runDir, type Machine, type NewTask, type Source, type SourceCall, type SourceRun, type Store } from "./db.ts";
import { usageInput } from "./dispatcher.ts";
import { collect, readAll, readOne, type Attempt, type Report } from "./source-results.ts";
import { transferScope, type Executor, type Target } from "./executor/types.ts";
import { inputDir, isRelativePath } from "./inputs.ts";
import { Outside, type Answer } from "./outside.ts";
import type { PolicyEngine } from "./policy/engine.ts";
import { cancelTask } from "./policy/events.ts";
import { redactor } from "./policy/redact.ts";
import { rooms } from "./scheduler.ts";
import { maskKey } from "./settings.ts";
import { aboutJobSchema, clash, newTask, resourcesSchema, taskSchema } from "./submission.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** How often slaim looks what there is to do. */
const LOOK_MS = 2 * SECOND;
/** For how long a run is slaim's unless slaim renews that, which it does three times as often. */
export const LEASE_SECONDS = 45 * 60;
const RENEW_MS = (LEASE_SECONDS * SECOND) / 3;
/** After a call that failed, or found nothing: at first so long, then twice as long each time, up to the second one. */
const PAUSE: [number, number] = [MINUTE, 5 * MINUTE];
/** The same after a run's end could not be told, which others need not wait for. */
const RUN_PAUSE: [number, number] = [MINUTE, 15 * MINUTE];
/** For so long after the first read that failed a machine may come back with a run's files, while the lease is renewed. Not after the run's end: many results may wait for their turn. */
const AWAY_MS = HOUR;
/** How long to wait before looking again whether slaim could use more work. */
const ENOUGH_MS = 10 * SECOND;
/** The most runs that one call asks for. */
const MAX_CLAIM = 100;
/** So many runs of a source may wait for a machine even while the cluster is busy: the policy agent must know of them to weigh them against other work. */
const ALWAYS_WAITING = 10;
/** Work for so long is kept waiting, by how much ended in as long. */
const AHEAD_MS = 30 * MINUTE;
/** So many runs' ends are told to a source at a time. */
const REPORTS_AT_ONCE = 4;
export { MAX_RESULT_BYTES } from "./executor/results.ts";
/** For so long a job is kept open for more runs of the source after the last. */
const JOB_OPEN_MS = 24 * HOUR;
const CALL_MS = 2 * MINUTE;
const FETCH_MS = HOUR;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** The pauses before a file that could not be fetched is asked for again. */
const FETCH_PAUSES_MS = [5 * SECOND, 30 * SECOND];

const claimAnswer = z.object({
  jobs: z.record(z.string(), z.unknown()).default({}),
  // Of a list that is too long no entry is looked at: millions of wrong ones, each with an error of its own, would take all of the head's memory.
  runs: z.array(z.looseObject({ id: z.string().min(1).max(200).refine((s) => s.isWellFormed(), "must be valid Unicode"), job: z.string() })).max(MAX_CLAIM),
});
type OfferedRun = z.infer<typeof claimAnswer>["runs"][number];

const filePath = z.string().refine(isRelativePath, "not a plain relative path");
/** Whether the head can keep a job's file at this path. macOS takes 1024 bytes in all, with the directories above it. */
const isJobFile = (path: string): boolean => isRelativePath(path) && path.split("/").every((s) => Buffer.byteLength(s) <= 255) && Buffer.byteLength(path) <= 800;
export const offeredJobSchema = z.strictObject({
  ...aboutJobSchema.shape,
  files: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/, "not 64 hexadecimal digits in lower case"))
    .refine((files) => Object.keys(files).every(isJobFile), "a file's path is not a plain relative path of at most 255 bytes between slashes and 800 in all").default({}),
});
export const offeredRunSchema = z.strictObject({
  id: z.string(),
  job: z.string(),
  ...taskSchema.shape,
  resources: resourcesSchema.required({ cores: true, memoryMb: true }),
  results: z.array(filePath).max(100).default([]),
});

/** A source as the API returns it: the token is write-only. */
export interface SourceView extends Omit<Source, "user" | "token"> {
  tokenHint: string;
  /** Its runs that are not settled: they wait for a machine, their files being fetched among them; run; or have ended, and the source is still to be told. */
  runs: { waiting: number; running: number; ended: number };
}

/** Why slaim does not take a run: the source is told. */
class Refusal extends Error {}

/** When what failed, or need not be done all the time, is next to be done. What is not in here is due. */
class Pauses {
  private until = new Map<string, { at: number; ms: number }>();

  isOver(key: string): boolean {
    return (this.until.get(key)?.at ?? 0) <= Date.now();
  }

  set(key: string, ms: number): void {
    this.until.set(key, { at: Date.now() + ms, ms: 0 });
  }

  /** Each in a row is twice as long as the one before, up to `most`. */
  longer(key: string, [first, most]: [number, number]): void {
    const ms = Math.min((this.until.get(key)?.ms ?? 0) * 2 || first, most);
    this.until.set(key, { at: Date.now() + ms, ms });
  }

  end(key: string): void {
    this.until.delete(key);
  }

  /** Ends all that there are about a source. */
  endAll(sourceId: number): void {
    for (const key of this.until.keys()) if (key.startsWith(`${sourceId}/`)) this.until.delete(key);
  }
}

const waits = ({ state }: SourceRun): boolean => state === "queued" || state === "pending";

/** What an error says, on one line. */
const reasonOf = (e: unknown): string => {
  const { message, code } = e as NodeJS.ErrnoException;
  return (message || code || String(e)).replace(/\s+/g, " ").trim();
};

/** Text for people of which a part may come from a source: cut to a bearable length, and without the token, which the source may repeat. That goes first, or a part of it could stay at the cut. */
const shown = ({ token }: Pick<Source, "token">, text: string, most: number): string => redactor([token])(text).slice(0, most);

/** The first things that are wrong with what a source gave: there can be as many as it has entries. */
const faults = ({ issues }: z.ZodError): string => z.prettifyError({ issues: issues.slice(0, 5) });

export interface SourcesContext {
  dataDir: string;
  store: Store;
  executor: Executor;
  target: (machine: Machine, user: string) => Target;
  policy: Pick<PolicyEngine, "emit" | "status">;
  publicUrl: string;
  /** Whether sources and files may be in the head's own network. */
  anywhere: boolean;
  /** Called when running tasks were cancelled. */
  killsWaiting: () => void;
  /** In place of `FETCH_PAUSES_MS`; tests pass short ones. */
  fetchPausesMs?: number[] | undefined;
}

export class Sources {
  private ctx: SourcesContext;
  private outside: Outside;
  private timer: NodeJS.Timeout | null = null;
  private stopping = new AbortController();
  private pauses = new Pauses();
  private reporting = new Map<number, Reports>();
  /** Until when to try again to read the files of runs, by their id in the database, whose last read failed. A restart of the head gives them the time anew. */
  private giveUpAt = new Map<number, number>();
  /** What is being done now, by a key that says what: nothing is done twice at the same time. */
  private underWay = new Map<string, Promise<void>>();
  /** Runs that slaim was given and whose files it is still fetching, by source. They are not in the database: if the head stops, their leases end. */
  private fetching = new Map<number, Set<string>>();

  constructor(ctx: SourcesContext) {
    this.ctx = ctx;
    this.outside = new Outside(ctx.anywhere);
  }

  start(): void {
    const look = () => {
      try {
        this.look();
      } catch (e) {
        console.error("looking after task sources failed:", e);
      }
    };
    this.timer = setInterval(look, LOOK_MS);
    look();
  }

  /** Resolves when nothing is under way. */
  async settled(): Promise<void> {
    while (this.underWay.size > 0) await Promise.all(this.underWay.values());
  }

  /** Nothing new is begun, and calls and transfers are broken off: what was not told yet is told after the next start. */
  closing(): void {
    if (this.timer) clearInterval(this.timer);
    this.stopping.abort();
  }

  async stop(): Promise<void> {
    this.closing();
    await this.settled();
    await this.outside.close();
  }

  // ---- what users do with their sources

  views(user: string): SourceView[] {
    return this.ctx.store.listSources(user).map(({ user: _, token, ...source }) => {
      const open = this.ctx.store.openSourceRuns(source.id);
      const waiting = open.filter(waits).length;
      const running = open.filter((r) => r.state === "running").length;
      return { ...source, tokenHint: maskKey(token), runs: { waiting: waiting + this.fetchingFor(source.id), running, ended: open.length - waiting - running } };
    });
  }

  /** The base address as it is stored. Throws, with the reason, if it can be none. */
  baseUrl(text: string): string {
    const url = this.outside.url(text);
    if (url.search || url.hash) throw new Error("the address must not have a “?” or “#” in it: Slaim adds /claim, /artifacts, /renew and /report to it");
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  }

  /**
   * Renews no runs at all, which shows whether address and token are right
   * and changes nothing there. Returns what is wrong with the answer; null if
   * nothing is.
   */
  check(source: Pick<Source, "url" | "token">): Promise<string | null> {
    return this.renewRuns(source, []).then(() => null, (e: unknown) => this.explain(source, e));
  }

  /** Checks a source and notes how that went. If all is well, whatever waits for a pause to end need not wait any more. */
  async checkNow(source: Source): Promise<void> {
    try {
      await this.renewRuns(source, []);
    } catch (e) {
      return this.failed(source, "renew", e);
    }
    this.ctx.store.noteSourceCall(source.id, "renew", null);
    this.pauses.endAll(source.id);
  }

  /** Cancels what the source gave and has not ended, closes its jobs, and forgets it: it is not called again. */
  remove(id: number): void {
    const { store } = this.ctx;
    store.transaction(() => {
      for (const run of store.openSourceRuns(id)) this.settle(run);
      for (const jobId of store.openSourceJobs(id)) store.closeJob(jobId);
      store.deleteSource(id);
    });
    this.pauses.endAll(id);
    this.ctx.killsWaiting();
  }

  // ---- what slaim does with them all the time

  /** Begins all that is due. */
  look(): void {
    if (this.stopping.signal.aborted) return;
    for (const source of this.ctx.store.listSources()) {
      this.begin(source, "renew", () => this.renew(source));
      // While a renewal is due, under way or has failed, no more is asked for. When slaim or the service was away, leases may be over:
      // asked for work, the service would find that and give out again what slaim still has.
      if (!this.pauses.isOver(`${source.id}/renew`) && !source.errors.renew) this.begin(source, "claim", () => this.claim(source));
      this.report(source);
    }
    if (this.pauses.isOver("close")) {
      this.pauses.set("close", 10 * MINUTE);
      for (const jobId of this.ctx.store.idleSourceJobs(Date.now() - JOB_OPEN_MS)) this.ctx.store.closeJob(jobId);
    }
  }

  /** Does one of the calls, if it is due and not under way; if it fails, that is noted and it pauses. */
  private begin(source: Source, call: SourceCall, work: () => Promise<void>): void {
    const key = `${source.id}/${call}`;
    if (this.underWay.has(key) || !this.pauses.isOver(key)) return;
    this.track(key, work().catch((e) => this.failed(source, call, e)));
  }

  private track(key: string, work: Promise<void>): void {
    const tracked = work.catch((e) => console.error(`task source, ${key}:`, e)).finally(() => {
      if (this.underWay.get(key) === tracked) this.underWay.delete(key);
    });
    this.underWay.set(key, tracked);
  }

  private failed(source: Source, call: SourceCall, e: unknown): void {
    if (this.stopping.signal.aborted) return;
    this.pauses.longer(`${source.id}/${call}`, PAUSE);
    this.ctx.store.noteSourceCall(source.id, call, this.explain(source, e));
  }

  /** What went wrong, as the user or the source is told. */
  private explain = (source: Pick<Source, "token">, e: unknown): string => shown(source, reasonOf(e), 1000);

  /**
   * Calls the source and gives its answer, whose body is still to be read, if
   * its status is one of success or one of `also`. Throws, with the reason,
   * for any other, and if there is no answer. A redirect is not followed: the
   * token goes to no other address than the one it is for.
   */
  private async call(source: Pick<Source, "url" | "token">, call: SourceCall, body: unknown, also: number[] = []): Promise<Answer> {
    const answer = await this.outside.send(this.outside.url(`${source.url}/${call}`), {
      method: "POST",
      headers: { authorization: `Bearer ${source.token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([this.stopping.signal, AbortSignal.timeout(CALL_MS)]),
    });
    const { statusCode: status, headers: { location } } = answer;
    if ((status >= 200 && status < 300) || also.includes(status)) return answer;
    // The text helps whoever writes the service, but the status counts, also if the text does not come to an end.
    const text = await readAll(answer.body, MAX_ANSWER_BYTES).catch(() => null);
    // Of the address only as much as cannot well have the token in it, encoded.
    throw new Error(`it answered ${status}${location ? `, a redirect to ${String(location).split(/[?#]/, 1)[0]}, which Slaim does not follow` : ""}${text?.length ? `: ${shown(source, text.toString(), 300)}` : ""}`);
  }

  /** Calls the source for an answer in JSON. It may be as large as what was sent: to a renewal it can name every run again. */
  private async ask<T>(source: Pick<Source, "url" | "token">, call: SourceCall, body: unknown, schema: z.ZodType<T>): Promise<T> {
    const most = Math.max(MAX_ANSWER_BYTES, Buffer.byteLength(JSON.stringify(body)));
    const text = (await readAll((await this.call(source, call, body)).body, most))?.toString();
    if (text === undefined) throw new Error(`the answer is larger than ${Math.ceil(most / 1024 / 1024)} MB`);
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`the answer is not JSON: ${shown(source, text, 300)}`);
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new Error(`the answer is not as it should be: ${faults(parsed.error)}`);
    return parsed.data;
  }

  private async claimRuns(source: Source, max: number): Promise<z.infer<typeof claimAnswer>> {
    const answer = await this.ask(source, "claim", { max, leaseSeconds: LEASE_SECONDS }, claimAnswer);
    if (answer.runs.length > max) throw new Error(`it gave ${answer.runs.length} runs, though Slaim asked for at most ${max}`);
    return answer;
  }

  private renewRuns(source: Pick<Source, "url" | "token">, runs: { id: string; state: string }[]): Promise<{ gone: string[] }> {
    const answer = z.object({ gone: z.array(z.string()).max(runs.length, `more ids than the ${runs.length} that Slaim named`) });
    return this.ask(source, "renew", { leaseSeconds: LEASE_SECONDS, runs }, answer);
  }

  // ---- taking runs

  private async claim(source: Source): Promise<void> {
    const key = `${source.id}/claim`;
    const max = this.wanted(source);
    if (max === 0) return this.pauses.set(key, ENOUGH_MS);
    const { jobs, runs } = await this.claimRuns(source, max);
    this.ctx.store.noteSourceCall(source.id, "claim", null);
    const mine = this.fetching.get(source.id) ?? new Set();
    this.fetching.set(source.id, mine);
    const added = runs.filter((r) => !mine.has(r.id) && !this.ctx.store.knowsSourceRun(source.id, r.id) && mine.add(r.id));
    if (added.length === 0) this.pauses.longer(key, PAUSE);
    // It has no more for now. After a full answer the next look asks again.
    else if (runs.length < max) this.pauses.set(key, MINUTE);
    else this.pauses.end(key);
    for (const [name, ofJob] of Map.groupBy(added, (r) => r.job)) {
      // One after the other, so that a file which several claims name for a job is fetched once.
      const taking = `${source.id}/take/${name}`;
      const before = this.underWay.get(taking);
      this.track(taking, (async () => {
        await before;
        await this.take(source, name, jobs[name], ofJob);
      })());
    }
  }

  /**
   * How many runs to ask for: as many as could start now, or as ended in the
   * last half hour if that is more, less those that wait already, whosever
   * they are; but always so many that a few of this source wait.
   */
  private wanted({ id }: Source): number {
    const { store, policy } = this.ctx;
    const source = store.getSource(id);
    const { enabled, failing } = policy.status;
    // Without the policy agent nothing would start.
    if (!source || source.paused || !enabled || failing) return 0;
    const waiting = store.openSourceRuns(id).filter(waits).length + this.fetchingFor(id);
    const allWaiting = store.countWaiting() + [...this.fetching.values()].reduce((n, runs) => n + runs.size, 0);
    const usable = Math.max(this.fitsNow(source), store.countFinishedSince(Date.now() - AHEAD_MS));
    return Math.min(Math.max(usable - allWaiting, ALWAYS_WAITING - waiting, 0), MAX_CLAIM);
  }

  /** Roughly how many runs like the source's latest could start now on the machines that its user can use. */
  private fitsNow({ id, user }: Source): number {
    const { store } = this.ctx;
    const need = store.usualNeedOf(id);
    if (!need) return 0;
    const closed = new Set(store.listMachines().filter((m) => m.slurm && !store.hasSlurmAccess(m, user)).map((m) => m.name));
    const input = usageInput(store);
    const left = rooms(input);
    return input.machines.filter((m) => m.schedulable && !closed.has(m.name)).reduce((n, m) => {
      const { unbooked, measured } = left.get(m.name)!;
      const fits = Math.min(
        Math.min(unbooked.cores, measured.cores) / need.cores,
        Math.min(unbooked.memoryMb, measured.memoryMb) / need.memoryMb,
        need.gpus > 0 ? unbooked.gpus / need.gpus : Infinity,
      );
      return n + Math.max(0, Math.floor(fits));
    }, 0);
  }

  private fetchingFor = (sourceId: number): number => this.fetching.get(sourceId)?.size ?? 0;

  /** Whether slaim still wants these runs: the source may be removed while their files are fetched, or say that they are not slaim's any more. */
  private stillMine(source: Source, runs: OfferedRun[]): OfferedRun[] {
    if (this.stopping.signal.aborted || !this.ctx.store.getSource(source.id)) return [];
    return runs.filter((r) => this.fetching.get(source.id)?.has(r.id));
  }

  /** Makes tasks of runs that belong to one job of the source, once the job's files are here; or refuses them. */
  private async take(source: Source, name: string, offered: unknown, runs: OfferedRun[]): Promise<void> {
    const { store } = this.ctx;
    const refuse = (refused: OfferedRun[], reason: string) => {
      for (const r of this.stillMine(source, refused)) {
        store.addRefusedRun(source.id, r.id, reason);
        // Refused once is enough, if all runs of the job are to be refused later.
        this.fetching.get(source.id)?.delete(r.id);
        // Or a source all of whose runs are wrong would be emptied in no time.
        this.pauses.set(`${source.id}/claim`, MINUTE);
      }
    };
    /** Those fetched so far, by their paths. */
    const staged = new Map<string, string>();
    try {
      if (offered === undefined) throw new Refusal(`the answer has nothing about the run's job under "jobs"`);
      const job = parseOffer(offeredJobSchema, offered, "the run's job: ");
      const tasks = new Map<OfferedRun, { runId: string; results: string[]; task: NewTask }>();
      for (const run of runs) {
        try {
          const { id: runId, job: _, results, ...task } = parseOffer(offeredRunSchema, run);
          tasks.set(run, { runId, results: [...new Set(results)], task: newTask(task, { defaultResources: {}, defaultEstimateMinutes: null, defaultInputs: {} }) });
        } catch (e) {
          refuse([run], this.explain(source, e instanceof Refusal ? e : `the run ${reasonOf(e)}`));
        }
      }
      // What the job has is looked up anew after every file: its owner may close it meanwhile, and then a new one needs them all.
      for (;;) {
        const wanted = this.stillMine(source, [...tasks.keys()]);
        if (wanted.length === 0) return;
        const has = store.sourceJob(source.id, name)?.files ?? {};
        const changed = Object.keys(job.files).find((path) => Object.hasOwn(has, path) && has[path] !== job.files[path]);
        if (changed !== undefined) throw new Refusal(`the file ${changed} had another SHA-256 before: a job's files cannot be changed. Give a changed file another path, or the job another key`);
        // To macOS, one name written in two ways of Unicode is one name.
        const clashing = clash([...new Set([...Object.keys(has), ...Object.keys(job.files)])].map((path) => path.normalize("NFC")));
        if (clashing) throw new Refusal(`the job has the files ${clashing}`);
        const missing = Object.entries(job.files).find(([path]) => !Object.hasOwn(has, path) && !staged.has(path));
        if (!missing) return this.add(source, name, job, staged, wanted.map((r) => tasks.get(r)!));
        staged.set(missing[0], await this.fetchFile(source, missing[0], missing[1], () => this.stillMine(source, wanted).length > 0));
      }
    } catch (e) {
      if (e instanceof Refusal) refuse(runs, this.explain(source, e));
      else {
        if (!this.stopping.signal.aborted) console.error(`task source ${source.id}: runs could not be taken:`, e);
        this.failed(source, "claim", new Error("Slaim could not take the runs it was given, through no fault of theirs: an admin finds the reason in its log"));
      }
    } finally {
      for (const r of runs) this.fetching.get(source.id)?.delete(r.id);
      await Promise.all([...staged.values()].map((file) => rm(file, { force: true })));
    }
  }

  /** Puts the fetched files among the job's uploads, and adds the tasks to it; if there is no such job yet, or it takes no more tasks, to a new one. */
  private add(source: Source, name: string, job: z.infer<typeof offeredJobSchema>, staged: Map<string, string>, runs: { runId: string; results: string[]; task: NewTask }[]): void {
    const { store, policy, dataDir } = this.ctx;
    const known = store.sourceJob(source.id, name)?.jobId;
    const jobId = known ?? store.transaction(() => {
      const id = store.createJob({
        user: source.user, name: job.name, intent: job.intent.trim(),
        os: job.constraints.os ?? null, arch: job.constraints.arch ?? null, labels: job.constraints.labels,
        token: newSecret("job"), held: false, acceptsTasks: true, tasks: [],
      });
      store.addSourceJob(source.id, name, id);
      return id;
    });
    for (const [path, file] of staged) {
      const to = join(inputDir(dataDir, { id: jobId, user: source.user }), path);
      mkdirSync(dirname(to), { recursive: true });
      renameSync(file, to);
    }
    store.transaction(() => {
      store.addSourceFiles(jobId, Object.fromEntries([...staged.keys()].map((path) => [path, job.files[path]!])));
      store.addSourceRuns(source.id, jobId, runs);
      policy.emit(known === undefined ? store.jobSubmitted(store.getJob(jobId)!) : { type: "tasks_queued", jobId, tasks: runs.length });
    });
  }

  /** Fetches a job's file from the source into the staging directory and checks it. Throws a `Refusal` if it cannot be had, is not the one that was meant, or is not wanted any more. */
  private async fetchFile(source: Source, path: string, sha256: string, wanted: () => boolean): Promise<string> {
    const goOn = () => {
      if (!wanted()) throw new Refusal("no run needs it any more");
    };
    const staging = join(this.ctx.dataDir, "staging");
    await mkdir(staging, { recursive: true });
    const staged = join(staging, randomBytes(8).toString("hex"));
    const pauses = [...(this.ctx.fetchPausesMs ?? FETCH_PAUSES_MS)];
    for (;;) {
      try {
        const hash = createHash("sha256");
        // A stream to the file could make it only after it was to be removed again, if the transfer breaks off early.
        const file = await open(staged, "w");
        try {
          for await (const chunk of await this.open(source, sha256, goOn)) {
            goOn();
            hash.update(chunk);
            await file.writeFile(chunk);
          }
        } finally {
          await file.close();
        }
        const found = hash.digest("hex");
        if (found !== sha256) throw new Refusal(`the file ${path} has the SHA-256 ${found}, not ${sha256}`);
        return staged;
      } catch (e) {
        await rm(staged, { force: true });
        this.stopping.signal.throwIfAborted();
        if (e instanceof Refusal) throw e;
        const pause = pauses.shift();
        if (pause === undefined) throw new Refusal(`the file ${path} could not be fetched: ${reasonOf(e)}`);
        await sleep(pause, undefined, { signal: this.stopping.signal });
      }
    }
  }

  /**
   * Asks the source for the file with this checksum. Unlike with the other
   * calls, a redirect is followed, as the file may be elsewhere; the token
   * goes along only to addresses below the base address. `goOn` is called
   * before each request and throws if there is to be none.
   */
  private async open(source: Source, sha256: string, goOn: () => void): Promise<Readable> {
    const base = new URL(`${source.url}/`);
    // With the token of the moment: it may have been changed since the run was claimed.
    const headers = (url: URL): Record<string, string> =>
      url.origin === base.origin && url.pathname.startsWith(base.pathname) ? { authorization: `Bearer ${this.ctx.store.getSource(source.id)!.token}` } : {};
    const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(FETCH_MS)]);
    const answer: Answer = await this.outside.get(this.outside.url(`${source.url}/artifacts/${sha256}`), (to) => (goOn(), headers(to)), signal);
    if (answer.statusCode === 200) return answer.body;
    await answer.body.dump();
    throw new Error(`the answer was ${answer.statusCode}`);
  }

  // ---- keeping them

  private async renew(source: Source): Promise<void> {
    const { store } = this.ctx;
    const open = store.openSourceRuns(source.id);
    const runs = [
      ...open.map((r) => ({ id: r.runId, state: waits(r) ? "waiting" : "running" })),
      ...[...(this.fetching.get(source.id) ?? [])].map((id) => ({ id, state: "waiting" })),
    ];
    // Without any it is only asked after a failure, to see that it is over.
    if (runs.length > 0 || source.errors.renew) {
      const { gone } = await this.renewRuns(source, runs);
      store.noteSourceCall(source.id, "renew", null);
      // Not one that a claim brought meanwhile: the source was not asked about that.
      const sent = new Set(runs.map((r) => r.id));
      const lost = new Set(gone.filter((id) => sent.has(id)));
      for (const id of lost) this.fetching.get(source.id)?.delete(id);
      store.transaction(() => {
        for (const run of store.openSourceRuns(source.id)) if (lost.has(run.runId)) this.settle(run);
      });
      if (lost.size > 0) this.ctx.killsWaiting();
    }
    this.pauses.set(`${source.id}/renew`, RENEW_MS);
  }

  /** The run is not slaim's any more: its task is cancelled, and the source is told nothing. */
  private settle(run: SourceRun): void {
    const { store, policy } = this.ctx;
    store.settleSourceRun(run.id);
    this.giveUpAt.delete(run.id);
    if (run.taskId !== null) cancelTask(store, (e) => policy.emit(e), run.taskId);
  }

  // ---- telling what came of them

  /** Capture the attempt and its file access. A later look may see a different attempt or account. */
  private attempt(source: Source, run: SourceRun): Attempt {
    const { store, target } = this.ctx;
    if (run.taskId === null) return { run, dir: "", machine: null, scope: "" };
    const task = store.getTask(run.taskId)!;
    const job = { id: task.jobId, user: source.user };
    const dir = runDir(job, task);
    const attempt = { run, dir, machine: task.machine, giveUpAt: this.giveUpAt.get(run.id), scope: "" };
    if (task.state === "cancelled" || !run.results.length) return attempt;
    const worker = filesOn(store, task, job);
    if (typeof worker === "string") return { ...attempt, target: worker };
    try {
      const to = target(worker, job.user);
      return { ...attempt, target: to, scope: to.transfer ? transferScope(to) : `machine/${worker.name}` };
    } catch {
      // A transfer host not yet verified for this user is like an unreachable one.
      return { ...attempt, target: null, scope: "unreachable" };
    }
  }

  /** A slow endpoint must not occupy HTTP slots or keep the next look from collecting on another endpoint. */
  private report(source: Source): void {
    const { store } = this.ctx;
    const key = `${source.id}/report`;
    if (!this.pauses.isOver(key)) return;
    const pending = this.reporting.get(source.id) ?? new Reports();
    if (pending.closed) return;
    const ended = store.openSourceRuns(source.id, { ended: true });
    const due = ended.filter((r) => !pending.runs.has(r.id) && this.pauses.isOver(`${source.id}/run/${r.id}`));
    if (!ended.length && source.errors.report) store.noteSourceCall(source.id, "report", null);
    const groups = Map.groupBy(due.map((run) => this.attempt(source, run)), (a) => a.scope);
    for (const [scope, attempts] of groups) {
      if (pending.scopes.has(scope)) continue;
      this.reporting.set(source.id, pending);
      pending.scopes.add(scope);
      for (const { run } of attempts) pending.runs.add(run.id);
      const work = this.reportGroup(source, pending, attempts).catch((e) => {
        if (!pending.closed) this.failed(source, "report", e);
        pending.closed = true;
      }).finally(() => {
        pending.scopes.delete(scope);
        for (const { run } of attempts) pending.runs.delete(run.id);
        if (pending.scopes.size) return;
        this.reporting.delete(source.id);
        if (pending.closed || !store.getSource(source.id)) return;
        this.pauses.end(key);
        if (!store.openSourceRuns(source.id, { ended: true }).length) store.noteSourceCall(source.id, "report", null);
      });
      this.track(`${key}/${attempts[0]!.run.id}`, work);
    }
  }

  private async reportGroup(source: Source, pending: Reports, attempts: Attempt[]): Promise<void> {
    const { store, executor } = this.ctx;
    const signal = this.stopping.signal;
    const wanted = () => !pending.closed && !signal.aborted && !!store.getSource(source.id);
    const send = (report: Report) => pending.send(async () => {
      const { run } = report.attempt;
      if (!wanted() || !store.isOpenSourceRun(run.id)) return;
      const pause = `${source.id}/run/${run.id}`;
      if (!report.unread) this.giveUpAt.delete(run.id);
      else if (!this.giveUpAt.has(run.id)) this.giveUpAt.set(run.id, Date.now() + AWAY_MS);
      try {
        if (!report.retry) {
          const end = this.endOf(source, report);
          if (!end) return; // reassigned, cancelled or no longer authorized
          // A 409 or 410 also settles this run: the source no longer wants it.
          const { body } = await this.call(source, "report", end, [409, 410]);
          void body.dump();
          store.settleSourceRun(run.id);
          this.giveUpAt.delete(run.id);
          this.pauses.end(pause);
          return;
        }
      } catch (e) {
        if (!store.getSource(source.id)) return;
        if ((await this.check(source)) !== null) {
          if (!pending.closed) this.failed(source, "report", e);
          pending.closed = true;
          return;
        }
        store.noteSourceCall(source.id, "report", this.explain(source, new Error(`run ${run.runId}: ${reasonOf(e)}`)));
      }
      this.pauses.longer(pause, RUN_PAUSE);
    });
    const target = attempts[0]!.target;
    if (target && typeof target !== "string" && target.transfer) {
      return collect(executor, target, attempts, signal, wanted, send);
    }
    const waiting = attempts.values();
    const worker = async () => {
      for (const attempt of waiting) {
        if (!wanted()) return;
        await send(await readOne(executor, attempt, signal));
      }
    };
    await Promise.all(Array.from({ length: REPORTS_AT_ONCE }, worker));
  }

  private endOf(source: Source, { attempt, files, missing }: Report): object | null {
    const { store, publicUrl } = this.ctx;
    const { run } = attempt;
    const { runId: id, taskId, refusal: error } = run;
    if (taskId === null) {
      return { id, outcome: "refused", error, exitCode: null, startedAt: null, finishedAt: null, peakMemoryMb: null, machine: null, url: null, files, missing };
    }
    const { jobId, state: outcome, exitCode, errorLine, startedAt, finishedAt, peakMemoryMb, machine } = store.getTask(taskId)!;
    if (outcome !== run.state || machine !== attempt.machine) return null;
    const current = this.attempt(source, run);
    if (current.dir !== attempt.dir) return null;
    if (current.scope !== attempt.scope) {
      if (current.target === null) this.pauses.longer(`${source.id}/run/${run.id}`, RUN_PAUSE);
      return null;
    }
    return { id, outcome, exitCode, error: outcome === "failed" ? errorLine : null, startedAt, finishedAt, peakMemoryMb, machine, url: `${publicUrl}/jobs/${jobId}?task=${taskId}`, files, missing };
  }
}

/** A source has one HTTP concurrency limit across all its transfer endpoints. */
class Reports {
  scopes = new Set<string>();
  runs = new Set<number>();
  closed = false;
  private active = 0;
  private waiting: (() => void)[] = [];

  async send(work: () => Promise<void>): Promise<void> {
    if (this.active >= REPORTS_AT_ONCE) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

function parseOffer<T>(schema: z.ZodType<T>, data: unknown, what = ""): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Refusal(`${what}${faults(parsed.error)}`);
  return parsed.data;
}
