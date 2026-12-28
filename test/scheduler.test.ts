import { describe, expect, it } from "vitest";
import {
  DEFAULT_PARAMS,
  fingerprint,
  obstacles,
  needs,
  rooms,
  schedule,
  taskToStop,
  type MachineState,
  type PendingTask,
  type RunningTask,
  type SchedulerInput,
} from "../src/scheduler.ts";

const machine = (name: string, over: Partial<MachineState> = {}, capacity = over.capacity ?? { cores: 8, memoryMb: 16000, gpus: 0, diskMb: 100_000 }): MachineState => ({
  name,
  schedulable: true,
  capacity,
  admits: [capacity],
  cores: 8,
  load1: null,
  freeMemoryMb: null,
  reservedMemoryMb: 0,
  measuredAt: null,
  ...over,
});

let nextId = 1;
type Sizes = { cores?: number; memoryMb?: number; gpus?: number };
const sized = ({ cores = 1, memoryMb = 1000, gpus = 0 }: Sizes) => ({ declared: { cores, memoryMb, gpus, diskMb: 0 }, bookedMemoryMb: memoryMb });
/** A task in m1's queue unless `machine` says another; booked at what it declares unless `bookedMemoryMb` says otherwise. */
const pending = ({ cores, memoryMb, gpus, ...over }: Partial<PendingTask> & Sizes = {}): PendingTask => ({
  id: nextId++,
  machine: "m1",
  ...sized({ cores, memoryMb, gpus }),
  ...over,
});

const running = (machine: string, { cores, memoryMb, gpus, ...over }: Partial<RunningTask> & Sizes = {}): RunningTask => ({
  id: nextId++,
  ...sized({ cores, memoryMb, gpus }),
  machine,
  startedAt: 0,
  peakMemoryMb: null,
  ...over,
});

const input = (over: Partial<SchedulerInput>): SchedulerInput => ({ machines: [machine("m1")], running: [], pending: [], params: DEFAULT_PARAMS, ...over });

const on = (placements: { machine: string }[], name: string) => placements.filter((p) => p.machine === name).length;

describe("fingerprint", () => {
  it("keeps the executable and argument structure, drops values", () => {
    expect(fingerprint("./sim --size 100 --mode=fast in.txt")).toBe("./sim --size _ --mode=_ _");
    expect(fingerprint("./sim --size 200 --mode=slow other.txt")).toBe(fingerprint("./sim --size 100 --mode=fast in.txt"));
    expect(fingerprint("OMP_NUM_THREADS=4  ./sim -v")).toBe("./sim -v");
    expect(fingerprint("./other --size 100")).not.toBe(fingerprint("./sim --size 100"));
  });

  it("keeps the executable of every command of a line", () => {
    expect(fingerprint("cd run; A=1 ./sim --size 100 | tee log || exit 3;")).toBe("cd _ ; ./sim --size _ | tee _ || exit _ ;");
    // A command that fetches a program and runs it: the program run at the end counts.
    const pullAndRun = (program: string, size: number) =>
      fingerprint(`curl -fsS -H "Authorization: Bearer $SLAIM_JOB_TOKEN" -o ${program} "$SLAIM_URL/${program}" && chmod +x ${program} && ./${program} --size ${size} > result.txt`);
    expect(pullAndRun("sim", 64)).toBe("curl -fsS -H _ _ _ -o _ _ && chmod _ _ && ./sim --size _ _ _");
    expect(pullAndRun("sim", 128)).toBe(pullAndRun("sim", 64));
    expect(pullAndRun("solver", 64)).not.toBe(pullAndRun("sim", 64));
  });
});

describe("ledger", () => {
  it("fills a machine up to its capacity and no further", () => {
    const placements = schedule(input({ pending: Array.from({ length: 12 }, () => pending()) }));
    expect(placements).toHaveLength(8);
  });

  it("subtracts running tasks", () => {
    const placements = schedule(
      input({ running: [running("m1", { cores: 6 })], pending: Array.from({ length: 5 }, () => pending()) }),
    );
    expect(placements).toHaveLength(2);
  });

  it("is limited by memory, GPUs and disk as well as cores", () => {
    expect(schedule(input({ pending: Array.from({ length: 5 }, () => pending({ memoryMb: 5000 })) }))).toHaveLength(3);
    expect(schedule(input({ pending: [pending({ gpus: 1 })] }))).toHaveLength(0);
    const gpuBox = machine("g1", { capacity: { cores: 8, memoryMb: 16000, gpus: 2, diskMb: 500 } });
    const gpuTask = () => pending({ machine: "g1", gpus: 1 });
    expect(schedule(input({ machines: [gpuBox], pending: [gpuTask(), gpuTask(), gpuTask()] }))).toHaveLength(2);
    const big = pending({ machine: "g1" });
    big.declared.diskMb = 600;
    expect(schedule(input({ machines: [gpuBox], pending: [big] }))).toHaveLength(0);
  });

  it("starts a task only on the machine whose queue it is in", () => {
    const machines = [machine("m1"), machine("m2")];
    const placements = schedule(input({ machines, pending: Array.from({ length: 10 }, () => pending()) }));
    expect(on(placements, "m1")).toBe(8);
    expect(on(placements, "m2")).toBe(0);
    // A task in a queue of a machine the scheduler does not know of starts nowhere.
    expect(schedule(input({ machines, pending: [pending({ machine: "gone" })] }))).toEqual([]);
  });
});

