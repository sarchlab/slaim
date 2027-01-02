import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentTools, concernedWith, snapshot } from "../src/policy/tools.ts";
import { dir, job, newJob, startOn, testCluster, type TestCluster } from "./helpers.ts";

/**
 * How much memory is booked for tasks, what happens when a machine is or
 * becomes too small for them, and what is recorded of each task. The machine
 * m1 has 8 cores and 16384 MB, of which 1638.4 MB are kept free.
 */

// Only the date is faked: it stands still unless a test moves it.
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000_000 }));
afterEach(() => void vi.useRealTimers());
const pass = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

const get = async (c: TestCluster, path: string) => (await c.api("alice", "GET", path)).body;
const submit = async (c: TestCluster, n: number, over: Record<string, unknown> = {}): Promise<number> => (await c.api("alice", "POST", "/api/jobs", job(n, over))).body.id;
/** Where each task of a job is. */
const places = (c: TestCluster, jobId = 1) =>
  c.slaim.store.listTasks({ jobId, limit: 100, order: "index" }).map((t) => (t.state === "running" || t.state === "pending" ? `${t.state} ${t.machine}` : t.state));
/** What became of a task: the reasons, in their order. */
const reasons = (c: TestCluster, taskId: number) => c.slaim.store.taskHistory(taskId).map((e) => e.reason);
/** The events of these types that were recorded for the policy agent since the last call. */
const events = (c: TestCluster, ...types: string[]) => {
  const all = c.slaim.store.takeAgentEvents(1000).filter((e) => e.id > (told.get(c) ?? 0));
  told.set(c, all.at(-1)?.id ?? told.get(c) ?? 0);
  return all.map((e) => e.event).filter((e) => types.includes(e.type));
};
const told = new WeakMap<TestCluster, number>();
/** The policy agent's tools, in a run of their own. */
const tools = (c: TestCluster) => {
  const { store } = c.slaim;
  const runId = store.startAgentRun({ eventIds: [], provider: "p", model: "m", instructions: "", prompt: "" });
  const about = { ...concernedWith(), globalNote: store.getGlobalNote() };
  const all = agentTools(store, runId, (x) => x, new AbortController().signal, about, { emit: () => {}, queuesChanged: () => {}, killsWaiting: () => {} });
  return async (name: keyof typeof all, input: object): Promise<any> => (all[name].execute as any)(input, { toolCallId: "t", messages: [], context: {} });
};
/** Puts queued tasks in a machine's queue as the agent does, with this much booked for each, and starts what fits. */
const book = async (c: TestCluster, jobId: number, memoryMb?: number, count = 1000, machine = "m1") => {
  const [result] = (await tools(c)("enqueue", { entries: [{ machine, jobId, count, ...(memoryMb === undefined ? {} : { memoryMb }) }], reason: "a test" })).results;
  c.slaim.dispatcher.schedule();
  await c.slaim.dispatcher.settled();
  return result;
};

