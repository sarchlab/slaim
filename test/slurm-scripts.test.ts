import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";
import { parsePoll, parseProbe } from "../src/executor/slurm.ts";
import { NOTHING_KEPT, PartitionError, type SlurmTarget, type Target } from "../src/executor/types.ts";
import { tempDir } from "./helpers.ts";
import { LocalExecutor } from "./local-executor.ts";

const attempt = "users/alice/jobs/3/7-0";
const other = "users/alice/jobs/3/8-0";

/**
 * A cluster that is only its commands: small programs that write down what
 * they were called with, and say what the test has them say. The real Slurm is
 * for the integration tests.
 */
function cluster(slurm: Partial<SlurmTarget> = {}, timeoutMs?: number) {
  const executor = new LocalExecutor({ slurmGraceSeconds: 60, timeoutMs });
  const bin = tempDir();
  const command = (name: string, script: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  /** What squeue lists: lines of name, state, run time, expected start and reason. */
  const queue = (...jobs: [dir: string, state: string, ran?: string, starts?: string, reason?: string][]) =>
    writeFileSync(join(bin, "jobs"), jobs.map(([dir, state, ran = "1:00", starts = "N/A", reason = "None"]) => `slaim/${dir}|${state}|${ran}|${starts}|${reason}\n`).join(""));
  /** Time goes by since a poll first found the attempt's job over, or none, or has marked it. */
  const longAgo = (dir = attempt) => {
    const then = Date.now() / 1000 - 61;
    for (const file of ["ended", "killed"].map((name) => join(executor.dir(dir), ".slaim", name)).filter((path) => existsSync(path))) utimesSync(file, then, then);
  };
  const log = join(bin, "log");
  for (const name of ["sbatch", "scancel"]) command(name, `args=$(printf ' [%s]' "$@"); echo "${name}$args" >> ${log}; echo 'Submitted batch job 1'`);
  command("squeue", `cat ${join(bin, "jobs")}`);
  queue();
  const target: Target = {
    host: "login", port: null, user: "nobody", workDir: "slaim",
    slurm: { partition: "batch", setup: `PATH=${bin}:$PATH`, sbatchArgs: null, account: null, ...slurm },
  };
  return {
    executor, target, bin, command, queue, longAgo,
    has: (path: string, dir = attempt) => existsSync(join(executor.dir(dir), path)),
    /** The calls of sbatch and scancel so far, in brackets each argument. */
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    start: (over = {}) => executor.startTask(target, { runDir: attempt, command: "echo hi", env: {}, cores: 1, memoryMb: 100, ...over }),
    /** What Slurm does on a compute node. */
    runJob: (dir = attempt) => execFileSync("sh", [".slaim/batch.sh", executor.dir(dir)], { cwd: executor.dir(dir), env: { ...process.env, HOME: executor.home, SLURMD_NODENAME: "node7" } }),
    poll: (watch: string[], kill: string[] = []) => executor.poll(target, watch, kill),
    status: async (dir = attempt) => (await executor.poll(target, [dir], [])).tasks.get(dir),
  };
}

/** The directories of many tasks. */
const many = (n: number, job = 5) => Array.from({ length: n }, (_, i) => `users/alice/jobs/${job}/${i}-0`);

/** In the script of a command: a time as Slurm's commands say it, by the clock of the zone that they find set. */
const local = (at: number) => `$('${process.execPath}' -e 'console.log(new Date(${at}).toLocaleString("sv").replace(" ", "T"))')`;
/** Where clocks are changed, one of the two is on the other side of a change than now. */
const [WINTER, SUMMER] = [Date.UTC(2099, 0, 15, 12), Date.UTC(2099, 6, 15, 12)];

describe("starting tasks through Slurm", () => {
  it("submits a batch script that runs the task as on other machines, and tells the node", async () => {
    const c = cluster();
    expect(await c.start({ command: 'echo "$A in $(pwd)"; echo problem >&2', env: { A: "it's $1" }, cores: 1.5, memoryMb: 1000.2 })).toBe(true);
    const dir = c.executor.dir(attempt);
    expect(c.calls()).toEqual([
      `sbatch [--partition=batch] [--nodes=1] [--ntasks=1] [--cpus-per-task=2] [--mem=1001M] [--no-requeue] [--output=/dev/null] [--job-name=slaim/${attempt}] [.slaim/batch.sh] [${dir}]`,
    ]);
    // It holds the job's token, and strangers may have accounts there.
    expect(statSync(join(dir, ".slaim")).mode & 0o777).toBe(0o700);

    c.runJob();
    expect(readFileSync(join(dir, "stdout"), "utf8")).toBe(`it's $1 in ${dir}\n`);
    c.queue([attempt, "COMPLETED", "2:03"]);
    expect(await c.status()).toMatchObject({ state: "exited", exitCode: 0, node: "node7", ranMs: 123_000, stderrTail: "problem\n" });
  });

  it("asks for the user's Slurm account and the time it is told, and puts the admin's arguments behind, as a shell reads them", async () => {
    const c = cluster({ account: "lab-1", maxMinutes: 2880, sbatchArgs: "--qos=low --comment='for slaim' --time=5" });
    await c.start({ minutes: 90 });
    expect(c.calls()[0]).toContain("[--partition=batch] [--account=lab-1] [--time=90] [--nodes=1]");
    expect(c.calls()[0]).toContain("[--output=/dev/null] [--qos=low] [--comment=for slaim] [--time=5] [--job-name=");
    const endless = cluster({ maxMinutes: null });
    await endless.start({ minutes: null });
    expect(endless.calls()[0]).toContain("[--time=0]"); // no limit, whatever a job gets that does not say
  });

  it("checks an account with the same options, without submitting anything", async () => {
    const c = cluster({ account: "lab-1", maxMinutes: 60, sbatchArgs: "--qos=low" });
    await c.executor.checkAccess(c.target);
    expect(c.calls()).toEqual([
      "sbatch [--partition=batch] [--account=lab-1] [--time=60] [--nodes=1] [--ntasks=1] [--cpus-per-task=1] [--mem=100M] [--no-requeue] [--output=/dev/null] [--qos=low] [--test-only] [--wrap=true]",
    ]);
    expect(existsSync(join(c.executor.home, "slaim"))).toBe(true);
    c.command("sbatch", "echo 'invalid account' >&2; exit 1");
    await expect(c.executor.checkAccess(c.target)).rejects.toThrow("invalid account");
    await expect(c.start()).rejects.toThrow("invalid account");
  });

  it("keeps the setup line from reading the script and from adding to its output", async () => {
    const c = cluster();
    c.target.slurm!.setup = `echo task ${attempt} RUNNING; cat; echo noise >&2; ${c.target.slurm!.setup} # a comment`;
    await c.start();
    expect(c.calls()).toHaveLength(1);
    c.queue([other, "PENDING"]);
    expect([...(await c.poll([other])).tasks]).toMatchObject([[other, { state: "waiting" }]]);
  });

  it("does nothing if the setup line fails, as Slurm's commands may be those of another cluster then", async () => {
    // The first ends with a status, the others end the shell, of which the last would pass for no answer.
    for (const fails of ["false", ". /nowhere/profile", "exit 0", "exit 255"]) {
      const c = cluster();
      await c.start();
      const { setup } = c.target.slurm!;
      c.target.slurm!.setup += `; ${fails}`;
      const failed = /exit 97\): the setup line failed; it must end with status 0/;
      await expect(c.poll([attempt], [other])).rejects.toThrow(failed);
      expect([c.has(".slaim/ended"), c.has(".slaim/killed"), c.has("", other)]).toEqual([false, false, false]);
      await expect(c.start({ runDir: other })).rejects.toThrow(failed);
      await expect(c.executor.checkAccess(c.target)).rejects.toThrow(failed);
      await expect(c.executor.probe(c.target)).rejects.toThrow(failed);
      expect(c.calls()).toHaveLength(1);
      c.target.slurm!.setup = setup;
      c.queue([attempt, "RUNNING"]);
      expect(await c.status()).toMatchObject({ state: "running" });
    }
  });

  it("asks Slurm as if nothing in the account's environment told its commands what to show, but in the cluster that is chosen there", async () => {
    const c = cluster();
    const misleading = ["SQUEUE_PARTITION", "SQUEUE_FORMAT2", "SCANCEL_STATE", "SINFO_ALL", "SCONTROL_FUTURE", "SACCT_FORMAT", "SBATCH_CLUSTERS", "SBATCH_ARRAY_INX", "SBATCH_WAIT", "SLURM_TIME_FORMAT"];
    const kept = ["SLURM_CONF", "SLURM_CLUSTERS", "SBATCH_QOS", "MY_SQUEUE_ALL"];
    c.target.slurm!.setup += `; export ${[...misleading, ...kept].map((v) => `${v}=x`).join(" ")} TEXT='two\nlines'`;
    const seen = join(c.executor.home, "seen");
    const look = `for v in ${[...misleading, ...kept].join(" ")}; do if printenv $v > /dev/null; then echo "\${0##*/} $v"; fi; done >> ${seen}`;
    for (const name of ["sacct", "sbatch", "scancel", "scontrol"]) c.command(name, look);
    c.command("squeue", `${look}; cat "$(dirname "$0")/jobs"`);
    c.command("sinfo", `${look}; echo 4 4000 idle 1:00`);
    await c.start();
    await c.executor.checkAccess(c.target);
    c.queue([attempt, "RUNNING"]);
    await c.poll([other], [attempt]);
    await c.executor.probe(c.target).catch(() => {}); // these commands do not say enough for it
    const commands = ["sacct", "sbatch", "scancel", "scontrol", "sinfo", "squeue"];
    expect([...new Set(readFileSync(seen, "utf8").trim().split("\n"))].sort()).toEqual(commands.flatMap((name) => kept.map((v) => `${name} ${v}`)).sort());
  });

  it("takes the name of a cluster, which old versions print first if one is chosen, neither for a job nor for a node", async () => {
    const c = cluster();
    c.command("squeue", `echo "CLUSTER: big"; cat "$(dirname "$0")/jobs"`);
    c.command("sinfo", 'echo "CLUSTER: big"; case "$*" in *%N*) echo node7 ;; *) echo "4 4000 idle 1:00:00" ;; esac');
    c.command("scontrol", `[ "$4" = node7 ] && echo "Arch=x86_64 OS=Linux"`);
    expect(await c.executor.probe(c.target)).toMatchObject({ arch: "x86_64", partition: { nodes: 1 } });

    c.command("sbatch", "echo 'Requested node configuration is not available' >&2; exit 1");
    await expect(c.start()).rejects.toThrow("not available");
    c.queue([other, "RUNNING"]);
    expect(await c.start({ runDir: other })).toBe(true);
    expect([...(await c.poll([attempt, other])).tasks]).toMatchObject([[other, { state: "running" }]]);
  });

  it("submits nothing for an attempt that was killed before, and runs nothing of one killed since", async () => {
    const c = cluster();
    await c.poll([], [attempt]);
    expect(await c.start()).toBe(true);
    expect(c.calls()).toEqual([]);

    await c.start({ runDir: other });
    expect(c.calls()).toHaveLength(1);
    await c.poll([], [other]); // squeue does not know the job yet
    expect(c.calls()).toHaveLength(1);
    c.runJob(other);
    expect(c.has("stdout", other)).toBe(false);
  });

  it("is done with the kill of an attempt that Slurm does not know only if it was marked before Slurm was asked", async () => {
    const c = cluster();
    await c.start();
    await c.start({ runDir: other });
    // Slurm starts the job as soon as it has answered that there is none.
    c.command("squeue", `cd "$HOME/slaim/${attempt}" && sh .slaim/batch.sh "$PWD" >&2`);
    expect(await c.poll([], [attempt, other])).toMatchObject({ undelivered: [attempt, other] });
    expect(c.has("stdout")).toBe(true);
    c.command("squeue", 'cat "$(dirname "$0")/jobs"');
    c.queue([attempt, "RUNNING"]);
    c.longAgo(other);
    expect(await c.poll([], [attempt, other])).toMatchObject({ undelivered: [] });
    expect(c.calls().filter((call) => call.startsWith("scancel"))).toEqual([expect.stringContaining(`[--name=slaim/${attempt}]`)]);
  });

  it("takes no mark for an earlier one that came after Slurm was asked, as from a poll that was given up and hung", async () => {
    const c = cluster();
    for (const dir of [attempt, other]) {
      await c.start({ runDir: dir });
      writeFileSync(join(c.executor.dir(dir), ".slaim/wrapper.sh"), "touch began\n");
    }
    expect(await c.status()).toBeUndefined();
    c.longAgo();
    // Both jobs begin when Slurm has just answered that there are none, and only then the marks get there.
    c.command("squeue", [attempt, other].map((dir) => `cd "$HOME/slaim/${dir}" && sh .slaim/batch.sh "$PWD" >&2; touch .slaim/killed`).join("\n"));
    expect(await c.poll([attempt], [other])).toMatchObject({ tasks: new Map(), unreached: [], undelivered: [other] });
    for (const dir of [attempt, other]) expect([c.has("began", dir), c.has(".slaim/killed", dir)]).toEqual([true, true]);
    c.command("squeue", 'cat "$(dirname "$0")/jobs"');
    c.queue([attempt, "RUNNING"], [other, "RUNNING"]);
    expect(await c.poll([attempt], [other])).toMatchObject({ tasks: new Map([[attempt, { state: "running" }]]), undelivered: [] });
    expect(c.calls().at(-1)).toContain(`[--name=slaim/${other}]`);
  });

  it("counts no mark as long as it cannot find out when it asks Slurm, for lack of room for a file", async () => {
    const c = cluster();
    for (let i = 0; i < 2; i++) {
      await c.poll([attempt], [other]);
      for (const dir of [attempt, other]) c.longAgo(dir);
    }
    c.command("touch", "exit 1");
    expect(await c.poll([attempt], [other])).toMatchObject({ tasks: new Map(), undelivered: [other] });
    c.command("touch", 'exec /usr/bin/touch "$@"');
    expect(await c.poll([attempt], [other])).toMatchObject({ tasks: new Map([[attempt, { state: "gone" }]]), undelivered: [] });
  });

  it("goes on with a kill that finds neither a job nor room for its mark, and answers about the other tasks", async () => {
    const c = cluster();
    mkdirSync(c.executor.dir(attempt), { recursive: true });
    writeFileSync(join(c.executor.dir(attempt), ".slaim"), ""); // so that nothing can be written there
    c.queue([other, "RUNNING"]);
    const { tasks, undelivered } = await c.poll([other], [attempt]);
    expect(tasks.get(other)).toMatchObject({ state: "running" });
    expect(undelivered).toEqual([attempt]);
    // Once Slurm has the job, there is one to cancel.
    c.queue([attempt, "PENDING"]);
    expect(await c.poll([], [attempt])).toMatchObject({ undelivered: [] });
    expect(c.calls()).toEqual([expect.stringMatching(/^scancel .*\[--name=slaim\/users\/alice\/jobs\/3\/7-0\]$/)]);
  });
});