describe("a machine's queue", () => {
  it("starts in queue order", () => {
    const first = Array.from({ length: 6 }, () => pending());
    const second = Array.from({ length: 6 }, () => pending());
    const placed = schedule(input({ pending: [...first, ...second] })).map((p) => p.taskId);
    expect(placed).toEqual([...first, ...second.slice(0, 2)].map((t) => t.id));
  });

  it("lets a later task start where an earlier one does not fit yet (backfill)", () => {
    const wide = pending({ cores: 6 });
    const narrow = pending({ cores: 2 });
    const placements = schedule(input({ running: [running("m1", { cores: 4 })], pending: [wide, narrow] }));
    expect(placements).toEqual([{ taskId: narrow.id, machine: "m1" }]);
    // Once there is room, the earlier one goes first.
    expect(schedule(input({ pending: [wide, narrow] })).map((p) => p.taskId)).toEqual([wide.id, narrow.id]);
  });

  it("backfills by memory too, and stops looking once the machine's cores are taken", () => {
    const heavy = pending({ memoryMb: 15_000 });
    const light = Array.from({ length: 3 }, () => pending({ memoryMb: 1000 }));
    const placed = schedule(input({ running: [running("m1", { memoryMb: 2000 })], pending: [heavy, ...light] })).map((p) => p.taskId);
    expect(placed).toEqual(light.map((t) => t.id));
    const full = Array.from({ length: 100 }, () => pending());
    expect(schedule(input({ running: [running("m1", { cores: 8 })], pending: full }))).toEqual([]);
  });

  it("starts nothing on a machine that is draining or not ready; its queue waits", () => {
    const machines = [machine("m1", { schedulable: false }), machine("m2")];
    const tasks = [...Array.from({ length: 4 }, () => pending()), ...Array.from({ length: 4 }, () => pending({ machine: "m2" }))];
    const placements = schedule(input({ machines, pending: tasks }));
    expect(on(placements, "m1")).toBe(0);
    expect(on(placements, "m2")).toBe(4);
  });
});

describe("measured load and memory", () => {
  it("skips a machine that is busy outside slaim", () => {
    const busy = machine("m1", { load1: 7.6, measuredAt: 999_000 });
    const idle = machine("m2", { load1: 0.2, measuredAt: 999_000 });
    const tasks = [pending(), pending(), pending({ machine: "m2" }), pending({ machine: "m2" })];
    const placements = schedule(input({ machines: [busy, idle], pending: tasks }));
    expect(on(placements, "m1")).toBe(0);
    expect(on(placements, "m2")).toBe(2);
  });

  it("skips a machine whose free memory is used up", () => {
    const full = machine("m1", { freeMemoryMb: 500, measuredAt: 999_000 });
    expect(schedule(input({ machines: [full], pending: [pending()] }))).toHaveLength(0);
  });

  it("counts tasks started since the measurement against the measured headroom", () => {
    const m = machine("m1", { freeMemoryMb: 2500, load1: 0, measuredAt: 999_000 });
    const twoFit = (task: RunningTask) =>
      schedule(input({ machines: [m], running: [task], pending: [pending(), pending(), pending()] })).length === 2;
    // A task that ran before the measurement was asked for is part of it.
    expect(twoFit(running("m1", { startedAt: 100 }))).toBe(true);
    // One whose start was confirmed later will use 1000 MB that the measurement does not show...
    expect(twoFit(running("m1", { startedAt: 999_500 }))).toBe(false);
    // ...and so will one whose start is still unconfirmed, however long ago it was placed.
    expect(twoFit(running("m1", { startedAt: null }))).toBe(false);
  });

  it("tolerates a little background load, so a task asking for all cores can start", () => {
    const m = machine("m1", { load1: 0.4, measuredAt: 999_000 });
    const whole = () => [pending({ cores: 8 })];
    expect(schedule(input({ machines: [m], pending: whole() }))).toHaveLength(1);
    expect(schedule(input({ machines: [{ ...m, load1: 0.6 }], pending: whole() }))).toHaveLength(0);
    // The tolerance is a parameter.
    const strict = { ...DEFAULT_PARAMS, loadToleranceCores: 0 };
    expect(schedule(input({ machines: [m], pending: whole(), params: strict }))).toHaveLength(0);
  });
});