describe("the memory booked for a task", () => {
  it("is what the agent says, above or below the declaration, or else the declaration", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const groups: unknown[] = [];
    for (const [memoryMb, runs] of [[6000, 2], [200, 8], [undefined, 8]] as const) {
      const id = await submit(c, 10, { name: "sweep" });
      expect(await book(c, id, memoryMb)).toMatchObject({ ok: true, tasks: 10 });
      expect(places(c, id).filter((p) => p === "running m1")).toHaveLength(runs);
      const tasks = c.slaim.store.listTasks({ jobId: id, limit: 100 });
      expect(new Set(tasks.map((t) => t.bookedMemoryMb))).toEqual(new Set([memoryMb ?? 1000])); // kept while they run
      const [m1] = await get(c, "/api/machines");
      expect(m1).toMatchObject({ usedMemoryMb: runs * 1000, scheduledMemoryMb: runs * (memoryMb ?? 1000) });
      c.executor.finish(dir(`${tasks.find((t) => t.state === "running")!.id}-0`, id), 0, 900);
      await c.tick();
      groups.unshift(expect.objectContaining({ jobId: id, jobName: "sweep", declaredMb: 1000, observedPeakMb: 900, scheduledMb: memoryMb ?? 1000 }));
      expect(await get(c, "/api/memory")).toContainEqual(groups[0]);
      await c.api("alice", "POST", `/api/jobs/${id}/cancel`);
      await c.tick();
    }
    expect((await get(c, "/api/memory")).map((g: any) => g.scheduledMb)).toEqual([null, null, null]);
  });

  it("is exceeded by a running task that uses more, and nothing is learnt from that for others", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const id = await submit(c, 4);
    await book(c, id, 5000, 1);
    c.executor.use(dir("1-0"), 9000);
    await c.tick();
    await book(c, id, 5000);
    expect(places(c)).toEqual(["running m1", "running m1", "pending m1", "pending m1"]); // 9000 + 5000 of 14745.6
    c.executor.finish(dir("1-0"), 0, 9000);
    await c.tick();
    expect(places(c)).toEqual(["succeeded", "running m1", "running m1", "pending m1"]);
  });

  it("may be all that the machine has but for what is kept free, or its cap; more is refused", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.addMachine("capped", {}, { capMemoryMb: 4000 });
    const id = await submit(c, 3, { resources: { cores: 1, memoryMb: 15_000 } });
    const refused = { ok: false, error: expect.stringContaining("more than m1 has for tasks: 8 cores, 14745 MB of memory") };
    expect(await book(c, id)).toMatchObject(refused); // what they declare
    expect(await book(c, id, 14_746)).toMatchObject({ ...refused, error: expect.stringContaining("with 14746 MB booked for each") });
    const { memoryMb } = (snapshot(c.slaim.store, (x) => x) as any).machines.find((m: any) => m.name === "m1");
    expect(await book(c, id, memoryMb, 1)).toMatchObject({ ok: true, tasks: 1, bookedMemoryMb: 14_745 }); // all that the agent is told of
    expect(await book(c, id, 4001, 1, "capped")).toMatchObject({ ok: false });
    expect(await book(c, id, 4000, 1, "capped")).toMatchObject({ ok: true, tasks: 1 });
    // An admin who wants less kept free gets more room.
    await c.api("admin", "PUT", "/api/admin/params", { memoryReserve: 0 });
    expect(await book(c, id, 16_384, 1)).toMatchObject({ ok: true, tasks: 1 });
  });

  it("sends a waiting task back to the global queue once its machine can never hold it, and tells the agent", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const id = await submit(c, 3);
    await book(c, id, 9000);
    expect(places(c)).toEqual(["running m1", "pending m1", "pending m1"]);
    events(c);
    await c.api("admin", "PUT", "/api/admin/params", { memoryReserve: 0.5 });
    await c.tick();
    expect(places(c)).toEqual(["running m1", "queued", "queued"]); // what runs goes on
    expect(events(c, "tasks_too_large")).toEqual([{ type: "tasks_too_large", jobId: id, machine: "m1", tasks: 2 }]);
    expect(reasons(c, 2)).toEqual(["submitted", "enqueued", "too_large"]);
    expect(c.slaim.store.getTask(2)).toMatchObject({ bookedMemoryMb: null, attempt: 0 });
    await c.tick();
    expect(events(c, "tasks_too_large")).toEqual([]);

    // The same when a probe finds the machine smaller.
    await c.api("admin", "PUT", "/api/admin/params", { memoryReserve: 0.1 });
    await book(c, id, 7000);
    c.executor.workers.get("m1")!.probe.memoryMb = 6000;
    c.executor.workers.get("m1")!.freeMemoryMb = 6000;
    expect((await c.api("admin", "POST", "/api/admin/machines/m1/probe")).status).toBe(200);
    await c.tick();
    expect(places(c)).toEqual(["running m1", "queued", "queued"]);
  });
});