describe("a start without an answer", () => {
  it("counts as one, as Slurm may have the job: polls find it", async () => {
    const c = cluster();
    // The connection breaks when Slurm has just taken the job.
    c.command("sbatch", `echo "slaim/${attempt}|PENDING|0:00" > "$(dirname "$0")/jobs"; kill -9 0`);
    expect(await c.start()).toBe(true);
    expect(await c.status()).toMatchObject({ state: "waiting" });
  });

  it("is given up some time after a poll has found no job, and does not run if it gets there later", async () => {
    const c = cluster();
    c.executor.instead = "echo 'Connection closed by remote host' >&2; exit 255";
    expect(await c.start()).toBe(true);
    c.executor.instead = null;
    expect(await c.status()).toBeUndefined();
    expect(statSync(join(c.executor.dir(attempt), ".slaim")).mode & 0o777).toBe(0o700); // the late start is to find it as it would make it
    expect(await c.status()).toBeUndefined();
    expect(c.has(".slaim/killed")).toBe(false);
    c.longAgo();
    // From now on it does not run, but it may have got there since Slurm was asked.
    expect(await c.status()).toBeUndefined();
    c.longAgo();
    expect(await c.status()).toMatchObject({ state: "gone", why: undefined });
    await c.start();
    expect(c.calls()).toEqual([]);
  });

  it("is not given up as long as nothing could stop it", async () => {
    const c = cluster();
    mkdirSync(c.executor.dir(attempt), { recursive: true });
    writeFileSync(join(c.executor.dir(attempt), ".slaim"), "");
    expect(await c.status()).toBeUndefined();
  });

  it("is not given up if the job begins when Slurm has just answered that there is none, and the time ends then too", async () => {
    const c = cluster();
    await c.start();
    expect(await c.status()).toBeUndefined();
    // The command begins, and has left no exit code yet.
    writeFileSync(join(c.executor.dir(attempt), ".slaim/wrapper.sh"), "touch began\n");
    c.command("squeue", `cd "$HOME/slaim/${attempt}" && touch -t 202001010000 .slaim/ended && SLURMD_NODENAME=node7 sh .slaim/batch.sh "$PWD" >&2`);
    expect(await c.status()).toBeUndefined();
    expect(c.has("began")).toBe(true);
    c.command("squeue", 'cat "$(dirname "$0")/jobs"');
    c.queue([attempt, "RUNNING"]);
    expect(await c.status()).toMatchObject({ state: "running", node: "node7" });
    expect(c.has(".slaim/killed")).toBe(false);
  });

  it("has all its time for the exit code still if it gets there after a poll", async () => {
    const c = cluster();
    await c.start();
    for (const state of ["PENDING", "RUNNING", "COMPLETED"]) {
      c.queue();
      expect(await c.status()).toBeUndefined();
      c.longAgo();
      c.queue([attempt, state]);
      if (state === "COMPLETED") expect(await c.status()).toBeUndefined();
      else {
        expect(await c.status()).toMatchObject({ state: state === "PENDING" ? "waiting" : "running" });
        expect(c.has(".slaim/killed")).toBe(false);
      }
    }
    c.longAgo();
    expect(await c.status()).toMatchObject({ state: "gone" });
  });

  it("is one that failed if ssh says that the account does not take the key, or Slurm refuses the job", async () => {
    const c = cluster();
    c.executor.instead = "echo 'nobody@login: Permission denied (publickey).' >&2; exit 255";
    await expect(c.start()).rejects.toThrow("Permission denied");
    c.executor.instead = null;
    c.command("sbatch", "echo 'invalid account' >&2; exit 1");
    await expect(c.start()).rejects.toThrow("invalid account");
    // If Slurm takes it later all the same, it does not run.
    c.runJob();
    expect(c.has("stdout")).toBe(false);
  });

  it("is not one that failed if only Slurm's answer to sbatch came too late", async () => {
    const c = cluster();
    c.command("sbatch", `echo "slaim/${attempt}|PENDING|0:00" > "$(dirname "$0")/jobs"; echo 'Socket timed out on send/recv operation' >&2; exit 1`);
    expect(await c.start()).toBe(true);
    c.runJob();
    expect(c.has("stdout")).toBe(true);
    // Whether it has the job, Slurm does not say either.
    c.command("squeue", "echo 'Unable to contact slurm controller' >&2; exit 1");
    expect(await c.start({ runDir: other })).toBe(true);
    c.runJob(other);
    expect(c.has("stdout", other)).toBe(true);
  });

  it("runs nothing if it failed as far as anybody could see, and Slurm takes the job right then", async () => {
    const c = cluster();
    c.command("sbatch", "echo 'Socket timed out on send/recv operation' >&2; exit 1");
    // Slurm starts the job as soon as it has answered that there is none.
    const starts = `(cd "$HOME/slaim/${attempt}" && SLURMD_NODENAME=node7 sh .slaim/batch.sh "$PWD") >&2`;
    c.command("squeue", starts);
    await expect(c.start()).rejects.toThrow("Socket timed out");
    expect(c.has(".slaim/node")).toBe(true);
    expect(c.has("stdout")).toBe(false);
  });

  it("is given up if the job began while the start still had to find out that Slurm has it", async () => {
    const c = cluster();
    c.command("sbatch", "echo 'Socket timed out on send/recv operation' >&2; exit 1");
    c.command("squeue", `(cd "$HOME/slaim/${attempt}" && SLURMD_NODENAME=node7 sh .slaim/batch.sh "$PWD") >&2; echo "slaim/${attempt}|COMPLETED|0:00"`);
    expect(await c.start()).toBe(true);
    expect(c.has("stdout")).toBe(false);
    c.queue([attempt, "COMPLETED", "0:00"]);
    c.command("squeue", 'cat "$(dirname "$0")/jobs"');
    expect(await c.status()).toBeUndefined();
    c.longAgo();
    expect(await c.status()).toMatchObject({ state: "gone", why: undefined, node: "node7" });
  });

  it("does not take away the mark of a kill that comes while it finds out", async () => {
    const c = cluster();
    c.command("sbatch", "exit 1");
    c.command("squeue", `touch "$HOME/slaim/${attempt}/.slaim/killed"; echo "slaim/${attempt}|PENDING|0:00"`);
    expect(await c.start()).toBe(true);
    c.runJob();
    expect(c.has("stdout")).toBe(false);
  });

  it("runs if Slurm has taken it after all, although the start had found that it had not, and could not say so", async () => {
    const c = cluster();
    c.command("sbatch", "exit 1");
    await expect(c.start()).rejects.toThrow();
    c.queue([attempt, "PENDING"]);
    expect(await c.status()).toMatchObject({ state: "waiting" });
    c.runJob();
    expect(c.has("stdout")).toBe(true);
  });
});

