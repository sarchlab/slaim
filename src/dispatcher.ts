import { admits, limits, ownerOf, reservedMemoryMb, runDir, userKey, type Job, type Machine, type Partition, type ScheduledTask, type Store, type Task } from "./db.ts";
import type { Executor, Target, TaskInput } from "./executor/types.ts";
import { InputMissing, type InputDelivery } from "./inputs.ts";
import type { PolicyEvent } from "./policy/events.ts";
import { isTooLarge, schedule, type MachineState, type SchedulerInput, type SchedulerParams } from "./scheduler.ts";

/**
 * What the scheduler needs to know about a machine. A machine starts tasks
 * from its queue only when it is ready, not draining, and its load and free
 * memory have been measured.
 */
function machineState(m: Machine, params: SchedulerParams): MachineState {
  return {
    name: m.name,
    schedulable: m.status === "ready" && !m.draining && m.measuredAt !== null,
    capacity: limits(m, params),
    admits: admits(m, params),
    cores: m.cores ?? 0,
    load1: m.load1,
    freeMemoryMb: m.freeMemoryMb,
    reservedMemoryMb: reservedMemoryMb(m, params),
    measuredAt: m.measuredAt,
  };
}

/** The tasks as the scheduler sees them. Slurm gives out whole cores only. */
function base(store: Store, tasks: ScheduledTask[]) {
  const partitions = new Set(store.partitionsAt().map((m) => m.name));
  return tasks.map(({ id, machine, bookedMemoryMb, cores, memoryMb, gpus, diskMb, startedAt, peakMemoryMb }) => ({
    id, machine, bookedMemoryMb, startedAt, peakMemoryMb,
    declared: { cores: partitions.has(machine) ? Math.ceil(cores) : cores, memoryMb, gpus, diskMb },
  }));
}

/**
 * The scheduler's input without the pending tasks: enough to work out what
 * the running tasks hold and what room they leave, and cheaper to read when
 * many tasks wait in the machines' queues. A machine that still has an
 * attempt to kill takes no tasks until a poll has delivered the kill: what
 * the attempt uses, e.g. a GPU, is no longer booked, but still in use. A
 * scheduling pass follows every poll. On a partition Slurm knows what is
 * still in use, and one user's kill must not keep the others waiting.
 */
export function usageInput(store: Store): SchedulerInput {
  const params = store.getParams();
  const killing = new Set(store.machinesWithKills());
  return {
    machines: store.listMachines().map((m) => {
      const state = machineState(m, params);
      return killing.has(m.name) && !m.slurm ? { ...state, schedulable: false } : state;
    }),
    running: base(store, store.tasksToSchedule("running")),
    pending: [],
    params,
  };
}

/** Reads the scheduler's input from the database. */
export const schedulerInput = (store: Store): SchedulerInput => ({ ...usageInput(store), pending: base(store, store.tasksToSchedule("pending")) });

/**
 * For how long a task is to run on a partition at most, in minutes, as Slurm is
 * asked; null: no limit. The less that is, the sooner Slurm finds a gap for it.
 * But Slurm ends the task then, which starts over. The policy agent may have
 * decided it. If not, it is three times as long as can be expected, an hour at
 * least; and the longest that a job may run there if nothing tells how long it
 * takes, or if its time was up before. It is never more than that longest time,
 * which may have become less since the agent decided.
 */
function minutesFor(store: Store, task: Task, { size }: Partition): number | null {
  const longest = size?.maxMinutes ?? null;
  if (task.askMinutes !== null) return Math.min(task.askMinutes, longest ?? Infinity);
  const expectedMs = store.expectedDuration(task.id);
  if (expectedMs === null || store.ranIntoTimeLimit(task.id)) return longest;
  return Math.min(Math.max(Math.ceil((3 * expectedMs) / 60_000), 60), longest ?? Infinity);
}

/**
 * How long a task that asks for so many minutes will wait in Slurm if it is
 * handed over now: what Slurm said last of a small new task that asks for an
 * hour or for the longest time, whichever is nearer.
 */
