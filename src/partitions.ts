import { isDeepStrictEqual } from "node:util";
import { accountKey, ownerOf, userKey, type Machine, type SlurmAccess, type SlurmAccount, type Store } from "./db.ts";
import { LoginUnavailable, PartitionError, isRefused, type Executor, type ProbeResult, type Target } from "./executor/types.ts";
import type { MonitorOptions } from "./monitor.ts";
import type { PolicyEvent } from "./policy/events.ts";
import { DIRECTORY_NOT_SEEN, dirOf, type TaskPolls } from "./taskpolls.ts";

/**
 * Whether what is wrong with an account is that it did not take the user's
 * key. That does not mend itself, and clusters shut out for a while who fails
 * to log in too often, here with everybody else's accounts: only a check of
 * the account tries again.
 */
const keyIsRefused = ({ host }: Machine, { username: user }: SlurmAccount, error: string | null) => error !== null && isRefused({ user, host }, error);

/**
 * Watches the partitions of Slurm clusters among the machines. slaim has no
 * account of its own there: whatever it does, it does as one of its users,
 * with the account that they have connected. So each user's tasks are asked
 * about apart; whether their account works on a partition is found out, and
 * held against them alone (`slurm_access`); and what the partition is, slaim
 * asks through whichever account gets an answer. All this goes on side by side:
 * an account that is slow to answer, or does not, holds up nobody else's tasks.
 *
 * A partition is `unprobed` until one does. Later, if none does for a while,
 * it is `unreachable`: it starts nothing new, but what was handed to Slurm runs
 * on without its login node, so no task is lost by that.
 */
export class Partitions {
  /** When a user's tasks on a partition were last asked about, how often in a row without an answer, and which tasks and kills are left from then; by `keyOf`. */
  private polled = new Map<string, { at: number; failures: number; unreached: string[]; undelivered: string[] }>();
  /** The first two of what the partition is, by machine id. */
  private probed = new Map<number, { at: number; failures: number }>();
  /** What is being done, by what it is: nothing is begun again before it is over. */
  private doing = new Map<string, Promise<void>>();

  private store: Store;
  private executor: Executor;
  private taskPolls: TaskPolls;
  /** How a machine is reached for a user (see `targetFor`). */
  private target: (machine: Machine, user: string) => Target;
  private emit: (event: PolicyEvent) => void;
  private options: () => MonitorOptions;

  constructor(
    store: Store,
    executor: Executor,
    taskPolls: TaskPolls,
    target: (machine: Machine, user: string) => Target,
    emit: (event: PolicyEvent) => void,
    options: () => MonitorOptions,
  ) {
    this.store = store;
    this.executor = executor;
    this.taskPolls = taskPolls;
    this.target = target;
    this.emit = emit;
    this.options = options;
  }

  /** What `poll` has begun and is not over yet. */
  underWay = (): Promise<void>[] => [...this.doing.values()];

  /**
   * Begins what is due on a partition: each part has its own interval, and
   * `over` is called after each. Resolves when all that is under way by then
   * is over; the next call need not wait for that.
   */
  async poll(machine: Machine, over: () => void): Promise<void> {
    /** Begins something, unless it is under way. */
    const begin = (what: string, work: () => Promise<unknown>) => {
      if (this.doing.has(what)) return;
      const done = work().catch((e) => console.error(`${what} failed:`, e)).then(() => {
        this.doing.delete(what);
        over();
      });
      this.doing.set(what, done);
    };
    const accounts = this.store.slurmAccess(machine);
    // Nobody can kill what ran under an account that was removed all the same.
    const owners = new Set(accounts.map((a) => userKey(a.user)));
    this.store.clearKills(machine.name, this.store.pendingKills(machine.name).filter((dir) => !owners.has(ownerOf(dir))));
    if (accounts.length === 0) {
      if (machine.status !== "unprobed" || machine.error !== null) this.store.updateMachine(machine.name, { status: "unprobed", error: null });
      return;
    }
    const here = `${machine.name} (machine ${machine.id})`; // another may have its name later
    for (const { user, address } of accounts) {
      const isDue = (m: Machine) => this.checkIsDue(m, user);
      // With the cluster's other partitions where it is due, so that a login that is refused is tried only once.
      if (isDue(machine)) begin(`checking ${user}'s account at ${address}`, () => this.check(user, this.store.partitionsAt(address).filter(isDue), isDue));
      begin(`asking about ${user}'s tasks on ${here}`, async () => {
        // Once more for what is to be killed since.
        if (await this.pollTasks(machine, user)) await this.pollTasks(machine, user);
      });
    }
    const last = this.probed.get(machine.id);
    const settled = machine.status === "ready" && last?.failures === 0;
    if (!last || Date.now() - last.at >= (settled ? this.options().reprobeMinutes * 60_000 : this.pollMs())) begin(`probing ${here}`, () => this.probe(machine));
    await Promise.all(this.underWay());
  }