describe("what slaim keeps in an account", () => {
  const file = { hash: "a".repeat(64), size: 3 };
  const mode = (path: string) => statSync(path).mode & 0o777;

  it("is for its owner only, whatever comes first, and what is uploaded can be run", async () => {
    const first: [string, (c: ReturnType<typeof cluster>) => Promise<unknown>][] = [
      ["check", (c) => c.executor.checkAccess(c.target)],
      ["probe", (c) => c.executor.probe(c.target).catch(() => {})], // which does not get far, for lack of a sinfo
      ["poll", (c) => c.poll([], [attempt])],
      ["start", (c) => c.start()],
      ["inputs", (c) => c.executor.missingInputs(c.target, [file], new AbortController().signal)],
      ["input", (c) => c.executor.putInput(c.target, file, Readable.from([Buffer.from("abc")]), new AbortController().signal)],
    ];
    for (const [name, run] of first) {
      const c = cluster();
      await run(c);
      expect([name, ...["", "cache", "users"].map((dir) => mode(c.executor.dir(dir)))]).toEqual([name, 0o700, 0o700, 0o700]);
      if (name === "input") expect(mode(c.executor.dir(`cache/${file.hash}`))).toBe(0o755);
    }
  });

  it("is so also in a directory that was there before, but stays open if the owner has opened it", async () => {
    const c = cluster();
    mkdirSync(c.executor.dir(""));
    chmodSync(c.executor.dir(""), 0o755);
    await c.start();
    expect(["", "cache", "users"].map((dir) => mode(c.executor.dir(dir)))).toEqual([0o755, 0o700, 0o700]);
    chmodSync(c.executor.dir("users"), 0o750);
    await c.start({ runDir: other });
    expect(mode(c.executor.dir("users"))).toBe(0o750);
  });

  it("leaves the task the umask of the account", async () => {
    const c = cluster();
    c.target.slurm!.setup += "; umask 027";
    c.command("sbatch", `umask > "$HOME/umask"`);
    await c.start();
    expect(readFileSync(join(c.executor.home, "umask"), "utf8")).toMatch(/^0*27\n$/);
  });

  describe("in a work directory outside of the home", () => {
    /** Below a directory that is there for everybody. */
    const outside = (own = join(tempDir(), "ada")) => {
      const c = cluster();
      c.target.workDir = join(own, "work/slaim");
      c.target.slurm!.ownDir = own;
      return { ...c, own, workDir: c.target.workDir };
    };
    const signal = new AbortController().signal;
    /** All that slaim does with files there. */
    const writes: [string, (c: ReturnType<typeof outside>) => Promise<unknown>][] = [
      ["check", (c) => c.executor.checkAccess(c.target)],
      ["poll", (c) => c.poll([], [attempt])],
      ["start", (c) => c.start()],
      ["inputs", (c) => c.executor.missingInputs(c.target, [file], signal)],
      ["input", (c) => c.executor.putInput(c.target, file, Readable.from([Buffer.from("abc")]), signal)],
    ];
    const reads: typeof writes = [
      ["list", (c) => c.executor.listFiles(c.target, attempt)],
      ["read", (c) => c.executor.readFile(c.target, attempt, "stdout")],
      ["archive", (c) => c.executor.archive(c.target, attempt)],
    ];

    it("is for its owner only too, and nothing of it is in the home", async () => {
      for (const [name, write] of writes) {
        const c = outside();
        await write(c);
        expect([name, ...[c.own, `${c.own}/work`, c.workDir, `${c.workDir}/cache`, `${c.workDir}/users`].map(mode)]).toEqual([name, 0o700, 0o700, 0o700, 0o700, 0o700]);
        expect(existsSync(join(c.executor.home, "slaim"))).toBe(false);
      }
    });

    it("runs a task there, whose job has the whole path in its name, and brings its files", async () => {
      const c = outside();
      await c.executor.putInput(c.target, file, Readable.from([Buffer.from("abc")]), signal);
      await c.start({ command: "cat in.txt; pwd", inputs: [{ name: "in.txt", hash: file.hash, size: 3 }] });
      const dir = `${c.workDir}/${attempt}`;
      expect(c.calls()[0]).toContain(`[--job-name=${dir}] [.slaim/batch.sh] [${dir}]`);
      execFileSync("sh", [".slaim/batch.sh", dir], { cwd: dir, env: { ...process.env, SLURMD_NODENAME: "node7" } });
      c.command("squeue", `echo '${dir}|COMPLETED|2:03|N/A|None'`);
      expect(await c.status()).toMatchObject({ state: "exited", exitCode: 0, node: "node7" });
      c.command("squeue", `echo '${dir}|RUNNING|2:03|N/A|None'`);
      await c.poll([], [attempt]);
      expect(c.calls().at(-1)).toContain(`[--name=${dir}]`);
      expect(await c.executor.listFiles(c.target, attempt)).toEqual([{ path: "in.txt", size: 3 }, { path: "stderr", size: 0 }, { path: "stdout", size: expect.any(Number) }]);
      expect(await text((await c.executor.readFile(c.target, attempt, "stdout"))!)).toBe(`abc${dir}\n`);
    });

    const notOwn = (c: ReturnType<typeof outside>) => `${c.own} must be a directory that belongs to this account, as Slaim keeps its files in ${c.workDir}: it is somebody else's, or there is none and it could not be made`;

    // `/usr` is root's. Links are for the integration tests, but for the account's own.
    it.skipIf(process.getuid!() === 0)("is not used below a directory of somebody else's", async () => {
      for (const [name, use] of [...writes, ...reads]) {
        const c = outside("/usr");
        await expect(use(c), name).rejects.toThrow(notOwn(c));
        expect(c.calls()).toEqual([]);
      }
      // Also if it has become theirs since the file was found there.
      let c = outside("/usr");
      vi.spyOn(c.executor as unknown as { exists: () => Promise<boolean> }, "exists").mockResolvedValue(true);
      // One after the other: a stream that breaks off before it is read has nobody to tell.
      for (const read of [() => c.executor.readFile(c.target, attempt, "stdout"), () => c.executor.archive(c.target, attempt)]) {
        await expect(text((await read())!)).rejects.toThrow(notOwn(c));
      }
      // Nor by the job, on a node where it is another's. It says nothing of a wrapper that is not there.
      c = outside();
      await c.start();
      expect(spawnSync("sh", [join(c.workDir, attempt, ".slaim/batch.sh"), "/usr"], { encoding: "utf8" })).toMatchObject({ status: 1, stderr: "" });
    });

    it("is not made to read there, in the home either", async () => {
      for (const [name, read] of reads) {
        for (const c of [outside(), outside(join(tempDir(), "nobody has made this", "ada")), Object.assign(cluster(), { own: "", workDir: "" })]) {
          expect(await read(c), name).toBeNull();
          expect([existsSync(c.own), existsSync(join(c.executor.home, "slaim"))]).toEqual([false, false]);
        }
      }
    });

    it("is not made below a directory that is not there, but may be a link of the account's own", async () => {
      for (const [name, write] of writes) {
        const c = outside(join(tempDir(), "nobody has made this", "ada"));
        await expect(write(c), name).rejects.toThrow(notOwn(c));
        expect(c.calls()).toEqual([]);
      }
      const c = outside();
      const elsewhere = tempDir();
      symlinkSync(elsewhere, c.own);
      await c.executor.checkAccess(c.target);
      expect(existsSync(join(elsewhere, "work/slaim/users"))).toBe(true);
    });
  });
});

