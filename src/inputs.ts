import { createHash } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { Artifacts } from "./artifacts.ts";
import { jobDir, type Job } from "./db.ts";
import type { CachedFile, Executor, Target, TaskInput } from "./executor/types.ts";

/** Where the head keeps the files uploaded for a job. */
export const inputDir = (dataDir: string, job: Pick<Job, "id" | "user">): string => join(dataDir, jobDir(job), "inputs");

/** Below a directory, whatever that is, and in the form that names each file in one way: any lone surrogate would be written as the same character. */
export const isRelativePath = (path: string): boolean =>
  path.split("/").every((s) => s !== "" && s !== "." && s !== "..") && !/[\0\n]/.test(path) && path.isWellFormed();

/** The job has no uploaded file at this path: no start of the task can succeed. */
export class InputMissing extends Error {
  constructor(path: string) {
    super(`no input file ${path} was uploaded for the job`);
  }
}

/** What opening a path says if there is no such file; a name that is too long cannot have been uploaded. */
const ABSENT = ["ENOENT", "ENOTDIR", "ENAMETOOLONG"];

/** The pauses before a check of a cache, or a transfer, that failed is tried again. */
const PAUSES_MS = [2_000, 10_000];

const CHUNK = 256 * 1024;

/**
 * The content of an open file, from its start. An upload that replaces the
 * file puts another one in its place, so this one stays as it is.
 */
async function* contentOf(file: FileHandle): AsyncGenerator<Buffer> {
  for (let at = 0; ; ) {
    const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(CHUNK), 0, CHUNK, at);
    if (bytesRead === 0) return;
    yield buffer.subarray(0, bytesRead);
    at += bytesRead;
  }
}

/** An uploaded file, open: what is hashed is what is sent. */
type OpenInput = CachedFile & { handle: FileHandle };

/**
 * Brings the input files of tasks to the machines where they start, over the
 * connections that the starts use. A machine keeps what it was sent in a
 * cache, by content, so a file goes to each machine once, however many tasks
 * and jobs need it there.
 */
export class InputDelivery {
  /** Hashes worked out so far, by the file's path; `version` tells whether the file is still the same. */
  private hashes = new Map<string, { version: string; hash: Promise<string> }>();
  /** Files being looked for in a machine's cache, or on their way there, by machine and content. */
  private underWay = new Map<string, Promise<void>>();
  private stopping = new AbortController();

  private artifacts: Artifacts;
  private dataDir: string;
  private executor: Executor;
  private pausesMs: number[];

  constructor(dataDir: string, executor: Executor, artifacts: Artifacts, pausesMs = PAUSES_MS) {
    this.dataDir = dataDir;
    this.executor = executor;
    this.artifacts = artifacts;
    this.pausesMs = pausesMs;
  }

  /**
   * Resolves once each of these uploads of a job (`inputs`: path by name) is
   * in the machine's cache, with what a start needs to copy them from there.
   * Rejects with `InputMissing` if one was not uploaded, and with another
   * error if one could not be sent, or if `stop` broke it off.
   */
  async deliver(target: Target, job: Pick<Job, "id" | "user">, inputs: Record<string, string>): Promise<TaskInput[]> {
    const files = new Map<string, OpenInput>();
    try {
      for (const path of Object.values(inputs)) if (!files.has(path)) files.set(path, await this.open(job, path));
      await this.bring(target, [...files.values()]);
      return Object.entries(inputs).map(([name, path]) => ({ name, hash: files.get(path)!.hash }));
    } finally {
      await Promise.all([...files.values()].map((f) => f.handle.close()));
    }
  }

  /** Breaks off what is under way, for good: the head is shutting down. */
  stop(): void {
    this.stopping.abort();
  }

  private async open(job: Pick<Job, "id" | "user">, path: string): Promise<OpenInput> {
    // Part of the path may be what a machine says of itself, and any task that ran there can have changed that:
    // it must not lead to other files of the head. Nothing can have been uploaded at such a path.
    if (!isRelativePath(path)) throw new InputMissing(path);
    const artifact = this.artifacts.input(job.id, path);
    const file = artifact?.file ?? join(inputDir(this.dataDir, job), path);
    const handle = await open(file).catch((e: NodeJS.ErrnoException) => {
      throw ABSENT.includes(e.code ?? "") ? new InputMissing(path) : e;
    });
    try {
      const s = await handle.stat({ bigint: true });
      if (!s.isFile()) throw new InputMissing(path);
      const hash = await this.hash(file, `${s.ino} ${s.mtimeNs} ${s.size}`, handle);
      if (artifact && artifact.sha256 !== hash) throw new InputMissing(path);
      return { handle, size: Number(s.size), hash };
    } catch (e) {
      await handle.close();
      throw e;
    }
  }

  private hash(file: string, version: string, handle: FileHandle): Promise<string> {
    const known = this.hashes.get(file);
    if (known?.version === version) return known.hash;
    const hash = this.sha256(handle);
    this.hashes.set(file, { version, hash });
    hash.catch(() => {
      if (this.hashes.get(file)?.hash === hash) this.hashes.delete(file);
    });
    return hash;
  }

  private async sha256(handle: FileHandle): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of contentOf(handle)) {
      this.stopping.signal.throwIfAborted();
      hash.update(chunk);
    }
    return hash.digest("hex");
  }

  /** Waits for files that are on their way to the machine already, and sees to the others. */
  private async bring(target: Target, files: OpenInput[]): Promise<void> {
    const key = (f: CachedFile) => JSON.stringify([target.user, target.host, target.port, target.workDir, target.keyPath, f.hash]);
    const mine = [...new Map(files.map((f) => [f.hash, f])).values()].filter((f) => !this.underWay.has(key(f)));
    if (mine.length > 0) {
      const missing = this.insist(() => this.executor.missingInputs(target, mine, this.stopping.signal));
      for (const f of mine) {
        const there = missing.then((hashes) => (hashes.includes(f.hash) ? this.send(target, f) : undefined));
        this.underWay.set(key(f), there.finally(() => this.underWay.delete(key(f))));
      }
    }
    // All are waited for, also if one fails: others may wait for the rest, which are read from this start's open files.
    const ended = await Promise.allSettled(files.map((f) => this.underWay.get(key(f))));
    for (const e of ended) if (e.status === "rejected") throw e.reason;
  }

  private send(target: Target, file: OpenInput): Promise<void> {
    return this.insist(() => this.executor.putInput(target, file, Readable.from(contentOf(file.handle)), this.stopping.signal));
  }

  /** A connection may break now and then: what fails is tried again, as often as there are pauses. */
  private async insist<T>(attempt: () => Promise<T>): Promise<T> {
    for (const pause of this.pausesMs) {
      try {
        return await attempt();
      } catch {
        await sleep(pause, undefined, { signal: this.stopping.signal });
      }
    }
    return attempt();
  }
}