describe("a machine that runs short of memory", () => {
  /** m1 with three running tasks that use this much, started a minute after each other. */
  const cluster = async (...usedMb: number[]) => {
    const c = testCluster();
    await c.addMachine("m1");
    await submit(c, usedMb.length);
    for (const [i, mb] of usedMb.entries()) {
      await book(c, 1, 100, 1);
      await c.tick(); // confirms the start
      if (mb > 0) c.executor.use(dir(`${i + 1}-0`), mb);
      pass(60);
    }
    await c.tick();
    events(c);
    return { c, worker: c.executor.workers.get("m1")! };
  };
  /** Polls m1, and once more if that asked for it. */
  const poll = async (c: TestCluster) => (await c.tick(), await c.settle());

  it("has one task stopped at once, the last one that uses enough; it is queued again and can start anew", async () => {
    const { c, worker } = await cluster(6000, 4000, 100);
    worker.freeMemoryMb = 1700; // just enough
    await poll(c);
    expect(places(c)).toEqual(["running m1", "running m1", "running m1"]);
    worker.freeMemoryMb = 600; // 1038.4 MB too little: the third task does not use that much
    await poll(c);
    expect(places(c)).toEqual(["running m1", "queued", "running m1"]);
    expect(worker.killed).toEqual([dir("2-0")]);
    expect(events(c, "tasks_stopped", "tasks_lost")).toEqual([{ type: "tasks_stopped", jobId: 1, machine: "m1", tasks: 1 }]);
    expect(c.slaim.store.getTask(2)).toMatchObject({ attempt: 1, bookedMemoryMb: null });
    expect(c.slaim.store.taskHistory(2).at(-1)).toMatchObject({
      reason: "low_memory", state: "queued", attempt: 0, machine: "m1", bookedMemoryMb: 100, memoryMb: 4000, peakMemoryMb: 4000, freeMemoryMb: 600, runningTasks: 3, ranMs: 120_000,
    });

    worker.freeMemoryMb = 8000;
    pass(10);
    await poll(c);
    await book(c, 1, 5000);
    expect(places(c)).toEqual(["running m1", "running m1", "running m1"]);
    expect(c.executor.task(dir("2-1"))).toBeTruthy();
  });

  it("has no other stopped until a measurement from after the kill shows that it is still short", async () => {
    const { c, worker } = await cluster(3000, 3000, 3000);
    worker.freeMemoryMb = 600;
    await poll(c);
    expect(places(c)).toEqual(["running m1", "running m1", "queued"]);
    pass(7); // the task may have ignored SIGTERM until SIGKILL
    await poll(c);
    expect(places(c)).toEqual(["running m1", "running m1", "queued"]);
    pass(1);
    await poll(c);
    expect(places(c)).toEqual(["running m1", "queued", "queued"]);
    expect(worker.killed).toEqual([dir("3-0"), dir("2-0")]);
  });

  it("has none stopped right after a restart of the head, which may have killed one just before", async () => {
    const { c, worker } = await cluster(3000, 3000, 3000);
    worker.freeMemoryMb = 600;
    await poll(c); // stops one and delivers the kill
    await c.slaim.stop();
    const again = testCluster({ dataDir: c.dataDir, executor: c.executor });
    pass(7);
    await poll(again);
    expect(places(again)).toEqual(["running m1", "running m1", "queued"]);
    pass(1);
    await poll(again);
    expect(places(again)).toEqual(["running m1", "queued", "queued"]);
  });

  it("has none stopped in place of a later one whose start is still on its way", async () => {
    const { c, worker } = await cluster(3000, 3000);
    await submit(c, 1);
    const start = c.executor.startTask.bind(c.executor);
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    // It runs there already, but the head has no answer yet.
    c.executor.startTask = async (...args) => {
      const started = await start(...args);
      await held;
      return started;
    };
    c.enqueue(2, "m1");
    await vi.waitFor(() => expect(c.executor.task(dir("3-0", 2))).toBeTruthy());
    c.executor.use(dir("3-0", 2), 4000);
    worker.freeMemoryMb = 600;
    await c.slaim.monitor.requestTick();
    expect([places(c), places(c, 2)]).toEqual([["running m1", "running m1"], ["running m1"]]);
    answer();
    await c.slaim.dispatcher.settled();
    await poll(c);
    expect([places(c), places(c, 2)]).toEqual([["running m1", "running m1"], ["queued"]]);
  });

  it("waits likewise for what a cancelled task leaves", async () => {
    const { c, worker } = await cluster(3000, 3000);
    worker.freeMemoryMb = 600;
    c.slaim.store.cancelTask(2);
    await poll(c); // delivers the kill
    expect([places(c), worker.killed]).toEqual([["running m1", "cancelled"], [dir("2-0")]]);
    worker.freeMemoryMb = 3600;
    pass(8);
    await poll(c);
    expect(places(c)).toEqual(["running m1", "cancelled"]);
  });

  it("has the one stopped that uses most if none uses enough, and none if others use the memory", async () => {
    const { c, worker } = await cluster(500, 900, 0);
    worker.freeMemoryMb = 100;
    await poll(c);
    expect(places(c)).toEqual(["running m1", "queued", "running m1"]);
    c.slaim.store.cancelTask(1);
    await poll(c);
    pass(8);
    await poll(c);
    expect(places(c)).toEqual(["cancelled", "queued", "running m1"]); // of the third nothing is known
  });

  it("does not have a task stopped that has ended in the same poll", async () => {
    const { c, worker } = await cluster(3000, 3000);
    worker.freeMemoryMb = 100;
    c.executor.finish(dir("2-0"), 0, 3000);
    await poll(c);
    expect(places(c)).toEqual(["queued", "succeeded"]);
  });
});

