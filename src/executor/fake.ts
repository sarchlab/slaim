import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { MAX_RESULT_BYTES, type ResultFile, type ResultRequest } from "./results.ts";
import { FAILED, STDERR_TAIL_BYTES, STDERR_WHOLE } from "./scripts.ts";
import { LoginUnavailable, NOTHING_KEPT, PartitionError, type CachedFile, type Executor, type GoneReason, type OutputFile, type PartitionSize, type PollResult, type ProbeResult, type SlurmTarget, type Target, type TaskSpec, type TaskStatus } from "./types.ts";

interface FakeTask {
  spec: TaskSpec;
  status: TaskStatus;
  files: Map<string, string>;
  /** Of one handed to Slurm: under which account, and with what. */
  job?: { username: string; slurm: SlurmTarget };
}

/** What a probe finds, apart from the load and free memory of the moment. */
type Hardware = Omit<ProbeResult, "load1" | "freeMemoryMb">;

export interface FakeWorker {
  probe: Hardware;
  reachable: boolean;
  load1: number;
  freeMemoryMb: number;
  tasks: Map<string, FakeTask>;
  killed: string[];
  /** The input files it was sent, by their hashes. */
  cache: Map<string, Buffer>;
  /** Transfers of input files that were begun to it, also those that broke. */
  transfers: number;
  /** Awaited in each transfer before the file is there: tests hold transfers up with it, or break them by what it throws. */
  transfer: () => Promise<void>;
  /** On the login node of a Slurm cluster. */
  slurm?: {
    partitions: Map<string, PartitionSize>;
    /** What opens the accounts, by username: private keys, by their paths. */
    keys: Map<string, string[]>;
    /** Why Slurm takes no job at the moment. */
    refuses: string | null;
    /** The accounts it was asked about tasks as, one entry for each poll. */
    polls: string[];
  };
}

/** An in-memory cluster for tests. Workers are keyed by host name. */
export class FakeExecutor implements Executor {
  workers = new Map<string, FakeWorker>();
  /** The trusted host keys, by `host:port`. */
  hostKeys = new Map<string, string>();

  addWorker(host: string, probe: Partial<Hardware> = {}): FakeWorker {
    const worker: FakeWorker = {
      probe: { os: "linux", arch: "x86_64", cores: 8, memoryMb: 16384, freeDiskMb: 100_000, gpus: 0, missingTools: [], ...probe },
      reachable: true,
      load1: 0,
      freeMemoryMb: probe.memoryMb ?? 16384,
      tasks: new Map(),
      killed: [],
      cache: new Map(),
      transfers: 0,
      transfer: async () => {},
    };
    this.workers.set(host, worker);
    return worker;
  }

  /** The login node of a Slurm cluster. No account there takes a key yet. */
  addCluster(host: string, partitions: Record<string, Partial<PartitionSize>>): FakeWorker & Required<Pick<FakeWorker, "slurm">> {
    const size = { nodes: 4, freeCores: 128, hourStartsAt: null, longestStartsAt: null, largestNodes: [{ cores: 32, memoryMb: 128_000 }], maxMinutes: 1440 };
    return Object.assign(this.addWorker(host), {
      slurm: { partitions: new Map(Object.entries(partitions).map(([name, p]) => [name, { ...size, ...p }])), keys: new Map<string, string[]>(), refuses: null, polls: [] },
    });
  }

  private worker(target: Target): FakeWorker {
    const worker = this.workers.get(target.host);
    if (!worker || !worker.reachable) throw new Error(`cannot reach ${target.host}`);
    // As sshd does: by the key alone.
    if (worker.slurm && !worker.slurm.keys.get(target.user)?.includes(target.keyPath ?? "")) {
      throw new Error(`${target.user}@${target.host}: Permission denied (publickey).`);
    }
    return worker;
  }

  /** Slurm starts a task that waits there, or has run it for so long by now. */
  run(runDir: string, node: string, ranMs = 0): void {
    this.task(runDir)!.status = { state: "running", node, ranMs, peakMemoryMb: null, memoryMb: null };
  }

  /** Slurm has ended a task, or lost it. */
  end(runDir: string, why?: GoneReason, ranMs: number | null = null): void {
    this.task(runDir)!.status = { state: "gone", why, ranMs, peakMemoryMb: null };
  }

  /** The task attempt with this run directory, wherever it runs. */
  task(runDir: string): FakeTask | undefined {
    for (const w of this.workers.values()) {
      const t = w.tasks.get(runDir);
      if (t) return t;
    }
    return undefined;
  }

  /** Ends a running task, which leaves `files`; what there is of `stderr` and `stdout` among them is reported as a real worker does. */
  finish(runDir: string, exitCode: number, peakMemoryMb: number | null = null, files: Record<string, string> = {}): void {
    const t = this.task(runDir);
    if (!t) throw new Error(`no task ${runDir}`);
    for (const [path, content] of Object.entries(files)) t.files.set(path, content);
    const bytes = (path: string) => Buffer.from(t.files.get(path) ?? "");
    const text = (part: Buffer) => part.toString("utf8") || null;
    const [stderr, stdout] = [bytes("stderr"), bytes("stdout")];
    const long = stderr.length > STDERR_WHOLE;
    const kept = exitCode === 0
      ? { ...NOTHING_KEPT, stderrTail: text(stderr.subarray(-STDERR_TAIL_BYTES)) }
      : {
          stderrTail: text(long ? stderr.subarray(-FAILED.stderrTail) : stderr), stderrHead: long ? text(stderr.subarray(0, FAILED.stderrHead)) : null, stderrBytes: stderr.length,
          stdoutTail: text(stdout.subarray(-FAILED.stdoutTail)), stdoutBytes: stdout.length,
        };
    t.status = { ...t.status, state: "exited", exitCode, peakMemoryMb, ...kept };
  }