function expectedWaitMs(askedMinutes: number | null, { size }: Partition): number | null {
  const { maxMinutes = null, hourStartsAt = null, longestStartsAt = null } = size ?? {};
  const nearHour = askedMinutes !== null && askedMinutes - 60 < (maxMinutes ?? Infinity) - askedMinutes;
  const startsAt = nearHour ? hourStartsAt : longestStartsAt;
  return startsAt === null ? null : Math.max(0, startsAt - Date.now());
}

/**
 * Carries out the scheduler's decisions: asks it which pending tasks start,
 * records that, brings their input files to their workers and starts them
 * there. A start that fails sends the task back to the global queue, as does
 * a machine that has become too small for a task in its queue, or on which the
 * task's owner no longer has an account that works, and the policy agent is
 * told.
 */
export class Dispatcher {
  /**
   * Task attempts whose start is under way, by run directory. A task can be
   * lost and placed again while an earlier start is still under way; each
   * attempt has its own entry.
   */
  private starting = new Map<string, { machine: string; done: Promise<void> }>();
  /** Those of them whose input files are still on their way, so that the start command has not been sent. */
  private delivering = new Set<string>();
  private paused = false;

  private store: Store;
  private executor: Executor;
  private inputs: InputDelivery;
  /** How the machine is reached for a user (see `targetFor`). */
  private target: (machine: Machine, user: string) => Target;
  private publicUrl: string;
  /** Called in one transaction with the change it reports. */
  private emit: (event: PolicyEvent) => void;
  /** Asks for a scheduling pass soon, one for all who ask until then: a pass reads all pending tasks. */
  private requestPass: () => void;

  constructor(store: Store, executor: Executor, inputs: InputDelivery, target: (machine: Machine, user: string) => Target, publicUrl: string, emit: (event: PolicyEvent) => void, requestPass: () => void) {
    this.store = store;
    this.executor = executor;
    this.inputs = inputs;
    this.target = target;
    this.publicUrl = publicUrl;
    this.emit = emit;
    this.requestPass = requestPass;
  }

  /**
   * To be called as the head starts, before anything is started or polled: if
   * the last head died while input files were on their way to a partition,
   * their tasks go back to their places in its queue. Slurm has nothing of
   * them, but to hear that from the login node could take for ever. What was
   * handed over stays: Slurm may have it.
   */
  putBackUnsent(): void {
    this.store.transaction(() => {
      for (const t of this.store.runningTasks()) if (t.placedAt === null) this.store.putBack(t);
    });
  }

  /**
   * Runs one scheduling pass. Call it whenever something changed that could
   * let a pending task start. Starts are recorded before this returns; the
   * tasks start on their workers in the background.
   */
  schedule(): void {
    if (this.paused) return;
    this.store.transaction(() => {
      for (const change of this.store.returnWithoutAccess()) this.emit({ type: "tasks_shut_out", ...change });
    });
    const machines = new Map(this.store.listMachines().map((m) => [m.name, m]));
    const input = schedulerInput(this.store);
    this.returnTooLarge(input, machines);
    const awaitingKill = this.store.awaitingKill();
    for (const p of schedule({ ...input, pending: input.pending.filter((t) => !awaitingKill.has(t.id)) })) {
      const machine = machines.get(p.machine)!;
      const started = this.store.transaction(() => {
        if (!this.store.startTask(p.taskId, machine.slurm !== null)) return false;
        // The agent is told once, as the queue runs empty: it may leave it so.
        if (this.store.queueIsEmpty(p.machine) && this.store.hasQueuedTasks()) this.emit({ type: "queue_empty", machine: p.machine });
        return true;
      });
      if (!started) continue;
      const task = this.store.getTask(p.taskId)!;
      const dir = runDir(this.store.getJob(task.jobId)!, task);
      const done = this.start(task, machine).finally(() => this.starting.delete(dir));
      this.starting.set(dir, { machine: p.machine, done });
    }
  }