describe("a task's history", () => {
  it("has the last peak of a task whose process vanished, as when its system killed it for its memory", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await submit(c, 1);
    await book(c, 1, 2000);
    c.executor.use(dir("1-0"), 1500);
    await c.tick();
    c.executor.task(dir("1-0"))!.status = { state: "gone", peakMemoryMb: 15_000 };
    await c.tick();
    expect(c.slaim.store.taskHistory(1).at(-1)).toMatchObject({ reason: "process_gone", attempt: 0, bookedMemoryMb: 2000, peakMemoryMb: 15_000 });
  });

  it("has each change of its state, with what was known then", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await submit(c, 2);
    const act = tools(c);
    await act("enqueue", { entries: [{ machine: "m1", jobId: 1, count: 1, memoryMb: 2000 }], reason: "alice goes first" });
    c.slaim.store.takeAgentEvents(100);
    await act("dequeue", { machine: "m1", reason: "bob goes first" });
    await act("enqueue", { entries: [{ machine: "m1", jobId: 1, count: 1 }], reason: "now alice" });
    await act("reorder", { jobId: 1, to: "front", reason: "no change of its state" });
    c.slaim.dispatcher.schedule();
    await c.slaim.dispatcher.settled();
    await c.tick();
    pass(90);
    c.executor.finish(dir("1-0"), 3, 700);
    await c.tick();

    const history = await get(c, "/api/tasks/1/history");
    const nothing = { machine: null, runId: null, agentReason: null, bookedMemoryMb: null, memoryMb: null, peakMemoryMb: null, freeMemoryMb: null, runningTasks: null, ranMs: null, exitCode: null, node: null, askedMinutes: null, expectedWaitMs: null, waitedMs: null };
    const base = { id: expect.any(Number), taskId: 1, jobId: 1, attempt: 0, at: 1_000_000_000, ...nothing };
    expect(history).toEqual([
      { ...base, state: "queued", reason: "submitted" },
      { ...base, state: "pending", reason: "enqueued", machine: "m1", runId: 1, agentReason: "alice goes first", bookedMemoryMb: 2000 },
      { ...base, state: "queued", reason: "dequeued", machine: "m1", runId: 1, agentReason: "bob goes first", bookedMemoryMb: 2000 },
      { ...base, state: "pending", reason: "enqueued", machine: "m1", runId: 1, agentReason: "now alice", bookedMemoryMb: 1000 },
      { ...base, state: "running", reason: "started", machine: "m1", bookedMemoryMb: 1000, freeMemoryMb: 16384, runningTasks: 1 },
      { ...base, at: 1_000_090_000, state: "failed", reason: "exited", machine: "m1", bookedMemoryMb: 1000, peakMemoryMb: 700, freeMemoryMb: 16384, runningTasks: 1, ranMs: 90_000, exitCode: 3 },
    ]);
    expect((await c.api("alice", "GET", "/api/tasks/99/history")).status).toBe(404);
    expect((await c.api(null, "GET", "/api/tasks/1/history")).status).toBe(401);
  });

  it("tells an attempt that was lost, not started or cut short from the next one", () => {
    const { store } = testCluster().slaim;
    store.addMachine({ name: "m1", host: "m1", port: null, sshUser: "slaim", workDir: "slaim", labels: [], capCores: null, capMemoryMb: null, capGpus: null });
    store.createJob(newJob(1));
    const task = { id: 1, jobId: 1, idx: 0 };
    const last = () => {
      const { state, reason, attempt, machine } = store.taskHistory(1).at(-1)!;
      return [state, reason, attempt, machine];
    };
    startOn(store, task, "m1");
    store.putBack({ id: 1, attempt: 0 });
    expect(last()).toEqual(["pending", "start_not_sent", 0, "m1"]);
    store.startTask(1);
    expect(last()).toEqual(["running", "started", 1, "m1"]);
    store.loseTask({ id: 1, attempt: 1 }, "start_failed", { kill: false });
    expect(last()).toEqual(["queued", "start_failed", 1, "m1"]);
    startOn(store, task, "m1");
    store.loseMachine("m1", "no answer");
    expect(last()).toEqual(["queued", "machine_lost", 2, "m1"]);
    store.loseTask({ id: 1, attempt: 2 }, "process_gone", { kill: false }); // over already: nothing happens
    expect(store.countTaskEvents(1)).toBe(9);
    startOn(store, task, "m1");
    store.cancelTask(1);
    expect(last()).toEqual(["cancelled", "cancelled", 3, "m1"]);
    store.cancelTask(1);
    store.cancelJob(1);
    expect(store.taskHistory(1).filter((e) => e.reason === "cancelled")).toHaveLength(1);
  });

  it("is written for many tasks at once: a job submitted, a machine removed, a job cancelled by the agent", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 1 });
    await submit(c, 3);
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.workers.get("m1")!.reachable = false;
    await c.tick();
    await c.tick();
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m1?force=true")).status).toBe(200);
    expect(reasons(c, 1)).toEqual(["submitted", "enqueued", "started", "machine_lost"]);
    expect(reasons(c, 3)).toEqual(["submitted", "enqueued", "machine_removed"]);
    c.slaim.store.setParam("globalNote", "no jobs of alice's today");
    expect(await tools(c)("cancel_job", { jobId: 1, because: { globalNote: true }, reason: "the global note says so" })).toMatchObject({ ok: true });
    for (const id of [1, 2, 3]) expect(c.slaim.store.taskHistory(id).at(-1)).toMatchObject({ reason: "cancelled", state: "cancelled", runId: 1, agentReason: "the global note says so" });
  });
});