  /** What a running task uses at the next polls; by default nothing is told. */
  use(runDir: string, memoryMb: number): void {
    const t = this.task(runDir);
    if (t?.status.state !== "running") throw new Error(`${runDir} does not run`);
    t.status = { state: "running", memoryMb, peakMemoryMb: Math.max(t.status.peakMemoryMb ?? 0, memoryMb) };
  }

  trustHostKey({ host, port }: Pick<Target, "host" | "port">, hostKey: string): void {
    this.hostKeys.set(`${host}:${port ?? 22}`, hostKey);
  }

  async probe(target: Target): Promise<ProbeResult> {
    const w = this.worker(target);
    if (!target.slurm) return { ...w.probe, load1: w.load1, freeMemoryMb: w.freeMemoryMb };
    const partition = w.slurm!.partitions.get(target.slurm.partition);
    if (!partition) throw new PartitionError(`Slurm has no partition ${target.slurm.partition} there`);
    const total = (of: "cores" | "memoryMb") => partition.nodes * Math.max(...partition.largestNodes.map((node) => node[of]));
    return { ...w.probe, cores: total("cores"), memoryMb: total("memoryMb"), load1: null, freeMemoryMb: null, partition };
  }

  setTransferLimit(_cluster: string, _limit: number | null, _registration?: string): void {}

  async checkTransfer(target: Target): Promise<void> {
    if (!this.workers.get(target.host)?.reachable) throw new LoginUnavailable(`cannot reach ${target.host}`);
    this.worker(target);
  }

  async checkAccess(target: Target): Promise<void> {
    const { partitions, refuses } = this.worker(target).slurm!;
    if (!partitions.has(target.slurm!.partition)) throw new Error("sbatch: error: invalid partition specified");
    if (refuses) throw new Error(refuses);
  }

  async startTask(target: Target, spec: TaskSpec, stillWanted = () => true): Promise<boolean> {
    if (!stillWanted()) return false;
    const w = this.worker(target);
    if (target.slurm && w.slurm!.refuses) throw new Error(w.slurm!.refuses);
    const files = new Map<string, string>();
    for (const { name, hash } of spec.inputs ?? []) {
      const content = w.cache.get(hash);
      if (!content) throw new Error(`${target.host} has no input file ${hash}`);
      files.set(name, content.toString("utf8"));
    }
    w.tasks.set(spec.runDir, {
      spec, files,
      status: { state: target.slurm ? "waiting" : "running", peakMemoryMb: null, memoryMb: null },
      ...(target.slurm && { job: { username: target.user, slurm: target.slurm } }),
    });
    return true;
  }

  async missingInputs(target: Target, files: CachedFile[], signal: AbortSignal): Promise<string[]> {
    signal.throwIfAborted();
    const w = this.worker(target);
    return files.map((f) => f.hash).filter((hash) => !w.cache.has(hash));
  }

  async putInput(target: Target, { hash, size }: CachedFile, content: Readable, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const w = this.worker(target);
    w.transfers++;
    const brokenOff = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    await Promise.race([w.transfer(), brokenOff]);
    const data = await buffer(content);
    if (data.length !== size) throw new Error(`only ${data.length} of ${size} bytes arrived`);
    this.worker(target).cache.set(hash, data);
  }

  async poll(target: Target, watch: string[], kill: string[]): Promise<PollResult> {
    const w = this.worker(target);
    w.slurm?.polls.push(target.user);
    for (const dir of kill) {
      w.killed.push(dir);
      const t = w.tasks.get(dir);
      if (t?.status.state === "running" || t?.status.state === "waiting") t.status = { state: "gone", peakMemoryMb: t.status.peakMemoryMb };
    }
    const tasks = new Map<string, TaskStatus>();
    for (const dir of watch) tasks.set(dir, w.tasks.get(dir)?.status ?? { state: "gone", peakMemoryMb: null });
    if (target.slurm) return { tasks, load1: null, freeMemoryMb: null, freeDiskMb: null };
    return { tasks, load1: w.load1, freeMemoryMb: w.freeMemoryMb, freeDiskMb: w.probe.freeDiskMb };
  }

  async readResults(target: Target, files: ResultRequest[], signal: AbortSignal): Promise<ResultFile[]> {
    const results: ResultFile[] = [];
    let room = MAX_RESULT_BYTES;
    for (const { runDir, name } of files) {
      signal.throwIfAborted();
      const stream = await this.readFile(target, runDir, name);
      const data = stream && await buffer(stream);
      if (!data) results.push("missing");
      else if (data.length > MAX_RESULT_BYTES) results.push("large");
      else if (data.length > room) break;
      else {
        room -= data.length;
        results.push(data);
      }
    }
    return results;
  }

  async listFiles(target: Target, runDir: string): Promise<OutputFile[] | null> {
    const t = this.worker(target).tasks.get(runDir);
    return t ? [...t.files].map(([path, content]) => ({ path, size: content.length })) : null;
  }

  async readFile(target: Target, runDir: string, path: string): Promise<Readable | null> {
    const content = this.worker(target).tasks.get(runDir)?.files.get(path);
    return content === undefined ? null : Readable.from([Buffer.from(content)]);
  }

  async archive(target: Target, runDir: string): Promise<Readable | null> {
    if (!this.worker(target).tasks.has(runDir)) return null;
    return Readable.from([Buffer.from(`archive of ${runDir} on ${target.host}`)]);
  }

  async close(): Promise<void> {}
}
