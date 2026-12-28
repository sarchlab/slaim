import { targetOf } from "./accounts.ts";
import { reservedMemoryMb, type Machine, type Store, type Task } from "./db.ts";
import type { Dispatcher } from "./dispatcher.ts";
import type { Executor, Target } from "./executor/types.ts";
import type { Partitions } from "./partitions.ts";
import type { PolicyEvent } from "./policy/events.ts";
import { headTimeZone } from "./recurrence.ts";
import { taskToStop, type MemoryUser } from "./scheduler.ts";
import { dirOf, type TaskPolls } from "./taskpolls.ts";

export interface MonitorOptions {
  pollIntervalSeconds: number;
  slurmPollSeconds: number;
  unreachableAfterPolls: number;
  longWaitMinutes: number;
  reprobeMinutes: number;
}

/** A scheduling pass follows the answer of a poll after this long, so that one pass serves the answers that come together. */
const PASS_DELAY_MS = 1000;
/**
 * A pass over long queues is slow and nothing else runs meanwhile, so
 * the monitor leaves this many times as long as a pass took before its next one.
 */
const PASS_REST = 9;

/**
 * The memory of a killed attempt is free this long after the poll that
 * delivered the kill: SIGKILL follows SIGTERM after five seconds
 * (`pollScript`), and the system needs a moment to take the memory back.
 */
const KILL_SETTLES_MS = 8_000;

/** One that is yet to be probed is not, unless it is a partition of a Slurm cluster, which may wait for a user's account to be probed with. */
const isPolled = (m: Machine) => m.status !== "unprobed" || m.slurm !== null;

/** A pass that no time has been set for yet. */
function newPass() {
  let resolve!: () => void;
  const done = new Promise<void>((r) => (resolve = r));
  return { at: Infinity, done, resolve };
}

/**
 * Watches the workers. Each tick asks for a poll of every machine (one SSH
 * round trip per machine), which records finished and lost tasks, memory
 * peaks and the machine's load (`TaskPolls`), and then lets the dispatcher start
 * what is pending. Machines do not wait for each other: one that hangs delays
 * only its own next poll.
 *
 * It keeps no task state of its own: what is running is read from the
 * database on every poll, so the first one after a head restart reconciles
 * the database with the pid and exit-code files on the workers.
 *
 * It also keeps the machines from running out of memory: when a poll finds
 * less free than is to be kept free, it stops one task there (`relieve`).
 *
 * Machine states: a probe makes an `unprobed` machine `ready`. Failed polls
 * make it `unreachable`. A failed task start makes it `error`. From both,
 * only a successful probe leads back to `ready`: the monitor probes a
 * machine when it answers polls again, and an `error` machine now and then.
 * The policy agent is told of each change, and of what became of tasks.
 *
 * All this is for machines on which slaim runs the tasks itself. What there is
 * to watch of the partitions of Slurm clusters is up to `Partitions`, which
 * each tick gives the chance to.
 */
export class Monitor {
  /** Failed polls in a row, and when a machine in the `error` state was last probed by a tick; both by machine id. */
  private failedPolls = new Map<number, number>();
  private reprobedAt = new Map<number, number>();
  /** Counts the changes of how a machine is reached (`forget`), by machine id. */
  private generations = new Map<number, number>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** The poll of a machine in progress, and the one that follows it if any was requested meanwhile; by machine id. */
  private polls = new Map<number, { current: Promise<void>; next: Promise<void> | null }>();
  /**
   * From when on a measurement shows a machine without the attempts killed
   * there last, by machine id. Of the others only this monitor's own time is
   * known: one before it, until the head restarted, may have killed there last.
   */
  private killsSettle = new Map<number, number>();
  private readonly earlierKillsSettle = Date.now() + KILL_SETTLES_MS;
  /** The scheduling pass that is due, if any: when, and what resolves once it has run or the monitor has stopped. */
  private due: (ReturnType<typeof newPass> & { timer?: NodeJS.Timeout }) | null = null;
  /** The earliest time for the next pass. */
  private restUntil = 0;