describe("asking Slurm about tasks", () => {
  it("cancels by name what waits or runs, and nothing that is over", async () => {
    const c = cluster();
    const [waits, runs, over] = ["1-0", "2-0", "3-0"].map((t) => `users/alice/jobs/1/${t}`) as [string, string, string];
    c.queue([waits, "PENDING", "0:00"], [runs, "RUNNING"], [over, "COMPLETED"]);
    await c.poll([], [waits, runs, over]);
    const me = execFileSync("id", ["-un"], { encoding: "utf8" }).trim();
    expect(c.calls().sort()).toEqual([waits, runs].map((dir) => `scancel [--user=${me}] [--name=slaim/${dir}]`));
    // Else the kill would count as delivered.
    c.command("scancel", "exit 1");
    await expect(c.poll([], [runs])).rejects.toThrow();
  });

  it("fails if squeue does: that is not to pass for no jobs", async () => {
    const c = cluster();
    await c.start();
    c.command("squeue", "echo 'Unable to contact slurm controller' >&2; exit 1");
    await expect(c.poll([attempt])).rejects.toThrow("Unable to contact slurm controller");
  });

  it("cancels all also if a site's scancel reads what is on its stdin", async () => {
    for (const reads of ["read -r line", "cat > /dev/null"]) {
      const c = cluster();
      const dirs = many(20); // so many that each part of them has two or more
      c.queue(...dirs.map((dir): [string, string] => [dir, "RUNNING"]), [attempt, "PENDING"], [other, "RUNNING"]);
      c.command("scancel", `${reads}; echo "$*" >> "$(dirname "$0")/log"`);
      const { tasks } = await c.poll([attempt, other], dirs);
      expect(c.calls().map((call) => call.split("--name=slaim/")[1]).sort()).toEqual([...dirs].sort());
      expect([attempt, other].map((dir) => tasks.get(dir))).toMatchObject([{ state: "waiting" }, { state: "running" }]);
    }
  });

  it("fails if the list is cut off on its way, as a job that is not in what is left may still run", async () => {
    const c = cluster();
    await c.start();
    await c.start({ runDir: other });
    // What would pass for the end of a task that Slurm may have killed for its memory.
    writeFileSync(join(c.executor.dir(other), ".slaim/exit_code"), "0\n");
    c.queue([attempt, "RUNNING"], [other, "RUNNING"]);
    const { length } = c.calls();
    /** awk gets only what this lets through of the work directory, a name or two, an empty line, two jobs and the last line. */
    const cutOff = (by: string) => c.command("awk", `[ "$1" != -F= ] || exec /usr/bin/awk "$@"; ${by} | /usr/bin/awk "$@"`);
    for (const by of [0, 1, 2, 3, 4, 5].flatMap((n) => [`head -n ${n}`, `{ head -n ${n}; printf 'slaim/${other}|COMPLETED|1:00'; }`])) {
      cutOff(by);
      await expect(c.poll([attempt, other]), by).rejects.toThrow("exit 1");
      await expect(c.poll([attempt], [other]), by).rejects.toThrow("exit 1");
    }
    expect([c.calls().length - length, c.has(".slaim/ended", other)]).toEqual([0, false]);
    cutOff("cat");
    expect([...(await c.poll([attempt, other])).tasks.values()]).toMatchObject([{ state: "running" }, { state: "running" }]);
    expect(await c.poll([], [other])).toMatchObject({ undelivered: [] });
    expect(c.calls().at(-1)).toContain(`--name=slaim/${other}`);
  });

  it("fails if the list cannot be read to its end, which is not to pass for no jobs either", async () => {
    const c = cluster();
    await c.start();
    const dirs = [...many(14), attempt, other]; // so many that each part of them has two
    c.queue(...dirs.map((dir): [string, string] => [dir, "RUNNING"]));
    for (const read of ["", "RUNNING|1:00|N/A|None\\n", "RUNNING|1:00|N/A|None\\nRUNN"]) {
      // It works where the script looks at the environment.
      c.command("awk", `[ "$1" != -F= ] || exec /usr/bin/awk "$@"; printf '${read}'; exit 1`);
      await expect(c.poll(dirs)).rejects.toThrow("exit 1");
      await expect(c.poll([], [attempt, other])).rejects.toThrow("exit 1");
    }
    expect(c.has(".slaim/ended", other)).toBe(false);
  });

  it("finds each task's own job, whatever else is listed, and in whatever order", async () => {
    const c = cluster();
    c.target.workDir = "sl.im";
    const [first, tenth, missing, killed] = ["7-1", "7-10", "9-0", "5-0"].map((t) => `users/a.b-c/jobs/3/${t}`) as [string, string, string, string];
    const reason = "  a\\tb | $1 & %s |";
    const list = [
      "a job of the user's own|RUNNING|1:00|N/A|None",
      "|RUNNING|1:00|N/A|None",
      "",
      `slxim/${missing}|RUNNING|1:00|N/A|None`, // which the name would match as a pattern
      `my sl.im/${missing}|RUNNING|1:00|N/A|None`,
      `sl.im/${missing}/x|RUNNING|1:00|N/A|None`,
      `sl.im/${tenth}|RUNNING|0:10|N/A|None`,
      `sl.im/${killed}|COMPLETED|0:05|N/A|None`,
      `sl.im/${first}|PENDING|0:00|N/A|${reason}`,
      `sl.im/${first}|FAILED|0:01|N/A|None`, // of two with the same name the first counts
    ];
    writeFileSync(join(c.executor.home, "list"), `${list.join("\n")}\n`);
    c.command("squeue", 'cat "$HOME/list"');
    // One that is to be killed may still be watched.
    const { tasks, undelivered } = await c.poll([first, missing, killed, tenth], [missing, killed, tenth]);
    expect(tasks.get(first)).toMatchObject({ state: "waiting", reason });
    expect(tasks.get(tenth)).toMatchObject({ state: "running", ranMs: 10_000 });
    expect([tasks.size, undelivered]).toEqual([2, [missing]]);
    const ended = (dir: string) => readFileSync(join(c.executor.home, "sl.im", dir, ".slaim/ended"), "utf8");
    expect([missing, killed].map(ended)).toEqual(["-|-\n", "COMPLETED|0:05\n"]);
    expect(c.calls()).toEqual([expect.stringContaining(`[--name=sl.im/${tenth}]`)]);
  });

  // A search of the whole list for each task takes minutes here, and a poll that is not done in time says nothing at all.
  it("is done soon also if there are many tasks and a long list", { timeout: 40_000 }, async () => {
    const c = cluster({}, 30_000);
    const dirs = Array.from({ length: 2000 }, (_, i) => `users/alice/jobs/${i % 7}/${i}-0`);
    const [watched, killed] = [dirs.filter((_, i) => i % 10 === 0), dirs.filter((_, i) => i % 10 === 5)];
    c.queue(...dirs.map((dir, i): [string, string] => [dir, killed.includes(dir) ? "COMPLETED" : i % 20 ? "RUNNING" : "PENDING"]).reverse());
    const { tasks, undelivered } = await c.poll(watched, killed);
    expect(watched.map((dir) => tasks.get(dir)?.state)).toEqual(watched.map((_, i) => (i % 2 ? "running" : "waiting")));
    expect([undelivered, c.calls()]).toEqual([[], []]);
  });

  describe("whose jobs squeue has forgotten", () => {
    /** A job that is over and no longer listed, and what its accounting says, which writes down what it was asked. */
    const forgotten = async (exitCode: number | null, lines: string[] = [], timeoutMs?: number) => {
      const c = cluster({}, timeoutMs);
      await c.start();
      writeFileSync(join(c.executor.dir(attempt), ".slaim/node"), "node7\n");
      if (exitCode !== null) writeFileSync(join(c.executor.dir(attempt), ".slaim/exit_code"), `${exitCode}\n`);
      const says = (script: string) => c.command("sacct", `printf '%s\\n' "sacct$(printf ' [%s]' "$@")" >> "$(dirname "$0")/log"; ${script}`);
      const accounts = (...lines: string[]) => says(lines.map((line) => `echo '${line}'`).join("\n"));
      accounts(...lines);
      return { ...c, says, accounts, asked: () => c.calls().filter((call) => call.startsWith("sacct")) };
    };
    const line = (state: string, dir = attempt) => `slaim/${dir}|${state}|00:10:23|2026-01-15T12:00:00`;

    it("says that one was ended for its memory, whatever its exit code", async () => {
      for (const exitCode of [1, 137, 0]) {
        const c = await forgotten(exitCode, [line("OUT_OF_MEMORY")]);
        expect(await c.status()).toMatchObject({ state: "gone", why: "memory_limit", node: "node7", ranMs: 623_000, startedAt: expect.any(Number) });
      }
    });

    it("says that the time of one was up, once its exit code has had time to show", async () => {
      const c = await forgotten(null, [line("TIMEOUT")]);
      expect(await c.status()).toBeUndefined();
      c.longAgo();
      expect(await c.status()).toMatchObject({ state: "gone", why: "time_limit", node: "node7" });
      // Also if the accounting does not answer that time.
      c.says("exit 1");
      expect(await c.status()).toMatchObject({ state: "gone", why: "time_limit" });
    });

    it("gives one that was not known before all its time for the exit code still", async () => {
      const c = await forgotten(null);
      expect(await c.status()).toBeUndefined();
      c.longAgo();
      c.accounts(line("COMPLETED"));
      expect(await c.status()).toBeUndefined();
      writeFileSync(join(c.executor.dir(attempt), ".slaim/exit_code"), "0\n");
      expect(await c.status()).toMatchObject({ state: "exited", exitCode: 0 });
    });

    it("says who cancelled one, which is no state of its own, and leaves one that ended by itself as it is", async () => {
      expect(await (await forgotten(143, [line("CANCELLED by 1000")])).status()).toMatchObject({ state: "gone", why: undefined });
      expect(await (await forgotten(3, [line("FAILED")])).status()).toMatchObject({ state: "exited", exitCode: 3 });
    });

    it("goes by the exit code if there is no accounting, or it has no answer, or not in time", async () => {
      // The third breaks off, so that its last line may be cut short; the others fail, know nothing of the job, and hang.
      const answers = [null, "echo 'Slurm accounting storage is disabled' >&2; exit 1", `echo '${line("OUT_OF_MEMORY")}'; exit 1`, "true", `echo '${line("OUT_OF_MEMORY")}'; sleep 30`];
      await Promise.all(answers.map(async (answer) => {
        const c = await forgotten(1, [], 8000);
        if (answer === null) rmSync(join(c.bin, "sacct"));
        else c.says(answer);
        const [before, other] = [performance.now(), "users/alice/jobs/3/8-0"];
        c.queue([other, "RUNNING"]);
        const { tasks } = await c.poll([attempt, other]);
        expect([tasks.get(attempt), tasks.get(other)], String(answer)).toMatchObject([{ state: "exited", exitCode: 1 }, { state: "running" }]);
        expect(performance.now() - before).toBeLessThan(6000);
        expect(c.asked()).toHaveLength(answer === null ? 0 : 1);
      }));
    });

    it("does not wait for what an accounting that hangs has started, which not every `timeout` ends too", async () => {
      const c = await forgotten(1, [], 8000);
      c.says(`echo '${line("OUT_OF_MEMORY")}'; sleep 20; true`);
      // As some versions do: it ends the command alone.
      c.command("timeout", `shift 2; seconds=$1; shift; "$@" & command=$!; { sleep "$seconds"; kill -KILL $command; } > /dev/null 2>&1 & wait $command`);
      const before = performance.now();
      expect(await c.status()).toMatchObject({ state: "exited", exitCode: 1 });
      expect(performance.now() - before).toBeLessThan(6000);
    });

    it("does not take one for live, or for over, of which the accounting has not heard that it ended", async () => {
      for (const state of ["RUNNING", "PENDING"]) {
        const c = await forgotten(null, [line(state)]);
        for (let i = 0; i < 2; i++) {
          expect(await c.status()).toBeUndefined();
          c.longAgo();
        }
        expect(await c.status()).toMatchObject({ state: "gone", why: undefined });
      }
    });

    it("asks about no others, once, and in the cluster that is chosen", async () => {
      const c = await forgotten(1, [line("OUT_OF_MEMORY"), line("OUT_OF_MEMORY", other)]);
      // What squeue says comes first: the accounting may be behind.
      c.queue([other, "RUNNING"]);
      const { tasks } = await c.poll([attempt, other]);
      expect([tasks.get(attempt), tasks.get(other)]).toMatchObject([{ why: "memory_limit" }, { state: "running" }]);
      expect(c.asked()).toEqual([expect.stringMatching(new RegExp(`^sacct \\[--user=[^\\]]+\\] \\[--allocations\\] \\[--name=slaim/${attempt}\\] \\[--starttime=now-7days\\] \\[--parsable2\\]`))]);
      c.queue([attempt, "RUNNING"], [other, "RUNNING"]);
      await c.poll([attempt, other], []);
      await c.poll([], [attempt]);
      expect(c.asked()).toHaveLength(1);
      c.queue();
      c.target.slurm!.setup += "; export SLURM_CLUSTERS=big";
      await c.poll([attempt]);
      expect(c.asked()[1]).toContain("[--clusters=big] [--parsable2]");
    });

    it("asks in parts if the names are too long for one argument", async () => {
      const c = await forgotten(1);
      const dirs = many(1500).map((dir) => `${dir}-${"0".repeat(80)}`);
      await c.poll([...dirs, attempt]);
      const names = c.asked().map((call) => /\[--name=([^\]]+)\]/.exec(call)![1]!);
      expect(names.length).toBeGreaterThan(1);
      for (const some of names) expect(some.length).toBeLessThan(128 * 1024 - "--name=".length);
      expect(names.flatMap((some) => some.split(",")).sort()).toEqual([...dirs, attempt].map((dir) => `slaim/${dir}`).sort());
    });
  });

  describe("of many", () => {
    const leave = (c: ReturnType<typeof cluster>, dir: string, files: Record<string, string>) => {
      mkdirSync(join(c.executor.dir(dir), ".slaim"), { recursive: true });
      for (const [name, content] of Object.entries(files)) writeFileSync(join(c.executor.dir(dir), name), content);
    };

    it("looks at the files of eight at a time, as each look may take long on shared storage", { timeout: 40_000 }, async () => {
      const c = cluster({}, 30_000);
      const dirs = many(40);
      for (const dir of dirs) leave(c, dir, { ".slaim/node": "node7\n" });
      c.queue(...dirs.map((dir): [string, string] => [dir, "RUNNING"]));
      // It reads no node before eight are to be read, however long that takes, but not for ever if they never are.
      const log = join(c.executor.home, "reads");
      c.command("cat", `case "$1" in *node) ;; *) exec /bin/cat "$@" ;; esac
echo begin >> ${log}; tries=0
until [ $(wc -l < ${log}) -ge 8 ] || [ $tries = 400 ]; do sleep 0.05; tries=$((tries + 1)); done
/bin/cat "$@"; echo end >> ${log}`);
      const { tasks } = await c.poll(dirs);
      expect(dirs.map((dir) => tasks.get(dir))).toMatchObject(dirs.map(() => ({ state: "running", node: "node7" })));
      let now = 0;
      const atOnce = readFileSync(log, "utf8").trim().split("\n").map((line) => (now += line === "begin" ? 1 : -1));
      expect([atOnce.length, Math.max(...atOnce)]).toEqual([80, 8]);
    });

    it("brings what each has left on stderr, and mixes nothing", async () => {
      const c = cluster();
      const dirs = many(150);
      const said = (dir: string) => dir.repeat(30).slice(0, 499) + "\n";
      for (const dir of dirs) leave(c, dir, { ".slaim/exit_code": "1\n", stderr: said(dir) });
      c.queue(...dirs.map((dir): [string, string, string, string, string] => [dir, "FAILED", "0:07", "N/A", dir]));
      const { tasks } = await c.poll(dirs);
      expect(dirs.map((dir) => tasks.get(dir))).toMatchObject(dirs.map((dir) => ({ state: "exited", exitCode: 1, ranMs: 7000, stderrTail: said(dir) })));
    });

    it("brings more of a failed task than of one that succeeded, as from other machines, and reads no output of those that go on", async () => {
      const c = cluster();
      const [failed, whole, well, runs] = many(4) as [string, string, string, string];
      const long = (bytes: number) => Array.from({ length: bytes }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
      const exited = (exitCode: number, stderr: string) => ({ ".slaim/exit_code": `${exitCode}\n`, stderr, stdout: long(2000) });
      leave(c, failed, exited(3, long(4097)));
      leave(c, whole, exited(3, long(4096)));
      leave(c, well, exited(0, long(4097)));
      leave(c, runs, { stderr: long(4097) });
      c.queue([failed, "FAILED"], [whole, "FAILED"], [well, "COMPLETED"], [runs, "RUNNING"]);
      const { tasks } = await c.poll([failed, whole, well, runs]);
      const stdout = { stdoutTail: long(2000).slice(-1024), stdoutBytes: 2000 };
      expect(tasks.get(failed)).toMatchObject({ exitCode: 3, stderrTail: long(4097).slice(-3072), stderrHead: long(1024), stderrBytes: 4097, ...stdout });
      expect(tasks.get(whole)).toMatchObject({ exitCode: 3, stderrTail: long(4096), stderrHead: null, stderrBytes: 4096, ...stdout });
      expect(tasks.get(well)).toMatchObject({ exitCode: 0, ...NOTHING_KEPT, stderrTail: long(4097).slice(-500) });
      expect(tasks.get(runs)).not.toHaveProperty("stderrTail");
    });

    it("fails if it cannot tell of some, whichever they are", async () => {
      const c = cluster();
      const dirs = many(8);
      c.queue(...dirs.map((dir): [string, string] => [dir, "RUNNING"]));
      for (const part of [0, 3, 7]) {
        c.command("awk", `case "$*" in *"part=${part} "*) exit 1 ;; *) exec /usr/bin/awk "$@" ;; esac`);
        await expect(c.poll(dirs), `part ${part}`).rejects.toThrow("exit 1");
      }
    });

    it.skipIf(process.getuid!() === 0)("answers about the others if one cannot be marked, and does not give up that one", async () => {
      const c = cluster();
      leave(c, attempt, { ".slaim/ended": "-|-\n" });
      c.longAgo();
      chmodSync(join(c.executor.dir(attempt), ".slaim"), 0o500);
      c.queue([other, "RUNNING"]);
      for (const dirs of [[attempt, other], [other, attempt]]) expect([...(await c.poll(dirs)).tasks]).toMatchObject([[other, { state: "running" }]]);
      chmodSync(join(c.executor.dir(attempt), ".slaim"), 0o700);
      expect(await c.status()).toBeUndefined();
      c.longAgo();
      expect(await c.status()).toMatchObject({ state: "gone" });
    });

    it("looks at the first of them in any case, then at those whose jobs are over", async () => {
      const c = cluster();
      const dirs = many(40);
      const over = dirs.filter((_, i) => i % 8 === 7);
      c.queue(...dirs.map((dir): [string, string] => [dir, over.includes(dir) ? "OUT_OF_MEMORY" : "RUNNING"]));
      // Each of the eight parts tells of its five in the order in which it has looked at them.
      const told = [...(await c.poll(dirs)).tasks.keys()];
      const [first, second] = [0, 1].map((n) => told.filter((_, i) => i % 5 === n));
      expect(first!.sort()).toEqual(dirs.slice(0, 8));
      expect(second).toEqual(expect.arrayContaining(over.slice(1)));
    });

    describe("whose time is up", () => {
      /** By the clock the time is up once each of the eight parts has called this command with such arguments, and none goes on before that. The wait for exit codes, twice as long, is not over then. */
      const timeIsUpAfter = (c: ReturnType<typeof cluster>, name: string, args: string, script: string) => {
        const log = join(c.executor.home, `calls of ${name}`);
        writeFileSync(log, "");
        const all = `[ $(wc -l < '${log}') -ge 8 ]`;
        const wait = `echo call >> '${log}'; tries=0; until ${all} || [ $tries = 400 ]; do sleep 0.05; tries=$((tries + 1)); done`;
        c.command(name, `case "$*" in ${args}) ${wait} ;; esac; ${script}`);
        c.command("date", `if [ "$1" = +%s ] && ${all}; then echo $(($(/bin/date +%s) + 31)); else exec /bin/date "$@"; fi`);
      };

      it("answers about those it got to, and the next ones about the others, of which nothing changes until then", { timeout: 60_000 }, async () => {
        const c = cluster();
        const dirs = many(20);
        for (const dir of dirs) leave(c, dir, { ".slaim/ended": "-|-\n", ".slaim/node": "node7\n" });
        // Slurm knows none of them, for long: they are marked first, and lost if that is found.
        const marked = () => dirs.filter((dir) => c.has(".slaim/killed", dir));
        const next = (watch: string[]) => {
          for (const dir of dirs) c.longAgo(dir);
          timeIsUpAfter(c, "cat", "*/node", 'exec /bin/cat "$@"');
          return c.poll(watch);
        };
        const first = await next(dirs);
        expect([first.tasks.size, first.unreached, marked()]).toEqual([0, dirs.slice(8), dirs.slice(0, 8)]);
        const second = await next([...first.unreached!, ...dirs.slice(0, 8)]);
        expect([second.tasks.size, second.unreached, marked()]).toEqual([0, [...dirs.slice(16), ...dirs.slice(0, 8)], dirs.slice(0, 16)]);
        const third = await next([...second.unreached!, ...dirs.slice(8, 16)]);
        expect([[...third.tasks.keys()].sort(), third.unreached, marked()]).toEqual([dirs.slice(0, 4), dirs.slice(4, 16), dirs]);
        expect([...third.tasks.values()]).toMatchObject(Array(4).fill({ state: "gone" }));
      });

      it("tells of all that Slurm ended for their memory, as it forgets them soon, whatever exit code there is", { timeout: 40_000 }, async () => {
        const c = cluster();
        const dirs = many(20);
        for (const dir of dirs) leave(c, dir, { ".slaim/exit_code": "0\n", ".slaim/node": "node7\n" });
        const killed = [dirs[3]!, dirs[10]!, dirs[19]!];
        c.queue(...dirs.map((dir): [string, string, string] => [dir, killed.includes(dir) ? "OUT_OF_MEMORY" : "COMPLETED", "0:07"]));
        timeIsUpAfter(c, "cat", "*/node", 'exec /bin/cat "$@"');
        const { tasks, unreached } = await c.poll(dirs);
        expect([tasks.size, unreached]).toEqual([10, dirs.slice(8).filter((dir) => !killed.includes(dir))]);
        for (const dir of killed) expect(tasks.get(dir)).toMatchObject({ state: "gone", why: "memory_limit", ranMs: 7000, node: dir === dirs[3] ? "node7" : null });
      });

      it("has done the kills of jobs that wait or run before most others, keeps the rest, and answers about tasks all the same", { timeout: 40_000 }, async () => {
        const c = cluster();
        const [kills, watched] = [many(20), many(20, 6)];
        c.queue(...[...kills.slice(10), ...watched].map((dir): [string, string] => [dir, "RUNNING"]));
        timeIsUpAfter(c, "scancel", "*", `echo "$*" >> "$(dirname "$0")/log"`);
        const { tasks, unreached, undelivered } = await c.poll(watched, kills);
        expect([undelivered, tasks.size, unreached]).toEqual([[...kills.slice(0, 10), ...kills.slice(18)], 8, watched.slice(8)]);
        expect([c.calls().length, kills.filter((dir) => c.has(".slaim/killed", dir))]).toEqual([8, kills.slice(0, 8)]);
      });
    });
  });

  it("waits a while for the exit code of a job that is over, as other nodes may see a new file late", async () => {
    const c = cluster();
    await c.start();
    c.queue([attempt, "COMPLETED"]);
    expect(await c.status()).toBeUndefined();
    c.longAgo();
    expect(await c.status()).toMatchObject({ state: "gone", why: "directory_not_seen" });
    expect(c.has(".slaim/killed")).toBe(true); // whoever may have Slurm run it again
    writeFileSync(join(c.executor.dir(attempt), ".slaim/exit_code"), "3\n");
    expect(await c.status()).toMatchObject({ state: "exited", exitCode: 3 });
  });

  it("goes by what Slurm said last of a job that it has forgotten since", async () => {
    const c = cluster();
    await c.start();
    c.queue([attempt, "FAILED", "0:07"]);
    expect(await c.status()).toBeUndefined();
    c.queue();
    expect(await c.status()).toBeUndefined();
    c.longAgo();
    expect(await c.status()).toMatchObject({ state: "gone", why: "directory_not_seen", ranMs: 7000 });
    // Also if there is an exit code, and the answer to the poll that said more was lost.
    c.queue([attempt, "RUNNING"]);
    await c.poll([attempt]);
    writeFileSync(join(c.executor.dir(attempt), ".slaim/exit_code"), "137\n");
    c.queue([attempt, "OUT_OF_MEMORY", "0:07"]);
    await c.poll([attempt]);
    c.queue();
    expect(await c.status()).toMatchObject({ state: "gone", why: "memory_limit" });
  });

  it("waits for it also if Slurm ended the job, whose command may have ended well just before", async () => {
    for (const [state, why] of [["TIMEOUT", "time_limit"], ["NODE_FAIL", undefined]] as const) {
      const c = cluster();
      for (const dir of [attempt, other]) {
        await c.start({ runDir: dir });
        writeFileSync(join(c.executor.dir(dir), ".slaim/node"), "node7\n");
      }
      c.queue([attempt, state, "0:07"], [other, state, "0:07"]);
      expect((await c.poll([attempt, other])).tasks.size).toBe(0);
      c.queue(); // Slurm forgets them meanwhile
      expect((await c.poll([attempt, other])).tasks.size).toBe(0);
      writeFileSync(join(c.executor.dir(attempt), ".slaim/exit_code"), "0\n");
      expect(await c.status()).toMatchObject({ state: "exited", exitCode: 0 });
      c.longAgo(other);
      expect(await c.status(other)).toMatchObject({ state: "gone", why, ranMs: 7000 });
    }
  });

  it("takes a command that ended with 0 for a success only once Slurm has said that no process of it was killed for its memory", async () => {
    for (const [state, status] of [["OUT_OF_MEMORY", { state: "gone", why: "memory_limit" }], ["COMPLETED", { state: "exited", exitCode: 0 }]] as const) {
      const c = cluster();
      await c.start({ command: "sh -c 'kill -KILL $$' | wc -c" });
      c.runJob();
      expect(readFileSync(join(c.executor.dir(attempt), ".slaim/exit_code"), "utf8")).toBe("0\n");
      c.queue([attempt, "COMPLETING", "0:07"]);
      expect(await c.status()).toMatchObject({ state: "running" });
      c.queue([attempt, state, "0:07"]);
      expect(await c.status()).toMatchObject(status);
      c.queue(); // also if that answer was lost
      expect(await c.status()).toMatchObject(status);
    }
  });

  it("cannot tell the reason if Slurm forgot the job before anybody could ask", async () => {
    const c = cluster();
    await c.start({ command: "kill -KILL $$" });
    c.runJob();
    c.queue();
    // All that is left is what its end left behind.
    expect(await c.status()).toMatchObject({ state: "exited", exitCode: 137, node: "node7" });

    await c.start({ runDir: other });
    writeFileSync(join(c.executor.dir(other), ".slaim/node"), "node7\n");
    expect(await c.status(other)).toBeUndefined();
    c.longAgo(other);
    expect(await c.status(other)).toBeUndefined();
    c.longAgo(other);
    expect(await c.status(other)).toMatchObject({ state: "gone", why: undefined, node: "node7" });
  });

  it("does not wait for the exit code of a job that is over where nothing can be written any more", async () => {
    const c = cluster();
    mkdirSync(c.executor.dir(attempt), { recursive: true });
    writeFileSync(join(c.executor.dir(attempt), ".slaim"), "");
    c.queue([attempt, "FAILED"]);
    expect(await c.status()).toMatchObject({ state: "gone" });
  });
});

