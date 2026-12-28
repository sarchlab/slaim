/**
 * The deterministic scheduler: a pure function from cluster state to
 * placements. Which tasks go to which machine, in which order, and how much
 * memory is booked for each, the policy agent decides by putting them in the
 * machines' queues; this starts the tasks in each queue that fit the machine
 * now. It owns no state and performs no I/O; `Dispatcher` feeds it and
 * carries out its decisions.
 */

export interface SchedulerParams {
  /**
   * The share of a machine's memory that is kept free: no task is started
   * into it, and a task is stopped once the free memory falls below it.
   */
  memoryReserve: number;
  /** A worker is full once measured load would exceed cores × this factor (plus the tolerance). */
  maxLoadFactor: number;
  /**
   * Measured load a worker may carry beyond that limit: background load that
   * is always there must not keep a task asking for all cores waiting forever.
   */
  loadToleranceCores: number;
}

export const DEFAULT_PARAMS: SchedulerParams = {
  memoryReserve: 0.1,
  maxLoadFactor: 1,
  loadToleranceCores: 0.5,
};

export interface Resources {
  cores: number;
  memoryMb: number;
  gpus: number;
  diskMb: number;
}

export interface Constraints {
  os: string | null;
  arch: string | null;
  labels: string[];
}

export interface MachineState {
  name: string;
  /** Ready, not draining and measured: it may start tasks from its queue. */
  schedulable: boolean;
  /** What slaim may use: probed size limited by the admin's caps, without the reserved memory; disk is free disk. */
  capacity: Resources;
  /** What a single task may need at most: no more than one of these, whatever its disk (see `admits`). */
  admits: Resources[];
  /** Physical core count, for judging measured load. */
  cores: number;
  /** Latest measurements, null if never measured, and on a partition of a Slurm cluster, where Slurm sees to it that each task finds what it was given. */
  load1: number | null;
  freeMemoryMb: number | null;
  /** Of the free memory, what is not to be used (`memoryReserve`). */
  reservedMemoryMb: number;
  /** When that measurement was asked for; a task started later is not in it. */
  measuredAt: number | null;
}

interface TaskBase {
  id: number;
  declared: Resources;
  /** Memory to set aside for it: the policy agent's decision, above or below what it declares. */
  bookedMemoryMb: number;
}

export interface RunningTask extends TaskBase {
  machine: string;
  /** When the worker confirmed that the task's process exists; null until then, e.g. while it waits in Slurm. */
  startedAt: number | null;
  /** Peak memory measured so far. */
  peakMemoryMb: number | null;
}

/** A task in a machine's queue. */
export interface PendingTask extends TaskBase {
  machine: string;
}

export interface SchedulerInput {
  machines: MachineState[];
  running: RunningTask[];
  /** Each machine's queue in its order. */
  pending: PendingTask[];
  params: SchedulerParams;
}

export interface Placement {
  taskId: number;
  machine: string;
}

/**
 * Reduces a command line to its executables and argument structure, so runs
 * of the same program with different values share a fingerprint:
 * `OMP=4 ./sim --size 100 in.txt` → `./sim --size _ _`. A line of several
 * commands (`curl … -o sim && chmod +x sim && ./sim --size 100`) keeps the
 * executable of each. This is no shell parser: it splits at `&&`, `||`, `;`
 * and `|` wherever they stand.
 */
export function fingerprint(command: string): string {
  return command
    .split(/(&&|\|\||;|\|)/)
    .map((part, i) => (i % 2 === 1 ? part : fingerprintSimple(part.trim()))) // operators are at the odd places
    .filter((part) => part !== "")
    .join(" ");
}

function fingerprintSimple(command: string): string {
  const tokens = command.split(/\s+/);
  while (tokens.length > 1 && /^\w+=/.test(tokens[0]!)) tokens.shift();
  return tokens
    .map((token, i) => {
      if (i === 0) return token;
      if (token.startsWith("-")) return token.replace(/=.*/, "=_");
      return "_";
    })
    .join(" ");
}

/** Whether a machine is what a job asks for. */
export function matches(m: { os: string | null; arch: string | null; labels: string[] }, c: Constraints): boolean {
  return (
    (c.os === null || c.os === m.os) &&
    (c.arch === null || c.arch === m.arch) &&
    c.labels.every((l) => m.labels.includes(l))
  );
}

function subtract(free: Resources, used: Resources): void {
  free.cores -= used.cores;
  free.memoryMb -= used.memoryMb;
  free.gpus -= used.gpus;
  free.diskMb -= used.diskMb;
}

/** What a task needs of its machine to start. */
export const needs = (t: TaskBase): Resources => ({ ...t.declared, memoryMb: t.bookedMemoryMb });

/** What a running task holds of its machine: what is booked for it, or the most memory it has used if that is more. */
export const holds = (t: RunningTask): Resources => ({ ...t.declared, memoryMb: Math.max(t.bookedMemoryMb, t.peakMemoryMb ?? 0) });