  private store: Store;
  private executor: Executor;
  private dispatcher: Dispatcher;
  private taskPolls: TaskPolls;
  private partitions: Partitions;
  /** Called in one transaction with the change it reports: if the event cannot be recorded, the change waits for the next poll or pass. */
  private emit: (event: PolicyEvent) => void;
  /** Asked whenever a value is needed, so that a changed setting applies at once. */
  private options: () => MonitorOptions;

  constructor(
    store: Store,
    executor: Executor,
    dispatcher: Dispatcher,
    taskPolls: TaskPolls,
    partitions: Partitions,
    emit: (event: PolicyEvent) => void,
    options: () => MonitorOptions,
  ) {
    this.store = store;
    this.executor = executor;
    this.dispatcher = dispatcher;
    this.taskPolls = taskPolls;
    this.partitions = partitions;
    this.emit = emit;
    this.options = options;
  }

  /** Ticks now and then periodically. */
  start(): void {
    this.stopped = false;
    this.loop();
  }

  private loop = (): void => {
    this.wait();
    void this.requestTick().catch((e) => console.error("monitor tick failed:", e));
  };

  private wait(): void {
    this.timer = setTimeout(this.loop, this.options().pollIntervalSeconds * 1000);
  }

  /** The poll interval changed: the wait under way starts over with the new one. */
  rearm(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.wait();
  }

  /** Stops ticking and waits for the work in flight. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    clearTimeout(this.due?.timer);
    this.due?.resolve();
    this.due = null;
    while (this.underWay().length > 0) await Promise.all(this.underWay());
  }

  /** The polls that are not over yet, and what else goes on at partitions; whether they succeed does not matter here. */
  private underWay = (): Promise<void>[] => [...[...this.polls.values()].map((p) => (p.next ?? p.current).catch(() => {})), ...this.partitions.underWay()];

  /**
   * Polls every machine and lets the scheduler run. The scheduler does not
   * wait for the slowest machine: it runs soon after the first answers, and
   * again for later ones. Resolves when every machine has been polled after
   * this request, or has failed to answer, and the scheduler has run.
   */
  async requestTick(): Promise<void> {
    if (this.stopped) return;
    const machines = this.store.listMachines().filter(isPolled);
    await Promise.all(machines.map((m) => this.requestPoll(m)));
    // No need to wait for more answers. Without any machine there is still what only depends on the time.
    if (this.due || machines.length === 0) await this.requestPass(0);
  }