  private pollMs = () => this.options().slurmPollSeconds * 1000;

  /**
   * Asks about a user's tasks on a partition, if there are any and it is time
   * to, or at once if there are new ones to kill. Whether there was an answer.
   */
  private async pollTasks(machine: Machine, user: string): Promise<boolean> {
    const business = this.taskPolls.business(machine, userKey(user));
    if (business.watched.length + business.kills.length === 0) return false;
    const access = this.access(machine, user);
    if (!access || keyIsRefused(machine, access, access.error)) return false;
    const key = keyOf(machine, user);
    const last = this.polled.get(key) ?? { at: 0, failures: 0, unreached: [], undelivered: [] };
    const now = Date.now();
    if (now - last.at < this.pollMs() && (last.failures > 0 || business.kills.every((dir) => last.undelivered.includes(dir)))) return false;
    this.polled.set(key, { ...last, at: now });
    // First those that the last poll did not get to, in its order: so each has its turn, however slow the cluster is.
    const place = new Map(last.unreached.map((dir, i) => [dir, i]));
    const rank = (dir: string) => place.get(dir) ?? place.size;
    business.watched.sort((a, b) => rank(dirOf(a)) - rank(dirOf(b)));
    const answer = await this.taskPolls.send(machine, this.target(machine, user), business, () => this.store.isRegistered(machine));
    if (!answer) return false;
    if (!("error" in answer)) {
      const { unreached = [], undelivered = [] } = answer.result;
      this.polled.set(key, { at: now, failures: 0, unreached, undelivered });
      return true;
    }
    // Read anew: a check may have succeeded meanwhile.
    const inARow = (this.polled.get(key)?.failures ?? 0) + 1;
    this.polled.set(key, { ...last, at: now, failures: inARow });
    // Their tasks go on there; only no more of them start.
    if (inARow >= this.options().unreachableAfterPolls && this.store.hasSlurmAccess(machine, user)) this.store.setSlurmAccess(machine, user, answer.error.message);
    return false;
  }

  private access = (machine: Machine, user: string): SlurmAccess | undefined => this.store.slurmAccess(machine).find((a) => a.user === user);

  /**
   * Whether it is time to check an account: one that was not checked on the
   * partition yet, and now and then one whose tasks may not start there. Not if
   * the compute nodes did not see the work directory: no check can tell whether
   * they do now, so the user has to say when it is worth another task.
   */
  private checkIsDue(machine: Machine, user: string): boolean {
    const a = this.access(machine, user);
    if (!a || a.error === DIRECTORY_NOT_SEEN(machine)) return false;
    return a.checkedAt === null || (a.error !== null && Date.now() - a.checkedAt >= this.options().reprobeMinutes * 60_000);
  }

