import type { Readable } from "node:stream";
import type { ResultFile, ResultRequest } from "./results.ts";

/** An account on a machine, as ssh is given it. */
export interface Login {
  user: string;
  host: string;
  port: number | null;
}

/** How to reach a worker over SSH, and where slaim keeps its files there. */
export interface Target extends Login {
  /** Relative to the SSH user's home. On a partition it may also be an absolute path. */
  workDir: string;
  /** The private key of a slaim user, if this is their own account: it alone opens it. Without it, the head's key does. */
  keyPath?: string;
  /** The head's own login on a machine from where that account can be reached, if the head cannot reach it directly. */
  jumpHost?: Login | null;
  /** Tasks run there as jobs of Slurm, and the machine reached is only the cluster's login node. */
  slurm?: SlurmTarget;
  /** Effective file endpoint, shared storage identity and total transfer limit of a configured cluster. */
  transfer?: { cluster: string; registration?: string; owner: string; host: string; port: number | null; limit: number };
}

/** File operations use the same SSH account, key, jump host and directory as job management. */
export function transferTarget(target: Target): Target {
  const t = target.transfer;
  return t ? { ...target, host: t.host, port: t.port } : target;
}

/** Only transfers within one authorized storage context may share work. Partition and module setup are immaterial. */
export function transferScope(target: Target): string {
  const { transfer, user, workDir, keyPath, jumpHost, slurm } = target;
  return JSON.stringify([
    transfer?.cluster, transfer?.registration, transfer?.owner, addressKey(transferTarget(target)), user, keyPath,
    jumpHost && [addressKey(jumpHost), jumpHost.user], workDir, slurm?.ownDir,
  ]);
}

/** How jobs are given to one partition of a Slurm cluster. */
export interface SlurmTarget {
  partition: string;
  /** A line of shell, from an admin, that makes Slurm's commands available; null if they are anyway. */
  setup: string | null;
  /** Further arguments for `sbatch`, from an admin and as in a shell; null for none. */
  sbatchArgs: string | null;
  /** The Slurm account that the user's jobs are charged to; null: the one that Slurm takes for them. */
  account: string | null;
  /** The longest that a job may run there; null: as long as it takes; left out: not known yet. */
  maxMinutes?: number | null | undefined;
  /** If the work directory is an absolute path: the first directory on the way there that is to be this account's own. */
  ownDir?: string | undefined;
}

/** The address of a machine in one form, whichever way it was entered: users' accounts and host keys are kept by it. */
export const addressKey = ({ host, port }: Pick<Target, "host" | "port">): string => `${host.toLowerCase()}:${port ?? 22}`;

/** What a partition is, as Slurm tells it. */
export interface PartitionSize {
  nodes: number;
  /** The idle cores of nodes that take jobs now, some of them perhaps only short ones, until a larger job starts there. Null if Slurm did not say, as are the next two. */
  freeCores: number | null;
  /**
   * When Slurm expected at the last probe to start a new small task that asks
   * for an hour, and one that asks for the longest time. That is usually too
   * late: Slurm takes others' tasks to run for as long as they may.
   */
  hourStartsAt: number | null;
  longestStartsAt: number | null;
  /** The nodes that no other surpasses in both, those with most cores first: a job must fit one of them. */
  largestNodes: { cores: number; memoryMb: number }[];
  /** The longest that a job may run; null: as long as it takes. */
  maxMinutes: number | null;
}

export interface ProbeResult {
  os: string; // "linux" | "macos"
  arch: string; // "x86_64" | "arm64" | whatever `uname -m` says
  /** Of a partition, this and the next are those of all its nodes together. */
  cores: number;
  memoryMb: number;
  freeDiskMb: number;
  /** Load and free memory at the time of the probe; null for a partition, whose nodes slaim does not look at. */
  load1: number | null;
  freeMemoryMb: number | null;
  gpus: number;
  /** Tools slaim needs on the worker that were not found. */
  missingTools: string[];
  /** Only of a partition. */
  partition?: PartitionSize;
}

/** A file as machines keep it in their caches: known by what is in it, whatever it is called. */
export interface CachedFile {
  /** SHA-256 of its content, in hex. */
  hash: string;
  size: number;
}

/** An input file of a task: its name in the task's directory, and the `CachedFile` it is a copy of. */
export interface TaskInput {
  name: string;
  hash: string;
}

export interface TaskSpec {
  /** Directory of this task attempt, relative to the worker's work directory. */
  runDir: string;
  command: string;
  env: Record<string, string>;
  /** Copied from the worker's cache, where they must be, before the command runs (default: none). */
  inputs?: TaskInput[];
  /** What Slurm is asked for on a partition, and holds the task to (default: what it gives if not asked); of the time, null is for no limit. */
  cores?: number;
  memoryMb?: number;
  minutes?: number | null;
}

/** What is kept of the output of a task that exited, as text decoded from its bytes. All but the first is only of one that failed, else null. */
export interface KeptOutput {
  /** The end of its stderr: of one that failed 3 KB, or all of it if there is no `stderrHead`; else 500 bytes. Null if it wrote none or it could not be read. */
  stderrTail: string | null;
  /** The first 1 KB, if it wrote more than 4 KB to stderr. */
  stderrHead: string | null;
  /** How much it wrote there; null if that could not be told. */
  stderrBytes: number | null;
  /** The last 1 KB of its stdout, and how much it wrote there; null as of stderr. */
  stdoutTail: string | null;
  stdoutBytes: number | null;
}
export const NOTHING_KEPT: KeptOutput = { stderrTail: null, stderrHead: null, stderrBytes: null, stdoutTail: null, stdoutBytes: null };