describe("what Slurm says of a task that waits", () => {
  it("is why, whatever characters that has, and when it expects to start it, in whatever zone the cluster is", async () => {
    for (const zone of ["UTC", "Asia/Kolkata", "America/New_York"]) {
      const c = cluster();
      c.target.slurm!.setup += `; export TZ=${zone}`;
      c.command("squeue", `sed "s/WINTER/${local(WINTER)}/; s/SUMMER/${local(SUMMER)}/" "$(dirname "$0")/jobs"`);
      const odd = "ReqNodeNotAvail, UnavailableNodes:n[1-3] (100% $HOME \\n | `x` * 'y')";
      c.queue([attempt, "PENDING", "0:00", "WINTER", odd], [other, "PENDING", "0:00"], ["third", "RUNNING", "2:00", "SUMMER"]);
      const { tasks } = await c.poll([attempt, other, "third"]);
      expect(tasks.get(attempt)).toMatchObject({ state: "waiting", reason: odd, startsAt: WINTER });
      expect(tasks.get(other)).toMatchObject({ state: "waiting", reason: null, startsAt: null });
      // Of one that has started it is when.
      expect(tasks.get("third")).toMatchObject({ state: "running", ranMs: 120_000, startedAt: SUMMER });
    }
  });
});

describe("what Slurm's answer means", () => {
  const says = (state: string, { ran = "10:00", code = "-", node = "node7", peak = "-", lost = "-" } = {}) =>
    parsePoll(`task ${attempt} ${state} ${ran} ${code} ${node} ${peak} ${lost}\ndone`, [attempt], []).tasks.get(attempt);

  it.each(["PENDING", "CONFIGURING", "REQUEUED", "REQUEUE_HOLD"])("%s: the task waits", (state) => {
    expect(says(state, { ran: "0:00", node: "-" })).toMatchObject({ state: "waiting", node: null, ranMs: null });
  });
  it("tells the start of a job that is over, but not of one that never started, whatever time Slurm gives for that", () => {
    const over = (line: string) =>
      parsePoll(`task ${attempt} ${line}\nstarts ${attempt} 2026-01-01T10:00:00 None\nclock 2026-01-01T11:00:00\ndone`, [attempt], [], Date.UTC(2026, 0, 1, 11)).tasks.get(attempt);
    expect(over("COMPLETED 10:00 0 node7 - -")).toMatchObject({ state: "exited", startedAt: Date.UTC(2026, 0, 1, 10) });
    expect(over("CANCELLED 0:00 - - - yes")).toMatchObject({ state: "gone", startedAt: null });
    // One that has just started, before its node shows.
    expect(over("RUNNING 0:00 - - - -")).toMatchObject({ state: "running", node: null, ranMs: 0, startedAt: Date.UTC(2026, 0, 1, 10) });
  });
  it.each(["RUNNING", "COMPLETING", "SUSPENDED", "A_STATE_OF_LATER"])("%s: the task runs, also if an exit code is there that Slurm may still explain", (state) => {
    expect(says(state)).toMatchObject({ state: "running", node: "node7", ranMs: 600_000 });
    for (const code of ["137", "0"]) expect(says(state, { code })).toMatchObject({ state: "running" });
  });
  it.each(["COMPLETED", "FAILED", "TIMEOUT", "NODE_FAIL", "CANCELLED", "-"])("%s with exit code 0: it succeeded", (state) => {
    expect(says(state, { code: "0" })).toMatchObject({ state: "exited", exitCode: 0 });
  });
  it("TIMEOUT: ended at the time limit, whatever other exit code its end left behind", () => {
    expect(says("TIMEOUT")).toBeUndefined();
    expect(says("TIMEOUT", { lost: "yes" })).toMatchObject({ state: "gone", why: "time_limit" });
    expect(says("TIMEOUT", { code: "137", peak: "2048" })).toMatchObject({ state: "gone", why: "time_limit", peakMemoryMb: 2 });
  });
  it("OUT_OF_MEMORY: ended at the memory limit, whatever exit code there is, or none", () => {
    for (const code of ["-", "137", "0"]) expect(says("OUT_OF_MEMORY", { code, peak: "2048" })).toMatchObject({ state: "gone", why: "memory_limit", peakMemoryMb: 2 });
  });
  it.each(["CANCELLED", "NODE_FAIL", "PREEMPTED", "BOOT_FAIL", "DEADLINE"])("%s: gone, and not by its own doing", (state) => {
    expect(says(state, { code: "143" })).toMatchObject({ state: "gone", why: undefined });
  });
  it.each(["COMPLETED", "FAILED", "-"])("%s with another exit code: it failed", (state) => {
    expect(says(state, { code: "3" })).toMatchObject({ state: "exited", exitCode: 3 });
  });
  it("without an exit code: nothing for some time, then gone, for lack of its directory if no node was in it", () => {
    for (const state of ["COMPLETED", "FAILED", "-"]) {
      expect(says(state)).toBeUndefined();
      expect(says(state, { lost: "yes" })).toMatchObject({ state: "gone", why: undefined });
    }
    expect(says("FAILED", { node: "-", ran: "0:00", lost: "yes" })).toMatchObject({ state: "gone", why: "directory_not_seen", ranMs: null });
    expect(says("-", { node: "-", lost: "yes" })).toMatchObject({ state: "gone", why: undefined });
  });
  it.each([["0:07", 7], ["59:59", 3599], ["2:00:00", 7200], ["1-00:00:01", 86_401], ["INVALID", null]])("a run time of %s", (ran, seconds) => {
    expect(says("RUNNING", { ran })).toMatchObject({ ranMs: seconds === null ? null : seconds * 1000 });
  });
});