describe("booked memory", () => {
  const starts = (n: number, over: Partial<SchedulerInput>, task: Parameters<typeof pending>[0]) => schedule(input({ ...over, pending: Array.from({ length: n }, () => pending(task)) })).length;

  it("counts, above or below what a task declares", () => {
    expect(starts(10, {}, { memoryMb: 1000, bookedMemoryMb: 4000 })).toBe(4);
    expect(starts(10, {}, { memoryMb: 8000, bookedMemoryMb: 2000 })).toBe(8);
  });

  it("is what a running task holds, or its peak if that is more", () => {
    const holding = (over: Partial<RunningTask>) => starts(8, { running: [running("m1", { bookedMemoryMb: 6000, ...over })] }, { bookedMemoryMb: 5000 });
    expect(holding({})).toBe(2); // 10000 MB are left
    expect(holding({ peakMemoryMb: 100 })).toBe(2);
    expect(holding({ peakMemoryMb: 7000 })).toBe(1);
    expect(holding({ peakMemoryMb: 12_000 })).toBe(0);
  });

  it("does not reach into the free memory that is to stay free", () => {
    const m = machine("m1", { freeMemoryMb: 5000, reservedMemoryMb: 1600, measuredAt: 1 });
    expect(starts(5, { machines: [m] }, {})).toBe(3);
    expect(starts(5, { machines: [{ ...m, reservedMemoryMb: 0 }] }, {})).toBe(5);
  });
});

describe("what keeps a task waiting", () => {
  const waits = (over: Partial<SchedulerInput>, task: Parameters<typeof pending>[0] = {}) => obstacles(needs(pending(task)), rooms(input(over)).get("m1")!);

  it("is named, and nothing is if it can start", () => {
    const gpuBox = machine("m1", { capacity: { cores: 8, memoryMb: 16_000, gpus: 1, diskMb: 500 } });
    const large = pending();
    large.declared.diskMb = 600;
    expect(waits({})).toEqual([]);
    expect(waits({ running: [running("m1", { cores: 8, memoryMb: 15_500 })] })).toEqual(["cores_booked", "memory_booked"]);
    expect(waits({ machines: [gpuBox] }, { gpus: 2 })).toEqual(["gpus_booked"]);
    expect(waits({ machines: [machine("m1", { load1: 8 })] })).toEqual(["load"]);
    expect(waits({ machines: [machine("m1", { freeMemoryMb: 2000, reservedMemoryMb: 1600 })] })).toEqual(["free_memory"]);
    expect(obstacles(needs(large), rooms(input({ machines: [gpuBox] })).get("m1")!)).toEqual(["free_disk"]);
  });

  it("is not the GPUs if it needs none, though more of them are in use than an admin allows now", () => {
    const over = { machines: [machine("m1", { capacity: { cores: 8, memoryMb: 16_000, gpus: 0, diskMb: 500 } })], running: [running("m1", { gpus: 1 })] };
    expect(waits(over)).toEqual([]);
    expect(waits(over, { gpus: 1 })).toEqual(["gpus_booked"]);
  });
});

describe("the task to stop for memory", () => {
  const task = (id: number, startedAt: number, memoryMb: number) => ({ id, startedAt, memoryMb });

  it("is the one started last that uses enough, so that none is stopped for nothing", () => {
    const tasks = [task(1, 100, 9000), task(2, 200, 3000), task(3, 300, 50)];
    expect(taskToStop(tasks, 40)?.id).toBe(3);
    expect(taskToStop(tasks, 500)?.id).toBe(2);
    expect(taskToStop(tasks, 5000)?.id).toBe(1);
    expect(taskToStop([task(4, 100, 800), task(5, 100, 800)], 500)?.id).toBe(5); // of those started together the later one
  });

  it("is the one that uses most if none uses enough, and none if nothing is known to be used", () => {
    expect(taskToStop([task(1, 100, 2000), task(2, 200, 3000), task(3, 300, 50)], 10_000)?.id).toBe(2);
    expect(taskToStop([task(1, 100, 0)], 10)).toBeUndefined();
    expect(taskToStop([], 10)).toBeUndefined();
  });
});