  /**
   * Finds out whether a user's tasks may start on these partitions of one
   * cluster, and records it, unless by then something else is known that
   * counts more (`stillDue`).
   */
  private async check(user: string, partitions: Machine[], stillDue = (_: Machine) => true): Promise<void> {
    let refused: string | null = null;
    const before = new Map(partitions.map((m) => [m.id, this.access(m, user)]));
    // All partitions here use one account and storage route. Verify it once,
    // before asking Slurm, so even a rejected allocation can retrieve old files.
    const first = partitions[0];
    if (!first) return;
    const account = this.store.getSlurmAccount(user, accountKey(first));
    if (!account) return;
    const route = first.cluster ? this.store.beginTransferCheck(user, first.cluster) : null;
    if (route) {
      const failure = await this.executor.checkTransfer(this.target(first, user)).then(() => null, (e: Error) => e);
      if (!route.current()) return;
      refused = failure?.message ?? null;
      if (!(failure instanceof LoginUnavailable)) route.record(refused);
    }
    for (const m of partitions) {
      const target = this.target(m, user);
      const error: string | null = refused ?? (await this.executor.checkAccess(target).then(() => null, (e) => (e as Error).message));
      // If the user has changed the account meanwhile, that has a check of its own.
      if (route && !route.current()) return;
      if (!isDeepStrictEqual(this.store.getSlurmAccount(user, account.address), account)) return;
      if (!isDeepStrictEqual(this.target(m, user).transfer, target.transfer)) return;
      if (keyIsRefused(m, account, error)) refused = error;
      if (!this.store.isRegistered(m) || !stillDue(m)) continue;
      // What a task has found out since, no check can see.
      const now = this.access(m, user);
      if (now?.error === DIRECTORY_NOT_SEEN(m) && !isDeepStrictEqual(now, before.get(m.id))) continue;
      this.store.transaction(() => {
        const worked = this.store.hasSlurmAccess(m, user);
        this.store.setSlurmAccess(m, user, error);
        if (error === null && !worked) this.announce(m, user);
      });
      if (error === null) this.polled.delete(keyOf(m, user)); // what failed before says nothing any more
    }
  }

  /** Tells the policy agent that a user's account works on a partition now, if tasks of theirs wait for a machine. One that is yet to become ready tells of itself. */
  private announce({ name }: Machine, user: string): void {
    const { status, draining } = this.store.getMachine(name)!;
    if (status === "ready" && !draining && this.store.hasQueuedTasks(user)) this.emit({ type: "account_works", user, machine: name });
  }

  /** A user has connected an account or asks how it is: checks it on all partitions of the cluster, and probes those that nobody could before. */
  async checkAccount(user: string, address: string): Promise<void> {
    await this.check(user, this.store.partitionsAt(address));
    await Promise.all(this.store.partitionsAt(address).filter((m) => m.status !== "ready").map((m) => this.probe(m)));
  }

  /** A partition was added: checks the accounts that users have there already. */
  async checkAll(machine: Machine): Promise<void> {
    await Promise.all(this.store.slurmAccess(machine).map((a) => this.check(a.user, [machine])));
  }

  /**
   * Finds out what a partition is, through the users' accounts, one after the
   * other until one gets an answer. If it does, the partition is ready.
   */
  async probe(machine: Machine): Promise<void> {
    const failures = this.probed.get(machine.id)?.failures ?? 0;
    const count = (failures: number) => this.probed.set(machine.id, { at: Date.now(), failures });
    count(failures);
    const measuredAt = Date.now();
    const found = await this.look(machine);
    // Read anew: an admin may have changed or removed it meanwhile.
    const now = this.store.getMachine(machine.name);
    if (now?.id !== machine.id) return;
    if (found instanceof PartitionError) {
      this.store.updateMachine(now.name, { status: now.status === "unprobed" ? undefined : "error", error: found.message });
    } else if (found) {
      count(0);
      const { missingTools: _, partition, ...rest } = found;
      this.store.updateMachine(now.name, { status: "ready", error: null, measuredAt, ...rest, slurm: { ...now.slurm!, size: partition! } });
    } else {
      count(failures + 1);
      // Before the first answer this is nothing to report: it waits for somebody whose account works.
      if (now.status !== "unprobed" && failures + 1 >= this.options().unreachableAfterPolls) {
        this.store.updateMachine(now.name, { status: "unreachable", error: "none of the accounts that users have connected gets an answer from Slurm there" });
      }
    }
  }

  /**
   * Null if no account gets an answer from Slurm. That the partition cannot be
   * used counts only if no account finds otherwise: a user's own environment may
   * hide Slurm's commands from slaim, and Slurm a partition from an account.
   */
  private async look(machine: Machine): Promise<ProbeResult | PartitionError | null> {
    let error: PartitionError | null = null;
    for (const a of this.store.slurmAccess(machine)) {
      if (keyIsRefused(machine, a, a.error)) continue;
      try {
        return await this.executor.probe(this.target(machine, a.user));
      } catch (e) {
        if (e instanceof PartitionError) error ??= e;
      }
    }
    return error;
  }
}

const keyOf = (machine: Machine, user: string) => `${machine.id} ${user}`;