  /**
   * The one way to poll a machine. Polls of a machine never overlap: a
   * request during one is served by one more poll right after it, however
   * many requests arrive.
   */
  private requestPoll(machine: Machine): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (machine.slurm) {
      // That does several things at once, and sees to it that none of them overlaps itself. A pass is due also if there is nothing to do.
      const passSoon = () => void this.requestPass(PASS_DELAY_MS);
      passSoon();
      return this.partitions.poll(machine, passSoon);
    }
    const running = this.polls.get(machine.id);
    if (!running) {
      const current = this.pollMachine(machine).finally(() => {
        this.polls.delete(machine.id);
        void this.requestPass(PASS_DELAY_MS);
      });
      this.polls.set(machine.id, { current, next: null });
      return current;
    }
    running.next ??= running.current
      .catch(() => {})
      .then(() => {
        // It may have been changed or removed in the meantime.
        const now = this.store.getMachine(machine.name);
        if (now?.id === machine.id && isPolled(now)) return this.requestPoll(now);
      });
    return running.next;
  }

  /**
   * Asks for a scheduling pass as soon as the last one allows, e.g. after the
   * policy agent changed a machine's queue. Requests until then share it, so a
   * run that changes many queues costs one pass, as do many tasks that fail at
   * once for lack of an input file. Resolves when it has run.
   */
  requestSchedule(): Promise<void> {
    return this.requestPass(0);
  }

  /** Resolves when no poll is under way and no scheduling pass is due: for tests and measurements. */
  async settled(): Promise<void> {
    while (this.due || this.underWay().length > 0) await Promise.all([this.due?.done, ...this.underWay()]);
  }

  /**
   * The one way to make the monitor run a scheduling pass: after `delayMs`,
   * or later if the last pass was too recent. Requests until then share it.
   * Resolves when it has run.
   */
  private requestPass(delayMs: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const now = performance.now();
    const at = Math.max(now + delayMs, this.restUntil);
    this.due ??= newPass();
    if (at < this.due.at) {
      clearTimeout(this.due.timer);
      this.due.at = at;
      this.due.timer = setTimeout(this.pass, Math.ceil(at - now));
    }
    return this.due.done;
  }

  /** Runs the scheduler, and what else is due with time. Only for `requestPass`. */
  private pass = (): void => {
    const { resolve } = this.due!;
    this.due = null;
    const began = performance.now();
    try {
      this.runDue();
    } catch (e) {
      console.error("scheduling pass failed:", e);
    }
    const ended = performance.now();
    this.restUntil = ended + PASS_REST * (ended - began);
    resolve();
  };

  private runDue(): void {
    this.store.transaction(() => {
      for (const s of this.store.expireSessions(Date.now())) this.emit({ type: "session_ended", sessionId: s.id, user: s.user });
    });
    this.store.transaction(() => {
      for (const w of this.store.fireWakeups(Date.now(), headTimeZone())) this.emit({ type: "wakeup_due", wakeupId: w.id, at: w.at, note: w.note });
    });
    this.announceMachines();
    this.dispatcher.schedule();
    // After scheduling, so that a job is only reported if it still could not start.
    this.store.transaction(() => {
      for (const jobId of this.store.takeLongWaitingJobs(this.options().longWaitMinutes * 60_000)) {
        this.emit({ type: "job_waiting_long", jobId });
      }
    });
  }

  /** Tells the policy agent of each machine whose status, as it sees it, has changed since it was last told. */
  announceMachines(): void {
    this.store.transaction(() => {
      for (const change of this.store.machineChanges()) this.emit({ type: "machine_changed", ...change });
    });
  }

  /**
   * To be called when a probe or poll of the machine is sent. The result
   * says whether the answer still applies when it arrives: the machine is
   * still registered, and how it is reached was not changed meanwhile. An
   * answer from another account or work directory says nothing about the
   * machine as it is now, also if the old values have been set again since.
   */
  private issue(machine: Machine): () => boolean {
    const generation = this.generations.get(machine.id);
    return () => this.store.isRegistered(machine) && this.generations.get(machine.id) === generation;
  }

  /**
   * How the machine is reached was changed: answers to what was sent before
   * are dropped, and what was counted against the machine no longer applies.
   */
  forget(machine: Pick<Machine, "id">): void {
    this.generations.set(machine.id, (this.generations.get(machine.id) ?? 0) + 1);
    this.failedPolls.delete(machine.id);
    this.reprobedAt.delete(machine.id);
    this.killsSettle.delete(machine.id);
  }

  /**
   * Looks at a machine, registered or not: its hardware and tools, and its
   * load and free memory at this moment. Returns what to record of a machine
   * that is ready, or why slaim cannot use it. For `hostKey` see
   * `Executor.probe`.
   */
  async look(target: Target, hostKey?: string): Promise<{ failure: string } | { failure: null; found: Parameters<Store["updateMachine"]>[1] }> {
    const measuredAt = Date.now();
    try {
      const { os, arch, cores, memoryMb, gpus, load1, freeMemoryMb, freeDiskMb, missingTools } = await this.executor.probe(target, hostKey);
      if (missingTools.length > 0) return { failure: `missing tools on the machine: ${missingTools.join(", ")}` };
      return { failure: null, found: { status: "ready", error: null, os, arch, cores, memoryMb, gpus, load1, freeMemoryMb, freeDiskMb, measuredAt } };
    } catch (e) {
      return { failure: (e as Error).message };
    }
  }

  /**
   * Probes a registered machine. If the probe succeeds the machine is ready;
   * if not, its state stays as it was and `error` says what went wrong.
   * Returns null if the machine was removed, or how it is reached was
   * changed, while the probe was under way; the result is then dropped, also
   * if a machine of the same name was registered since.
   */
  async probe(machine: Machine): Promise<Machine | null> {
    if (machine.slurm) {
      await this.partitions.probe(machine);
      return this.store.isRegistered(machine) ? this.store.getMachine(machine.name)! : null;
    }
    const applies = this.issue(machine);
    const seen = await this.look(targetOf(machine));
    if (!applies()) return null;
    if (seen.failure !== null) {
      this.store.updateMachine(machine.name, { error: seen.failure });
    } else {
      this.store.updateMachine(machine.name, seen.found);
      this.failedPolls.delete(machine.id);
    }
    return this.store.getMachine(machine.name)!;
  }

  private async pollMachine(machine: Machine): Promise<void> {
    const business = this.taskPolls.business(machine);
    const applies = this.issue(machine);
    const answer = await this.taskPolls.send(machine, targetOf(machine), business, applies);
    if (!answer) return;
    if ("error" in answer) {
      const failures = (this.failedPolls.get(machine.id) ?? 0) + 1;
      this.failedPolls.set(machine.id, failures);
      // Repeated while the machine stays away, so that no running task is
      // ever left on an unreachable machine, e.g. after a crash of the head.
      if (failures >= this.options().unreachableAfterPolls || machine.status === "unreachable") {
        this.store.transaction(() => {
          const lost = Map.groupBy(this.store.loseMachine(machine.name, answer.error.message), (t) => t.jobId);
          for (const [jobId, tasks] of lost) this.emit({ type: "tasks_lost", jobId, machine: machine.name, tasks: tasks.length });
        });
      }
      return;
    }
    const { result, running, issuedAt } = answer;
    this.failedPolls.delete(machine.id);
    if (business.kills.length > 0) this.killsSettle.set(machine.id, Date.now() + KILL_SETTLES_MS);
    if (issuedAt >= (this.killsSettle.get(machine.id) ?? this.earlierKillsSettle)) this.relieve(machine, result.freeMemoryMb!, running);
    await this.recover(machine);
  }

  /**
   * Stops one of the tasks that were seen running if the machine is short of
   * memory, before it slows down or its system picks a process to kill. The
   * task is queued again, and the machine is polled at once to kill it. Only
   * one, and none while another attempt is still to be killed there: what that
   * frees is measured first. None either while a task runs there that this poll
   * did not see, as its start was still on its way: it is among those started
   * last, and the next poll tells what it uses. That is soon: nothing starts
   * on a machine this short of memory, and a start that hangs is given up. One
   * whose input files are still on their way, which can take long, uses no
   * memory yet and does not count.
   */
  private relieve(machine: Machine, freeMemoryMb: number, running: (Task & MemoryUser)[]): void {
    const shortageMb = reservedMemoryMb(machine, this.store.getParams()) - freeMemoryMb;
    if (shortageMb <= 0 || this.store.pendingKills(machine.name).length > 0) return;
    const started = this.store.runningTasks(machine.name).filter((t) => !this.dispatcher.isDelivering(dirOf(t)));
    if (started.length > running.length) return;
    const task = taskToStop(running, shortageMb);
    if (!task) return;
    const stopped = this.store.transaction(() => {
      if (!this.store.loseTask(task, "low_memory", { kill: true, memoryMb: task.memoryMb })) return false;
      this.emit({ type: "tasks_stopped", jobId: task.jobId, machine: machine.name, tasks: 1 });
      return true;
    });
    if (stopped) void this.requestPoll(machine).catch((e) => console.error(`${machine.name}: the poll to stop a task failed:`, e));
  }

  /**
   * A machine that answered a poll while unreachable or in `error` is not
   * ready yet: it must pass a probe first. One that was unreachable is
   * probed at once, one in `error` every `reprobeMinutes`.
   */
  private async recover(machine: Machine): Promise<void> {
    if (machine.status === "unreachable") {
      this.store.updateMachine(machine.name, { status: "error", error: "reachable again, but it has not passed a probe yet" });
    } else if (machine.status !== "error" || Date.now() - (this.reprobedAt.get(machine.id) ?? 0) < this.options().reprobeMinutes * 60_000) {
      return;
    }
    this.reprobedAt.set(machine.id, Date.now());
    await this.probe(machine);
  }
}