  /** Takes tasks back that their machine can never hold any more; the scheduler does not start them either. */
  private returnTooLarge({ machines, pending }: SchedulerInput, registered: Map<string, Machine>): void {
    // What a machine is that is yet to be probed again, for new SSH settings, is not known.
    const known = new Map(machines.filter((m) => registered.get(m.name)!.status !== "unprobed").map((m) => [m.name, m]));
    const ids = pending.filter((t) => known.has(t.machine) && isTooLarge(t, known.get(t.machine)!)).map((t) => t.id);
    if (ids.length === 0) return;
    this.store.transaction(() => {
      for (const change of this.store.returnTooLarge(ids)) this.emit({ type: "tasks_too_large", ...change });
    });
  }

  /**
   * Stops starting tasks, for good: the head is shutting down. Start commands
   * already sent are seen through; starts not sent yet are given up, also
   * while input files are on their way, and their tasks go back to their
   * machines' queues for the next run of the head.
   */
  pause(): void {
    this.paused = true;
    this.inputs.stop();
  }

  /**
   * True while the start of this task attempt (given by its run directory)
   * has not been answered by its worker: its files may not exist yet, so it
   * can be neither polled nor killed.
   */
  isStarting(dir: string): boolean {
    return this.starting.has(dir);
  }

  /**
   * True while the start of this task attempt still waits for its input
   * files: nothing of it runs on the worker, and nothing will if the task is
   * cancelled or lost by the time they are there.
   */
  isDelivering(dir: string): boolean {
    return this.delivering.has(dir);
  }

  /** How many starts are under way to this machine, of one user's tasks or of all. */
  startingOn(machine: string, user?: string): number {
    return [...this.starting].filter(([dir, s]) => s.machine === machine && (user === undefined || ownerOf(dir) === userKey(user))).length;
  }

  /** Resolves when no start is in flight. */
  async settled(): Promise<void> {
    while (this.starting.size > 0) await Promise.all([...this.starting.values()].map((s) => s.done));
  }

  /**
   * The machine's copies of a task's input files, sent there first if need
   * be: see `InputDelivery.deliver`. In their paths, `{os}` and `{arch}` stand
   * for the machine's.
   */
  private async deliver(dir: string, job: Job, task: Task, target: Target, os: string, arch: string): Promise<TaskInput[]> {
    const paths = Object.entries(task.inputs).map(([name, path]) => [name, path.replaceAll("{os}", () => os).replaceAll("{arch}", () => arch)]);
    this.delivering.add(dir);
    try {
      return await this.inputs.deliver(target, job, Object.fromEntries(paths));
    } finally {
      this.delivering.delete(dir);
    }
  }