describe("what the policy agent is shown of memory", () => {
  it("is each machine's memory, booked and free, and what each job's tasks used", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await submit(c, 3);
    await book(c, 1, 3000);
    c.executor.finish(dir("1-0"), 0, 1500);
    c.executor.use(dir("2-0"), 3500);
    c.executor.workers.get("m1")!.freeMemoryMb = 9999.6;
    await c.tick();
    const state = snapshot(c.slaim.store, (x) => x) as any;
    expect(state.machines[0]).toMatchObject({ memoryMb: 14745, bookedMemoryMb: 6500, measuredFreeMemoryMb: 10000 });
    const used = { measured: 1, medianMb: 1500, highestMb: 1500, aboveDeclared: 1, highestOfRunningMb: 3500 };
    expect(state.activeJobs[0].memoryUsed).toEqual(used);
    expect(state).not.toHaveProperty("tasksSentBack");
    // The same amount as the dispatcher counts: one task holds more than its booking.
    expect((await tools(c)("query_machine", { machine: "m1" })).running).toMatchObject([{ jobId: 1, tasks: 2, bookedMemoryMb: 6500 }]);
    const queried = await tools(c)("query_job", { jobId: 1 });
    expect(queried.memoryByProgram).toEqual([{ program: "./sim --seed _", ...used }]);
    expect(queried.tasks).toContainEqual(expect.objectContaining({ declaredMemoryMb: 1000, bookedMemoryMb: 3000, peakMemoryMb: 3500 }));
  });

  it("is why the tasks at the head of a queue do not start, as the dispatcher sees it", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await submit(c, 1, { resources: { cores: 6, memoryMb: 1000 } });
    await submit(c, 1, { resources: { cores: 4, memoryMb: 1000 } });
    await submit(c, 1);
    await book(c, 1, 8000);
    await book(c, 2, 9000);
    await book(c, 3, 7000);
    c.executor.workers.get("m1")!.freeMemoryMb = 7638.4;
    pass(1);
    await c.tick();
    const machine = await tools(c)("query_machine", { machine: "m1" });
    expect(machine).toMatchObject({
      startsTasks: true, roomNow: { cores: 2, memoryMb: 6000 },
      queue: [
        { jobId: 2, bookedMemoryMb: 9000, waitsFor: ["cores_booked", "memory_booked", "free_memory"] },
        { jobId: 3, bookedMemoryMb: 7000, waitsFor: ["memory_booked", "free_memory"] },
      ],
      running: [{ jobId: 1, tasks: 1, cores: 6, bookedMemoryMb: 8000 }],
    });
    c.executor.workers.get("m1")!.freeMemoryMb = 16_000;
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    c.executor.finish(dir("1-0"), 0, 10);
    pass(1);
    await c.tick();
    const drained = await tools(c)("query_machine", { machine: "m1" });
    expect(drained.startsTasks).toBe(false);
    expect(drained.queue.map((r: any) => r.waitsFor)).toEqual([undefined, undefined]);
  });

  it("tells tasks of one job apart that need different things, and rounds the room down", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 4 });
    const sizes = [{ cores: 1, memoryMb: 12_000 }, { cores: 4, memoryMb: 100 }, { cores: 1, memoryMb: 100 }, { cores: 1, memoryMb: 100 }];
    await submit(c, 0, { tasks: [{ command: "./first", resources: { cores: 1.5, memoryMb: 4000 } }, ...sizes.map((resources, i) => ({ command: `./x ${i}`, resources }))] });
    await book(c, 1, undefined, 1);
    c.slaim.store.enqueue({ machine: "m1", jobId: 1, count: 10, fit: [{ cores: 9, memoryMb: 99_999, gpus: 0, diskMb: 9 }] }); // no pass follows
    const { queue, roomNow } = await tools(c)("query_machine", { machine: "m1" });
    expect(roomNow).toEqual({ cores: 2.5, memoryMb: 10_745, gpus: 0 }); // 14745.6 - 4000
    expect(queue.map((r: any) => [r.firstIndex, r.lastIndex, r.cores, r.bookedMemoryMb, r.waitsFor])).toEqual([
      [1, 1, 1, 12_000, ["memory_booked", "free_memory"]],
      [2, 2, 4, 100, ["cores_booked", "load"]],
      [3, 4, 1, 100, undefined],
    ]);
  });

  it("is the history of tasks that wait again after they left a machine, those with memory trouble first, and the others counted", async () => {
    const c = testCluster();
    const { store } = c.slaim;
    await c.addMachine("m1");
    store.createJob(newJob(25));
    const tasks = store.listTasks({ jobId: 1, limit: 100, order: "index" });
    startOn(store, tasks[24]!, "m1");
    store.loseTask({ id: 25, attempt: 0 }, "low_memory", { kill: false, memoryMb: 5000 });
    for (const t of tasks.slice(0, 23)) {
      startOn(store, t, "m1");
      store.loseTask({ id: t.id, attempt: 0 }, "process_gone", { kill: false });
    }
    let state = snapshot(store, (x) => x) as any;
    expect(state.tasksSentBack).toHaveLength(20);
    expect(state.tasksSentBackNotListed).toBe(4);
    expect(state.tasksSentBack.slice(0, 2).map((t: any) => t.taskId)).toEqual([25, 23]);
    expect(state.tasksSentBack[0]).toMatchObject({
      jobId: 1, index: 24, command: "./x 24", declaredMemoryMb: 100,
      history: [{ reason: "submitted" }, { reason: "enqueued" }, { reason: "started" }, { reason: "low_memory", machine: "m1", bookedMemoryMb: 100, memoryMb: 5000 }],
    });
    expect(state.activeJobs[0].memoryUsed).toEqual({ stoppedForMemory: 1 });

    // The others can be read while all of these stay where they are.
    const rest = await tools(c)("query_state", { skipSentBack: 20 });
    expect(rest.tasksSentBack.map((t: any) => t.taskId)).toEqual([4, 3, 2, 1]);
    expect(rest.tasksSentBack[3].history.map((e: any) => e.reason)).toEqual(["submitted", "enqueued", "started", "process_gone"]);
    expect(rest).not.toHaveProperty("tasksSentBackNotListed");
    expect((await tools(c)("query_state", { skipSentBack: 2 })).tasksSentBackNotListed).toBe(2);
    expect(await tools(c)("query_state", { skipSentBack: 24 })).not.toHaveProperty("tasksSentBack");
    expect((await tools(c)("query_state", {})).tasksSentBack).toEqual(state.tasksSentBack);

    // Once it is placed it is not listed; stopped again, its latest entries are.
    for (let attempt = 1; attempt < 4; attempt++) {
      startOn(store, tasks[24]!, "m1");
      expect((snapshot(store, (x) => x) as any).tasksSentBack[0].taskId).not.toBe(25);
      store.loseTask({ id: 25, attempt }, "low_memory", { kill: false, memoryMb: 5000 });
    }
    state = snapshot(store, (x) => x) as any;
    expect(state.tasksSentBack[0]).toMatchObject({ taskId: 25, earlierEntriesNotShown: 5 });
    expect(state.tasksSentBack[0].history).toHaveLength(8);
    const queried = await tools(c)("query_task", { taskId: 25 });
    expect(queried).toMatchObject({ taskId: 25, state: "queued", attempt: 4, declaredMemoryMb: 100, bookedMemoryMb: null });
    expect(queried.history).toHaveLength(13);
    expect(await tools(c)("query_task", { taskId: 99 })).toEqual({ ok: false, error: "no task 99" });
  });
});