/** What is left of a machine for more tasks. */
export interface Room {
  /** Of what slaim may use, by what running tasks hold. */
  unbooked: Resources;
  /** Of the whole machine, by its last measurement: cores by its load, and free memory but for the reserve. */
  measured: { cores: number; memoryMb: number };
}

/** Takes what a task holds from the room; from the measured one only if the measurement was made without it. */
function occupy(room: Room, held: Resources, isMeasured: boolean): void {
  subtract(room.unbooked, held);
  if (isMeasured) return;
  room.measured.cores -= held.cores;
  room.measured.memoryMb -= held.memoryMb;
}

/** The room on each machine now, by its name. */
export function rooms({ machines, running, params }: Pick<SchedulerInput, "machines" | "running" | "params">): Map<string, Room> {
  const measuredAt = new Map(machines.map((m) => [m.name, m.measuredAt]));
  const all = new Map(
    machines.map((m) => [
      m.name,
      {
        unbooked: { ...m.capacity },
        measured: {
          cores: m.load1 === null ? Infinity : m.cores * params.maxLoadFactor + params.loadToleranceCores - m.load1,
          memoryMb: m.freeMemoryMb === null ? Infinity : m.freeMemoryMb - m.reservedMemoryMb,
        },
      },
    ]),
  );
  for (const t of running) {
    const room = all.get(t.machine);
    if (!room) continue;
    // A task whose process is not known to have existed when the measurement was asked for is not in it yet.
    const at = measuredAt.get(t.machine) ?? null;
    occupy(room, holds(t), at !== null && t.startedAt !== null && t.startedAt < at);
  }
  return all;
}

/**
 * What keeps a task from starting: running tasks hold the cores, the memory
 * or the GPUs (`cores_booked`, …), the machine's load is too high, too little
 * of its memory is free, whoever uses it, or too little of its disk.
 */
export type Obstacle = "cores_booked" | "memory_booked" | "gpus_booked" | "load" | "free_memory" | "free_disk";

/** What keeps a task that needs this much from starting in this room; nothing if it can start. */
export function obstacles(need: Resources, { unbooked, measured }: Room): Obstacle[] {
  const found: Obstacle[] = [];
  if (need.cores > unbooked.cores) found.push("cores_booked");
  if (need.memoryMb > unbooked.memoryMb) found.push("memory_booked");
  // Less than none is left where an admin has lowered the limit below what is in use: a task without GPUs does not mind.
  if (need.gpus > Math.max(0, unbooked.gpus)) found.push("gpus_booked");
  if (need.cores > measured.cores) found.push("load");
  if (need.memoryMb > measured.memoryMb) found.push("free_memory");
  if (need.diskMb > unbooked.diskMb) found.push("free_disk");
  return found;
}

/**
 * Whether a machine is too small for a pending task, however empty it is, e.g.
 * as an admin has raised the reserve since the task was put there. Free disk
 * comes and goes: it only makes a task wait.
 */
export const isTooLarge = (t: PendingTask, { admits }: Pick<MachineState, "admits">): boolean =>
  !admits.some((most) => t.declared.cores <= most.cores && t.bookedMemoryMb <= most.memoryMb && t.declared.gpus <= most.gpus);

/**
 * Starts the tasks in each machine's queue that fit there now, in queue
 * order: a task that does not fit waits, and later ones that fit start
 * before it (backfill). For every machine:
 *
 *   available = capacity − Σ(what running tasks hold)
 *
 * and no more than its measured load and free memory leave room for.
 */
export function schedule(input: SchedulerInput): Placement[] {
  const left = rooms(input);
  const queues = Map.groupBy(input.pending, (t) => t.machine);
  const placements: Placement[] = [];
  for (const machine of input.machines) {
    if (!machine.schedulable) continue;
    const room = left.get(machine.name)!;
    for (const t of queues.get(machine.name) ?? []) {
      // Nothing more fits once the machine is full.
      if (room.unbooked.cores <= 0 || room.measured.cores <= 0) break;
      const need = needs(t);
      if (obstacles(need, room).length > 0) continue;
      occupy(room, need, false);
      placements.push({ taskId: t.id, machine: machine.name });
    }
  }
  return placements;
}

/** What a stop for memory looks at of a running task: what it uses now. */
export interface MemoryUser {
  id: number;
  startedAt: number;
  memoryMb: number;
}

/**
 * Which task to stop on a machine that is short of this much memory: going
 * from the one started last, the first that uses enough to make up for it, as
 * the least is lost with it. If none does, the one that uses most: the machine
 * is measured again before another is stopped. Undefined if none uses any.
 */
export function taskToStop<T extends MemoryUser>(running: T[], shortageMb: number): T | undefined {
  const lastFirst = running.filter((t) => t.memoryMb > 0).sort((a, b) => b.startedAt - a.startedAt || b.id - a.id);
  return lastFirst.find((t) => t.memoryMb >= shortageMb) ?? lastFirst.sort((a, b) => b.memoryMb - a.memoryMb)[0];
}