describe("what a partition is", () => {
  const nodes = (...lines: string[]) => ["missing ", ...lines.map((l) => `nodes ${l}`), "arch x86_64", "os Linux", "freedisk_kb 2048"].join("\n");

  it("adds up its nodes, and tells those that a single task may fill", () => {
    const probe = parseProbe(nodes("   3 64 256000 idle 2-12:00:00 0/64/0/64", "   2 64 256000 mix 2-12:00:00 62/2/0/64", "   1 16 1024000 idle~ 2-12:00:00 0/16/0/16", "   1 8 1000 down* 2-12:00:00 0/0/8/8"), "batch");
    expect(probe).toEqual({
      os: "linux", arch: "x86_64", cores: 5 * 64 + 16 + 8, memoryMb: 5 * 256000 + 1024000 + 1000, freeDiskMb: 2, load1: null, freeMemoryMb: null, gpus: 0, missingTools: [],
      partition: {
        nodes: 7, freeCores: 3 * 64 + 2 * 2 + 16, hourStartsAt: null, longestStartsAt: null,
        largestNodes: [{ cores: 64, memoryMb: 256000 }, { cores: 16, memoryMb: 1024000 }], maxMinutes: 3600,
      },
    });
    expect(parseProbe(nodes("1 4 4000 alloc infinite 4/0/0/4"), "batch").partition).toMatchObject({ freeCores: 0, maxMinutes: null });
  });

  it("has free cores only on nodes that take jobs now, and where they go to one user as a whole, on those with nothing on them", () => {
    const states = ["idle", "idle~", "mix", "alloc", "resv", "maint", "drain", "drng", "down", "plnd", "comp", "idle*", "idle#", "idle$", "mix-", "mix*", "mix@"];
    // So that each state adds a digit of its own, which tells whether it counts.
    const lines = states.map((state, i) => `1 ${2 ** 20} 4000 ${state} infinite 0/${2 ** i}/0/${2 ** 20}`);
    const counted = (output: string) => states.filter((_, i) => parseProbe(output, "batch").partition!.freeCores! & (2 ** i));
    expect(counted(nodes(...lines))).toEqual(["idle", "idle~", "mix", "plnd", "mix-"]);
    expect(counted(`${nodes(...lines)}\nwhole_nodes yes`)).toEqual(["idle", "idle~", "plnd"]);
    expect(parseProbe(nodes("1 4 4000 mix infinite", "1 4 4000 idle infinite 0/4/0/4"), "batch").partition).toMatchObject({ freeCores: null });
  });

  it("tells when a new task would start by the head's clock, wherever the cluster is, and nothing if Slurm does not say", () => {
    const now = Date.UTC(2026, 0, 1, 0, 30);
    const said = (limit: string, ...lines: string[]) => {
      const { hourStartsAt, longestStartsAt } = parseProbe([nodes(`1 4 4000 mix ${limit} 1/3/0/4`), ...lines].join("\n"), "batch", now).partition!;
      return [hourStartsAt, longestStartsAt].map((at) => (at === null ? null : (at - now) / 60_000));
    };
    // There it is the evening before; a second has gone by since it was asked.
    const clock = "clock 2025-12-31T17:29:59";
    expect(said("infinite", "hour_starts 2025-12-31T17:29:58", "longest_starts 2026-01-01T03:00:59", clock)).toEqual([-2 / 60, 571 - 1 / 60]);
    expect(said("infinite", "longest_starts 2026-01-01T03:29:59", clock)).toEqual([null, 600 - 1 / 60]);
    // Where no job may run for an hour, Slurm refuses one that asks for it.
    expect(said("30:00", "longest_starts 2025-12-31T17:59:59", clock)).toEqual([30 - 1 / 60, 30 - 1 / 60]);
    expect(said("infinite", "hour_starts Unknown", "longest_starts 2026-01-01T03:29:59")).toEqual([null, null]);
  });

  it("says what is wrong if there is none, or no Slurm", () => {
    expect(() => parseProbe(nodes(), "batch")).toThrow(new PartitionError("Slurm has no partition batch there, or it has no nodes"));
    expect(() => parseProbe("missing sinfo sbatch\n", "batch")).toThrow(PartitionError);
    expect(() => parseProbe("missing sinfo sbatch\n", "batch")).toThrow(/no sinfo, sbatch.*setup line/);
  });

  it("is asked of the commands that the setup line brings", async () => {
    const c = cluster();
    await expect(c.executor.probe(c.target)).rejects.toThrow(/no sinfo, scontrol/);
    c.command("sinfo", 'case "$*" in *%N*) echo node7 ;; *) echo "4 4000 idle 1:00:00"; echo "4 4000 idle 1:00:00" ;; esac');
    c.command("scontrol", "echo '   NodeName=node7 Arch=aarch64 CoresPerSocket=4'; echo '   OS=Linux 6.1.0 #1 SMP'");
    expect(await c.executor.probe(c.target)).toMatchObject({ os: "linux", arch: "arm64", cores: 8, partition: { nodes: 2, freeCores: null, hourStartsAt: null, longestStartsAt: null, largestNodes: [{ cores: 4, memoryMb: 4000 }], maxMinutes: 60 } });
    c.command("sinfo", "true");
    await expect(c.executor.probe(c.target)).rejects.toThrow(PartitionError);
  });

  describe("asked of Slurm's commands", () => {
    /** A partition with a node that is in use and one that is not, whose jobs may run for two days. */
    const partition = (scontrol = "") => {
      const c = cluster({ account: "lab-1", sbatchArgs: "--qos=low" });
      c.command("sinfo", 'case "$*" in *%N*) echo node7 ;; *) echo "4 4000 mix 2-00:00:00 1/3/0/4"; echo "4 4000 idle 2-00:00:00 0/4/0/4" ;; esac');
      c.command("scontrol", `case "$*" in "--all show node node7") echo 'NodeName=node7 Arch=x86_64 OS=Linux 6.1.0' ;; "--all show partition batch") ${scontrol || "true"} ;; esac`);
      return c;
    };

    it("tells how much is free on the disk that the work directory is on", async () => {
      const c = partition();
      c.command("df", 'for path; do :; done; case "$path" in "$HOME/slaim") free=2048 ;; */scratch/ada/slaim) free=4096 ;; esac; echo Filesystem; echo "disk 9 9 $free 0% $path"');
      expect((await c.executor.probe(c.target)).freeDiskMb).toBe(2);
      mkdirSync(join(c.executor.home, "scratch"));
      c.target.slurm!.ownDir = join(c.executor.home, "scratch/ada");
      c.target.workDir = `${c.target.slurm!.ownDir}/slaim`;
      expect((await c.executor.probe(c.target)).freeDiskMb).toBe(4);
    });

    it("counts the free cores of shared nodes, and only those of empty ones where they are not shared", async () => {
      const says = (...lines: string[]) => `printf '%s\\n' ${lines.map((l) => `'${l}'`).join(" ")}`;
      for (const [scontrol, freeCores] of [
        [says("PartitionName=batch", "   DisableRootJobs=NO ExclusiveUser=NO GraceTime=0 Hidden=NO", "   RootOnly=NO ReqResv=NO OverSubscribe=NO"), 7],
        [says("PartitionName=batch", "   DisableRootJobs=NO ExclusiveUser=YES GraceTime=0 Hidden=NO"), 4],
        [says("PartitionName=batch", "   RootOnly=NO ReqResv=NO OverSubscribe=EXCLUSIVE"), 4],
        ["exit 1", 7],
      ] as const) {
        const c = partition(scontrol);
        expect((await c.executor.probe(c.target)).partition).toMatchObject({ nodes: 2, freeCores });
      }
    });

    it("asks when a small task would start as real ones are submitted, for an hour and for the longest time, in whatever zone the cluster is", async () => {
      for (const [zone, longest] of [["UTC", WINTER], ["Asia/Kolkata", WINTER], ["America/St_Johns", WINTER], ["America/St_Johns", SUMMER]] as const) {
        const c = partition();
        c.target.slurm!.setup += `; export TZ=${zone}`;
        // Slurm says the time of its own clock, for the shorter one that of now.
        c.command("sbatch", `{ printf '%s' sbatch; printf ' [%s]' "$@"; echo; } >> "$(dirname "$0")/log"
case "$*" in *--time=60*) at=$(date +%Y-%m-%dT%H:%M:%S) ;; *) at=${local(longest)} ;; esac
echo 'sbatch: a word from the site' >&2
echo "sbatch: Job 123 to start at $at using 1 processors on nodes node7 in partition batch" >&2`);
        const { hourStartsAt, longestStartsAt } = (await c.executor.probe(c.target)).partition!;
        expect(Math.abs(hourStartsAt! - Date.now())).toBeLessThan(40_000);
        expect(longestStartsAt).toBe(longest);
        const asked = (time: string) =>
          `sbatch [--partition=batch] [--account=lab-1] [--time=${time}] [--nodes=1] [--ntasks=1] [--cpus-per-task=1] [--mem=2048M] [--no-requeue] [--output=/dev/null] [--qos=low] [--test-only] [--wrap=true]`;
        expect(c.calls()).toEqual([asked("60"), asked("2-00:00:00")]);
      }
    });

    it("asks for a node with nothing on it where nodes go to one user as a whole, as Slurm may name another's otherwise", async () => {
      for (const [scontrol, exclusive] of [["echo ExclusiveUser=YES OverSubscribe=EXCLUSIVE", true], ["echo ExclusiveUser=YES", true], ["echo ExclusiveUser=NO OverSubscribe=FORCE:4", false]] as const) {
        const c = partition(scontrol);
        c.command("sbatch", `echo "$*" >> "$(dirname "$0")/log"`);
        await c.executor.probe(c.target);
        expect(c.calls()).toHaveLength(2);
        // Before the admin's own arguments, which are to win.
        for (const asked of c.calls()) expect(asked).toContain(`--output=/dev/null ${exclusive ? "--exclusive " : ""}--qos=low --test-only`);
      }
    });

    it("goes without what Slurm refuses to say", async () => {
      const c = partition();
      c.command("sbatch", 'case "$*" in *--time=60*) echo "allocation failure: Requested time limit is invalid" >&2; exit 1 ;; esac');
      expect((await c.executor.probe(c.target)).partition).toMatchObject({ freeCores: 7, hourStartsAt: null, longestStartsAt: null, maxMinutes: 2880 });
      // No limit is asked for as real tasks do.
      c.command("sinfo", 'case "$*" in *%N*) echo node7 ;; *) echo "CLUSTER: big"; echo "4 4000 mix infinite 1/3/0/4" ;; esac');
      c.command("sbatch", `echo "$*" >> "$(dirname "$0")/log"`);
      await c.executor.probe(c.target);
      expect(c.calls().at(-1)).toContain("--time=0 ");
    });
  });
});