  private async start(task: Task, machine: Machine): Promise<void> {
    const job = this.store.getJob(task.jobId)!;
    const dir = runDir(job, task);
    const os = machine.os ?? "";
    const arch = machine.arch ?? "";
    const askedMinutes = machine.slurm && minutesFor(this.store, task, machine.slurm);
    const current = () => {
      const now = this.store.getTask(task.id);
      return now?.state === "running" && now.attempt === task.attempt;
    };
    /** The machine as it was booked still takes the task: not drained, put in error by a failed start, removed or replaced meanwhile, nor its owner's account there. */
    const takes = () => {
      const now = this.store.getMachine(machine.name);
      return now?.id === machine.id && now.status === "ready" && !now.draining && (!now.slurm || this.store.hasSlurmAccess(now, job.user));
    };
    /**
     * What the scheduler went by can be different as well once input files are there: too little memory may be
     * free for the task now, or an attempt may have to be killed first. The scheduler would not start it then.
     * On a partition, room is for Slurm to find.
     */
    const hasRoom = () => {
      const now = this.store.getMachine(machine.name)!;
      return now.slurm !== null || now.freeMemoryMb! - reservedMemoryMb(now, this.store.getParams()) >= task.bookedMemoryMb! && this.store.pendingKills(now.name).length === 0;
    };
    /**
     * Nothing ran. If the task is still on this attempt, it waits at its place in the machine's queue again.
     * If that is because the machine takes no tasks now, the agent is told: it saw the task running, and
     * may have taken back what it saw pending there.
     */
    const putBack = () => {
      this.store.transaction(() => {
        if (this.store.putBack(task) && !takes()) this.emit({ type: "tasks_returned", jobId: task.jobId, machine: machine.name, tasks: 1 });
      });
      // If it is its owner's account that no longer works, a pass takes it from that queue as well.
      if (machine.slurm) this.requestPass();
    };
    /** Whether the start command may have been sent, so that something of the attempt may be on the machine. */
    let sending = false;
    try {
      const target = this.target(machine, job.user);
      const inputs = Object.keys(task.inputs).length > 0 ? await this.deliver(dir, job, task, target, os, arch) : [];
      sending = true;
      // A start can wait for a connection to its worker. If the task was
      // cancelled by the time its turn comes, the machine no longer takes
      // tasks or has no room for this one, or the head is shutting down (the
      // task could not fetch anything from it), nothing is sent.
      const sent = await this.executor.startTask(
        target,
        {
          runDir: dir,
          command: task.command,
          env: {
            ...task.env,
            SLAIM_URL: this.publicUrl,
            SLAIM_JOB_ID: String(job.id),
            SLAIM_TASK_ID: String(task.id),
            SLAIM_TASK_INDEX: String(task.idx),
            SLAIM_JOB_TOKEN: job.token,
            SLAIM_OS: os,
            SLAIM_ARCH: arch,
          },
          inputs,
          cores: task.cores,
          memoryMb: task.bookedMemoryMb!,
          ...(machine.slurm && { minutes: askedMinutes }),
        },
        () => {
          const goes = !this.paused && current() && takes() && hasRoom();
          const slurm = this.store.getMachine(machine.name)?.slurm;
          if (goes && slurm) this.store.recordHandOver(task.id, { askedMinutes, expectedWaitMs: expectedWaitMs(askedMinutes, slurm) });
          return goes;
        },
      );
      if (!sent) return putBack();
    } catch (e) {
      if (e instanceof InputMissing) {
        const failed = this.store.transaction(() => {
          if (!this.store.failUnstarted(task, e.message)) return false;
          this.emit({ type: "tasks_finished", jobId: task.jobId, machine: machine.name, succeeded: 0, failed: 1, cancelled: 0 });
          return true;
        });
        // Nothing is wrong with the machine: the next in its queue may have the room.
        if (failed) this.requestPass();
        return;
      }
      if (!sending && this.paused) return putBack(); // broken off by `pause`
      const message = `starting task ${task.id} failed: ${(e as Error).message}`;
      console.error(`${machine.name}: ${message}`);
      // The start may have half happened, so whatever is left of it is
      // killed; Slurm has nothing of it (`Executor.startTask`). If the task is
      // still on this attempt it is queued again, for the policy agent to
      // place anew; if it was cancelled or lost meanwhile, it is left alone.
      this.store.transaction(() => {
        const kill = sending && !machine.slurm;
        const lost = this.store.loseTask(task, "start_failed", { kill });
        if (lost) this.emit({ type: "tasks_lost", jobId: task.jobId, machine: machine.name, tasks: 1 });
        if (!this.store.isRegistered(machine)) return; // removed meanwhile: nothing to clean up or blame
        if (!lost && kill) this.store.addKill(machine.name, dir);
        // Others' accounts may work on a partition: only this user's tasks are kept from it, until a check of the account succeeds.
        // If they are already, what is known stays: it may be something that no check can find (`DIRECTORY_NOT_SEEN`).
        if (machine.slurm) {
          if (this.store.hasSlurmAccess(machine, job.user)) this.store.setSlurmAccess(machine, job.user, message);
          return;
        }
        // The machine takes no more tasks until a probe of it succeeds, so a
        // machine that cannot start tasks is not tried over and over. The
        // agent is told, as by the monitor (a draining machine stays
        // draining to it), so that it is told again when the machine is ready.
        if (this.store.getMachine(machine.name)?.status === "ready") {
          this.store.updateMachine(machine.name, { status: "error", error: message });
          for (const change of this.store.machineChanges()) this.emit({ type: "machine_changed", ...change });
        }
      });
      if (machine.slurm) this.requestPass(); // which returns what waits there of this user's
      return;
    }
    if (current()) {
      // Of a partition a poll tells when Slurm has started it.
      if (!machine.slurm) this.store.confirmTaskStart(task.id);
    } else if (this.store.isRegistered(machine)) this.store.addKill(machine.name, dir); // cancelled or lost while it was starting
  }
}
