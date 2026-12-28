import { ownerOf, runDir, type Job, type Machine, type Store, type Task } from "./db.ts";
import type { Dispatcher } from "./dispatcher.ts";
import type { Executor, PollResult, Target, TaskStatus } from "./executor/types.ts";
import type { MonitorOptions } from "./monitor.ts";
import type { PolicyEvent } from "./policy/events.ts";
import type { MemoryUser } from "./scheduler.ts";

type Running = Task & { job: Job };

/** What there is to ask a machine about: the task attempts that run there, and those to kill, by run directory. */
export interface Business {
  watched: Running[];
  kills: string[];
}

export const dirOf = (t: Running) => runDir(t.job, t);

/** The tasks of an answer that run, with what each uses, and when the machine was asked. */
export interface Answer {
  result: PollResult;
  running: (Task & MemoryUser)[];
  issuedAt: number;
}

/** Asks machines what became of the tasks that run there, and records the answers. */
export class TaskPolls {
  private store: Store;
  private executor: Executor;
  private dispatcher: Dispatcher;
  private emit: (event: PolicyEvent) => void;
  private options: () => MonitorOptions;

  constructor(store: Store, executor: Executor, dispatcher: Dispatcher, emit: (event: PolicyEvent) => void, options: () => MonitorOptions) {
    this.store = store;
    this.executor = executor;
    this.dispatcher = dispatcher;
    this.emit = emit;
    this.options = options;
  }

  /** What a machine is to be asked about now; with `owner` (a `userKey`) only what is of this user's tasks. */
  business(machine: Machine, owner?: string): Business {
    // Of an attempt whose input files are still on their way nothing runs, and
    // nothing will now that it is to be killed: that is done already, and the
    // machine need not wait for the files to take other tasks.
    this.store.clearKills(machine.name, this.store.pendingKills(machine.name).filter((dir) => this.dispatcher.isDelivering(dir)));
    // An attempt whose start is still on its way has no files on the worker
    // yet: it cannot be polled, and a kill for it would do nothing and be
    // forgotten. Both wait for a poll issued after the start was answered.
    const counts = (dir: string) => !this.dispatcher.isStarting(dir) && (owner === undefined || ownerOf(dir) === owner);
    return {
      watched: this.store.runningTasks(machine.name).filter((t) => counts(dirOf(t))),
      kills: this.store.pendingKills(machine.name).filter(counts),
    };
  }

  /**
   * Sends a poll and records its answer: what became of the tasks, the kills
   * delivered, and the machine's load. Resolves with `error` if the machine
   * does not answer, and with null, having recorded nothing, if by then it is
   * not the one that was asked (`applies`): its answer, or its silence, says
   * nothing any more.
   */
  async send(machine: Machine, target: Target, { watched, kills }: Business, applies: () => boolean): Promise<Answer | { error: Error } | null> {
    // Starts answered while the poll is under way may not be in its measurement.
    const issuedAt = Date.now();
    let result: PollResult;
    try {
      result = await this.executor.poll(target, watched.map(dirOf), kills);
    } catch (e) {
      return applies() ? { error: e as Error } : null;
    }
    // The machine was removed during the poll (and perhaps another one
    // registered under its name), or its account or work directory was
    // changed: the answer is about a machine we no longer have.
    if (!applies()) return null;
    this.store.clearKills(machine.name, kills.filter((dir) => !result.undelivered?.includes(dir)));
    const { load1, freeMemoryMb, freeDiskMb } = result;
    // A partition is not measured.
    if (load1 !== null) this.store.updateMachine(machine.name, { load1, freeMemoryMb, freeDiskMb, measuredAt: issuedAt });
    const running: Answer["running"] = [];
    const unreached = new Set(result.unreached);
    for (const before of watched) {
      const status = result.tasks.get(dirOf(before));
      // The task may have been cancelled or lost while the poll was under way.
      const task = this.store.getTask(before.id)!;
      if (task.state !== "running" || task.attempt !== before.attempt) continue;
      if (unreached.has(dirOf(before))) continue;
      if (!status) {
        // Nothing can be said of it yet, not even that it still waits in Slurm.
        this.store.recordSlurmWait(task.id, null);
        continue;
      }
      this.record(machine, { ...task, job: before.job }, status, issuedAt);
      if (status.state === "running") running.push({ ...task, startedAt: task.startedAt ?? issuedAt, memoryMb: status.memoryMb ?? 0 });
    }
    return { result, running, issuedAt };
  }

  /** Records what a poll, issued at `askedAt`, says of a running task. */
  private record(machine: Machine, task: Running, status: TaskStatus, askedAt: number): void {
    if (status.node) this.store.recordNode(task.id, status.node);
    if (status.state === "waiting") {
      // It counts until the next poll, and as long again for the answer to that.
      const { slurmPollSeconds, pollIntervalSeconds } = this.options();
      const until = askedAt + 2 * Math.max(slurmPollSeconds, pollIntervalSeconds) * 1000;
      return this.store.recordSlurmWait(task.id, { reason: status.reason ?? null, startsAt: status.startsAt ?? null, until });
    }
    // Of one that is over only Slurm can tell the start: it may have ended long before this poll.
    const startedAt = status.state === "running" && status.ranMs != null ? Date.now() - status.ranMs : status.startedAt;
    if (startedAt != null) this.store.recordSlurmStart(task.id, startedAt);
    if (status.state === "running") {
      this.store.confirmTaskStart(task.id);
      const seen = Math.max(status.peakMemoryMb ?? 0, status.memoryMb ?? 0);
      if (seen > 0) this.store.recordTaskPeak(task.id, seen);
      return;
    }
    this.store.transaction(() => {
      // First, for the task's history.
      if (status.ranMs) this.store.recordRunTime(task.id, status.ranMs);
      if (status.state === "gone") return this.lose(machine, task, status);
      const { exitCode, stderrTail } = status;
      this.store.confirmTaskStart(task.id);
      // One too short to be sampled used next to nothing.
      this.store.recordTaskPeak(task.id, status.peakMemoryMb ?? 0);
      this.store.finishTask(task.id, exitCode, stderrTail);
      const succeeded = exitCode === 0 ? 1 : 0;
      this.emit({ type: "tasks_finished", jobId: task.jobId, machine: machine.name, succeeded, failed: 1 - succeeded, cancelled: 0 });
    });
  }

  /** Records that a running task attempt is over without having ended by itself: the task is queued again. */
  private lose(machine: Machine, task: Running, { peakMemoryMb, why }: Extract<TaskStatus, { state: "gone" }>): void {
    // Its system may have killed it for the memory it used.
    if (peakMemoryMb !== null) this.store.recordTaskPeak(task.id, peakMemoryMb);
    const reason = why === "directory_not_seen" ? "start_failed" : (why ?? "process_gone");
    this.store.loseTask(task, reason, { kill: false });
    this.emit({ type: why === "memory_limit" ? "tasks_stopped" : "tasks_lost", jobId: task.jobId, machine: machine.name, tasks: 1 });
    // As with any start that fails there: the user's next tasks would fare no better.
    if (why === "directory_not_seen") this.store.setSlurmAccess(machine, task.job.user, DIRECTORY_NOT_SEEN(machine));
  }
}

/** What is wrong with an account then, until its user asks for a check. */
export const DIRECTORY_NOT_SEEN = ({ workDir }: Machine) =>
  `the compute nodes do not see the work directory, ${workDir.startsWith("/") ? workDir : `${workDir} in the account's home`}: it must be on storage that they share with the login node. Once it is, check again`;
