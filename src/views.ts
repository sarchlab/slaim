/**
 * What the website shows of the cluster as a whole: the machines with what
 * their running tasks hold and what waits in their queues, and the cluster
 * summary. Built from the Store's
 * queries and the scheduler's rule for what a running task holds; route
 * handlers only pass these on.
 */
import { accessWorks, capacity, type AgentLogEntry, type FailingJob, type Machine, type MachineQueue, type MachineUse, type Store, type UserUsage, type WaitingJob } from "./db.ts";
import { usageInput } from "./dispatcher.ts";
import { holds } from "./scheduler.ts";

/**
 * A machine with what slaim may use of it (`capacity`), what its running
 * tasks hold: as declared, and `scheduledMemoryMb` as the scheduler counts it,
 * what is booked for them or what they use if that is more; and its queue,
 * null if empty.
 */
export type MachineView = Machine & {
  capacity: { cores: number; memoryMb: number; gpus: number };
  runningTasks: number;
  usedCores: number;
  usedMemoryMb: number;
  scheduledMemoryMb: number;
  usedGpus: number;
  queue: Omit<MachineQueue, "jobs"> | null;
  /** Null for a machine that is no partition of a Slurm cluster. */
  inSlurm: InSlurm | null;
};

/** What there is to show of a partition besides. */
export interface InSlurm {
  /** Of its running tasks and the cores they hold, those that wait in Slurm. */
  waitingTasks: number;
  waitingCores: number;
  /** How many users have connected an account there, and with how many of these tasks can start. */
  accounts: { connected: number; working: number };
}

/** What `GET /api/slurm` returns: a user's own accounts on the clusters of which partitions are registered. */
export interface SlurmView {
  /** What the user adds to ~/.ssh/authorized_keys in these accounts; null until they connect the first. */
  publicKey: string | null;
  /** By cluster name, formerly the address of the login node. */
  clusters: {
    address: string;
    registration?: string;
    login?: string;
    transfer?: string | null;
    /** Null if no account is connected. */
    username: string | null;
    /** The Slurm account that their jobs are charged to; null: as the cluster has it. */
    account: string | null;
    /** `machine`: its name in slaim. `works`: the user's tasks can start there; if not, `error` says why, or there was no check yet. */
    partitions: { machine: string; partition: string; works: boolean; error: string | null; checkedAt: number | null }[];
  }[];
}

export function machineViews(store: Store): MachineView[] {
  const zero = () => ({ runningTasks: 0, usedCores: 0, usedMemoryMb: 0, scheduledMemoryMb: 0, usedGpus: 0, waitingTasks: 0, waitingCores: 0 });
  const use = new Map<string, ReturnType<typeof zero>>();
  for (const t of usageInput(store).running) {
    const u = use.get(t.machine) ?? zero();
    u.runningTasks += 1;
    u.usedCores += t.declared.cores;
    u.usedMemoryMb += t.declared.memoryMb;
    u.scheduledMemoryMb += holds(t).memoryMb;
    u.usedGpus += t.declared.gpus;
    if (t.startedAt === null) {
      u.waitingTasks += 1;
      u.waitingCores += t.declared.cores;
    }
    use.set(t.machine, u);
  }
  const queues = store.queues();
  return store.listMachines().map((m) => {
    const q = queues.get(m.name);
    const { waitingTasks, waitingCores, ...used } = use.get(m.name) ?? zero();
    return {
      ...m, capacity: capacity(m), ...used,
      queue: q ? { tasks: q.tasks, cores: q.cores, since: q.since } : null,
      inSlurm: m.slurm && { waitingTasks, waitingCores, accounts: accountsOn(store, m) },
    };
  });
}

function accountsOn(store: Store, partition: Machine): InSlurm["accounts"] {
  const all = store.slurmAccess(partition);
  return { connected: all.length, working: all.filter(accessWorks).length };
}

/**
 * The machines' use now, as the history keeps it. An unreachable machine has
 * not answered a poll for a while, and an unprobed one is not polled: what
 * they measured last says nothing of now (the website shows none either).
 */