export type TaskStatus = (
  /** Slurm has it and has not started it: why, in Slurm's words, and when it expects to; null if it does not say. */
  | { state: "waiting"; reason?: string | null; startsAt?: number | null }
  /** `memoryMb`: what its processes use now, null if that could not be told. */
  | { state: "running"; memoryMb: number | null }
  | ({ state: "exited"; exitCode: number } & KeptOutput)
  /** No live process and no exit code that counts: never started, died with its worker, or ended by Slurm, which may tell why. */
  | { state: "gone"; why?: GoneReason | undefined }
) & {
  peakMemoryMb: number | null;
  /** Only on a partition: the node it runs or ran on, for how long, and when Slurm started it, as far as that is known. */
  node?: string | null;
  ranMs?: number | null;
  startedAt?: number | null;
};

/** Its time was up, it used more memory than Slurm was asked for, or its node has not found its directory. */
export type GoneReason = "time_limit" | "memory_limit" | "directory_not_seen";

export interface PollResult {
  /** Without those of which nothing can be said yet. */
  tasks: Map<string, TaskStatus>;
  /** Only of a partition: those that it had no time for, in the order in which they were asked about. What was known of them stays. */
  unreached?: string[];
  /** Only of a partition: those attempts that are still to be killed, for lack of time or as their submission may be on its way. */
  undelivered?: string[];
  /** These are null for a partition. */
  load1: number | null;
  freeMemoryMb: number | null;
  freeDiskMb: number | null;
}

/**
 * Whether what ssh said is that this account did not take the key. ssh names
 * the account and the host, so that neither the refusal of a jump host nor
 * anything that is said on the machine itself passes for it.
 */
export const isRefused = ({ user, host }: Pick<Login, "user" | "host">, said: string): boolean => said.includes(`${user}@${host.toLowerCase()}: Permission denied (`);

/** A partition cannot be used, whoever asks. Without what ssh says: everybody may read it. */
export class PartitionError extends Error {}

/** No reply from the login node during verification gives no evidence about a previously verified file route. */
export class LoginUnavailable extends Error {}

export interface OutputFile {
  path: string;
  size: number;
}

/**
 * Everything the head does on workers. Every method rejects if the worker
 * cannot be reached.
 */
export interface Executor {
  /** Resize a live cluster's stream budget, or remove the registration with null. */
  setTransferLimit(cluster: string, limit: number | null, registration?: string): void;
  /**
   * With `hostKey` (`ssh-ed25519 AAAA…`), over a connection of its own and
   * only if the machine shows this host key; it is not remembered.
   */
  probe(target: Target, hostKey?: string): Promise<ProbeResult>;
  /** Rejects, with the reason, if Slurm would not take a task for the partition from this account. Submits nothing. */
  checkAccess(target: Target): Promise<void>;
  /** Checks shared storage independently of Slurm. Throws LoginUnavailable if the login node did not answer. */
  checkTransfer(target: Target): Promise<void>;
  /**
   * From now on this host key is the only one accepted at the address,
   * whatever was known before. An address for which this was never called is
   * trusted at the first connection.
   */
  trustHostKey(address: Pick<Target, "host" | "port">, hostKey: string): void;
  /**
   * Starts a task detached from the connection, or on a partition hands it
   * to Slurm, which starts it when it can. The start may have to wait
   * for its turn; `stillWanted` is asked right before the command is sent,
   * and if it says no, nothing is sent and the result is false.
   *
   * On a partition it rejects only if Slurm certainly has no job of it. If the
   * answer is lost, Slurm may run the task all the same, so that it must not
   * be started anywhere else: polls tell what has become of it.
   */
  startTask(target: Target, spec: TaskSpec, stillWanted?: () => boolean): Promise<boolean>;
  /**
   * The hashes of those of the files that are not in the worker's cache. The
   * others are marked as used now. The question may have to wait for its turn;
   * if `signal` is aborted by then, it is not sent, and the call rejects.
   */
  missingInputs(target: Target, files: CachedFile[], signal: AbortSignal): Promise<string[]>;
  /**
   * Puts a file in the worker's cache, whole or not at all, and deletes what
   * no start has used there for long. Rejects if `signal` breaks it off, or if
   * it makes no progress for as long as a command may take.
   */
  putInput(target: Target, file: CachedFile, content: Readable, signal: AbortSignal): Promise<void>;
  /**
   * One round trip per worker: kills the task attempts in `kill`, then
   * reports the status and the memory use of those in `watch`, and the
   * worker's load, free memory and free disk.
   */
  poll(target: Target, watch: string[], kill: string[]): Promise<PollResult>;
  /** One bounded batch on shared storage. A nonempty prefix, in request order; continue with the remaining files. */
  readResults(target: Target, files: ResultRequest[], signal: AbortSignal): Promise<ResultFile[]>;
  /** Files in a task's directory, or null if the directory does not exist. */
  listFiles(target: Target, runDir: string): Promise<OutputFile[] | null>;
  /**
   * Streams one file of a task's directory, or null if there is no such file.
   * The stream ends without an error only if the whole file was delivered.
   */
  readFile(target: Target, runDir: string, path: string): Promise<Readable | null>;
  /** Streams a task's directory as a gzipped tar archive, or null if the directory does not exist. */
  archive(target: Target, runDir: string): Promise<Readable | null>;
  /** Releases connections. */
  close(): Promise<void>;
}