export const machineUse = (store: Store): (MachineUse & { id: number })[] =>
  machineViews(store).map((m) => {
    const measured = m.status !== "unreachable" && m.status !== "unprobed";
    const freeCores = m.slurm?.size?.freeCores ?? null;
    return {
      id: m.id,
      usedCores: m.usedCores,
      scheduledMemoryMb: m.scheduledMemoryMb,
      load1: measured ? m.load1 : null,
      memoryInUseMb: measured && m.memoryMb !== null && m.freeMemoryMb !== null ? m.memoryMb - m.freeMemoryMb : null,
      partition: m.inSlurm && {
        waitingCores: m.inSlurm.waitingCores,
        takenCores: measured && m.cores !== null && freeCores !== null ? m.cores - freeCores : null,
      },
    };
  });

/** `unprobed` here: its probe has failed, so it takes no tasks until someone acts. */
export type DownStatus = "unreachable" | "error" | "unprobed";

/** Machines that are out of service; not those whose first probe is still running. */
const isDown = (m: MachineView): m is MachineView & { status: DownStatus } =>
  m.status === "unreachable" || m.status === "error" || (m.status === "unprobed" && m.error !== null);

/** Something on the Cluster page's list of what needs attention. */
export type Attention =
  | { kind: "machines"; machines: { name: string; status: DownStatus; error: string | null; lastSeen: number | null }[] }
  | ({ kind: "failures" } & FailingJob)
  | ({ kind: "waiting" } & WaitingJob)
  | ({ kind: "agent" } & AgentLogEntry);

/** What `GET /api/cluster/summary` returns. */
export interface ClusterSummary {
  /** Of ready machines (draining ones too: their tasks still run), against what running tasks hold. */
  cores: { capacity: number; used: number };
  memoryMb: { capacity: number; scheduled: number };
  gpus: { capacity: number; used: number };
  machines: { total: number; ready: number; draining: number; down: number };
  /** `waitingInSlurm`: of the running ones, those that Slurm has not started yet. `pending`: in machines' queues; `queued`: in the global queue, of jobs their owners do not hold. */
  tasks: { running: number; waitingInSlurm: number; pending: number; queued: number };
  users: UserUsage[];
  attention: Attention[];
}

const DAY = 86_400_000;

export function clusterSummary(store: Store, now = Date.now()): ClusterSummary {
  const machines = machineViews(store);
  const ready = machines.filter((m) => m.status === "ready");
  const sum = <T>(list: T[], of: (x: T) => number) => list.reduce((n, x) => n + of(x), 0);
  const users = store.usageByUser();
  const pending = store.countTasks({ state: "pending" });
  const down = machines.filter(isDown);

  const attention: Attention[] = [];
  if (down.length) {
    attention.push({ kind: "machines", machines: down.map((m) => ({ name: m.name, status: m.status, error: m.error, lastSeen: m.measuredAt })) });
  }
  // A few of each kind: the list is for what to look at first, the pages behind it have the rest.
  for (const job of store.failingJobs(now - DAY, 3)) attention.push({ kind: "failures", ...job });
  for (const job of store.waitingJobs(3)) attention.push({ kind: "waiting", ...job });
  for (const entry of store.agentActions(now - DAY, 3)) attention.push({ kind: "agent", ...entry });

  return {
    cores: { capacity: sum(ready, (m) => m.capacity.cores), used: sum(machines, (m) => m.usedCores) },
    memoryMb: { capacity: sum(ready, (m) => m.capacity.memoryMb), scheduled: sum(machines, (m) => m.scheduledMemoryMb) },
    gpus: { capacity: sum(ready, (m) => m.capacity.gpus), used: sum(machines, (m) => m.usedGpus) },
    machines: { total: machines.length, ready: ready.filter((m) => !m.draining).length, draining: ready.filter((m) => m.draining).length, down: down.length },
    tasks: { running: sum(users, (u) => u.running), waitingInSlurm: store.waitingInSlurm(), pending, queued: sum(users, (u) => u.waiting) - pending },
    users,
    attention,
  };
}
