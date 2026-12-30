import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { commandKey, contentHash, type Task } from "../src/db.ts";
import { FakeExecutor } from "../src/executor/fake.ts";
import { SshExecutor } from "../src/executor/ssh.ts";
import { anySize, dir, job, testCluster, type TestCluster } from "./helpers.ts";

/** Submits a held job of alice's, uploads its files and starts it; its tasks are then in the global queue. */
async function submit(c: TestCluster, body: Record<string, unknown>, files: Record<string, string> = {}): Promise<number> {
  const { status, body: j } = await c.api("alice", "POST", "/api/jobs", { hold: true, ...body });
  expect(status, JSON.stringify(j)).toBe(201);
  await upload(c, j.id, files);
  await c.api("alice", "POST", `/api/jobs/${j.id}/start`);
  return j.id;
}

async function upload(c: TestCluster, jobId: number, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    expect((await c.api("alice", "PUT", `/api/jobs/${jobId}/inputs/${path}`, content)).status).toBe(201);
  }
}

const tasksOf = (c: TestCluster, jobId: number): Task[] => c.slaim.store.listTasks({ jobId, limit: 100 });
const statesOf = (c: TestCluster, jobId: number) => tasksOf(c, jobId).map((t) => t.state);
const reasonsOf = (c: TestCluster, taskId: number) => c.slaim.store.taskHistory(taskId).map((e) => e.reason);
const worker = (c: TestCluster, name = "m1") => c.executor.workers.get(name)!;
/** What a task attempt was given, by name. */
const given = (c: TestCluster, attempt: string, jobId: number) => Object.fromEntries(c.executor.task(dir(attempt, jobId))!.files);

/** Holds up the transfers to a worker until `release` is called; `begun` resolves when the first of them has begun. */
function holdTransfers(c: TestCluster, name = "m1") {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  const w = worker(c, name);
  w.transfer = () => released;
  return { release, begun: () => vi.waitFor(() => expect(w.transfers).toBeGreaterThan(0)) };
}

describe("inputs of a submission", () => {
  const one = { resources: { cores: 1, memoryMb: 100 } };
  const refusal = async (body: Record<string, unknown>) => {
    const { status, body: answer } = await testCluster().api("alice", "POST", "/api/jobs", { hold: true, ...one, ...body });
    return [status, answer.error];
  };

  it("of the job go to each task, which adds its own and overrides by name, also in later batches and in JSON Lines", async () => {
    const c = testCluster();
    const inputs = { sim: "bin/sim-{os}-{arch}", "in.txt": "data/default.txt" };
    const { status, body: j } = await c.api("alice", "POST", "/api/jobs", {
      ...one, hold: true, open: true, inputs, tasks: [{ command: "./sim" }, { command: "./sim", inputs: { "in.txt": "data/1.txt", "more/x": "x" } }],
    });
    expect([status, j.defaultInputs]).toEqual([201, inputs]);
    const batch = [{ batchId: "b" }, { command: "./sim", inputs: { sim: "bin/other" } }].map((l) => JSON.stringify(l)).join("\n");
    expect((await c.api("alice", "POST", `/api/jobs/${j.id}/tasks`, batch, { "content-type": "application/x-ndjson" })).status).toBe(201);
    const { body: tasks } = await c.api("alice", "GET", `/api/jobs/${j.id}/tasks`);
    expect(tasks.map((t: Task) => t.inputs)).toEqual([
      inputs,
      { sim: "bin/sim-{os}-{arch}", "in.txt": "data/1.txt", "more/x": "x" },
      { sim: "bin/other", "in.txt": "data/default.txt" },
    ]);

    const lines = [{ ...one, hold: true, inputs: { a: "a" } }, { command: "cat a" }].map((l) => JSON.stringify(l)).join("\n");
    const { body: second } = await c.api("alice", "POST", "/api/jobs", lines, { "content-type": "application/x-ndjson" });
    expect(tasksOf(c, second.id)[0]!.inputs).toEqual({ a: "a" });
  });

  it.each([
    "", "/etc/passwd", "a//b", "a/", "../x", "a/../b", "./a", "a\nb", "a\0b", "stdout", "stderr", "STDERR", ".slaim", ".slaim/pid", "stdout/x",
    "a\ud800", "x".repeat(256), "ü".repeat(128), Array.from({ length: 11 }, () => "x".repeat(99)).join("/"),
  ])("are refused under the name %j, whose file could not be made", async (name) => {
    expect(await refusal({ tasks: [{ command: "true", inputs: { [name]: "x" } }] })).toEqual([400, expect.stringContaining("not a name for an input file")]);
  });

  it("may have names with spaces, quotes, leading dots or dashes, and as long as files' names can be", async () => {
    const c = testCluster();
    const names = ["a b/it's \"x\"", ".config", "-rf", "x".repeat(255), "stdout.txt", "a/stdout", "{os}"];
    const { status, body } = await c.api("alice", "POST", "/api/jobs", { hold: true, ...one, tasks: [{ command: "true", inputs: Object.fromEntries(names.map((n) => [n, "x"])) }] });
    expect(status, JSON.stringify(body)).toBe(201);
  });

  it.each(["", "/x", "../x", "a/../../x", "a//b", "a\ud800"])("are refused with the path %j", async (path) => {
    expect(await refusal({ inputs: { a: path }, tasks: [{ command: "true" }] })).toEqual([400, expect.stringContaining("not a plain relative path")]);
  });

  it("are refused if one would be a file and a directory, also by the job's and a task's together", async () => {
    expect(await refusal({ inputs: { data: "x" }, tasks: [{ command: "true" }, { command: "true", inputs: { "data/1.txt": "y" } }] }))
      .toEqual([400, "tasks[1] has the inputs data and data/1.txt: data cannot be a file and a directory"]);
    expect((await refusal({ tasks: [{ command: "true", inputs: { "A/b/c": "x", "a/B": "y" } }] }))[0]).toBe(400); // macOS does not tell them apart
  });

  it("are refused if two names differ only in upper and lower case, also one of the job's and one of a task's", async () => {
    expect(await refusal({ inputs: { "in/Data.txt": "x" }, tasks: [{ command: "true", inputs: { "in/data.txt": "y" } }] }))
      .toEqual([400, "tasks[0] has the inputs in/Data.txt and in/data.txt: on macOS they are the same file"]);
    const { status } = await testCluster().api("alice", "POST", "/api/jobs", { hold: true, ...one, tasks: [{ command: "true", inputs: { "In/a": "x", "in/b": "y" } }] });
    expect(status).toBe(201); // one directory there, but two files
  });

  it("of an open job are refused if they clash among themselves: no batch could ever be added", async () => {
    expect(await refusal({ open: true, inputs: { data: "x", "data/file": "y" } })).toEqual([400, "the job has the inputs data and data/file: data cannot be a file and a directory"]);
    expect(await refusal({ open: true, inputs: { "Data.txt": "x", "data.txt": "y" } })).toEqual([400, "the job has the inputs Data.txt and data.txt: on macOS they are the same file"]);
  });

  it("need a held job, as nothing can be uploaded before it exists, unless it has no tasks yet", async () => {
    expect(await refusal({ hold: false, inputs: { a: "a" }, tasks: [{ command: "cat a" }] })).toEqual([400, expect.stringMatching(/"hold": true.*uploaded only once the job exists/)]);
    const c = testCluster();
    expect((await c.api("alice", "POST", "/api/jobs", { ...one, open: true, inputs: { a: "a" } })).status).toBe(201);
    expect((await c.api("alice", "POST", "/api/jobs", { ...one, inputs: {}, tasks: [{ command: "true", inputs: {} }] })).status).toBe(201);
  });

  it("change the hashes of batches and commands, which without inputs are what they were before there were any", () => {
    const tasks: Parameters<typeof contentHash>[0] = [
      { command: "./sim --size 64", env: { B: "2", A: "1" }, resources: { cores: 1, memoryMb: 100 }, estimateMinutes: 5 },
      { command: "true", env: {}, resources: {} },
    ];
    // As the version before inputs worked them out.
    expect(contentHash(tasks)).toBe("HULa14pEkFb9DA5T3MjY4GU93OxwiP1tZFM5fcZ_TaE");
    expect(contentHash(tasks.map((t) => ({ ...t, inputs: {} })))).toBe(contentHash(tasks));
    expect(commandKey("./sim --size 64", { A: "1", B: "2" })).toBe("mgmD0uRl3hyKuPgT");
    expect(commandKey("./sim --size 64", { A: "1", B: "2" }, {})).toBe("mgmD0uRl3hyKuPgT");

    const inputs: (Record<string, string> | undefined)[] = [undefined, { a: "x" }, { a: "y" }, { b: "x" }, { a: "x", b: "x" }];
    expect(new Set(inputs.map((i) => contentHash([{ ...tasks[1]!, inputs: i }]))).size).toBe(inputs.length);
    expect(new Set(inputs.map((i) => commandKey("true", {}, i))).size).toBe(inputs.length);
    expect(commandKey("true", {}, { a: "x", b: "y" })).toBe(commandKey("true", {}, { b: "y", a: "x" }));
  });
});

describe("delivery of inputs", () => {
  it("sends a content to a machine once, for all tasks that start together or later, and for another job that has it at another path", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.addMachine("m2", { os: "macos", arch: "arm64" });
    const a = await submit(c, job(6, { inputs: { sim: "bin/sim-{os}-{arch}", "etc/conf": "conf" } }), {
      "bin/sim-linux-x86_64": "for linux", "bin/sim-macos-arm64": "for macos", conf: "settings",
    });
    c.enqueue(a, "m1", 4);
    expect(statesOf(c, a).slice(0, 4)).toEqual(["running", "running", "running", "running"]);
    await c.slaim.dispatcher.settled();
    expect(worker(c).transfers).toBe(2);
    for (const n of [1, 2, 3, 4]) expect(given(c, `${n}-0`, a)).toEqual({ sim: "for linux", "etc/conf": "settings" });
    c.enqueue(a, "m1", 1);
    await c.slaim.dispatcher.settled();
    expect(worker(c).transfers).toBe(2);

    // Another machine gets its own.
    c.enqueue(a, "m2", 1);
    await c.slaim.dispatcher.settled();
    expect(given(c, "6-0", a)).toEqual({ sim: "for macos", "etc/conf": "settings" });
    expect([worker(c).transfers, worker(c, "m2").transfers]).toEqual([2, 2]);

    const b = await submit(c, job(1, { inputs: { same: "elsewhere/x" } }), { "elsewhere/x": "for linux" });
    c.enqueue(b, "m1");
    await c.slaim.dispatcher.settled();
    expect(given(c, "7-0", b)).toEqual({ same: "for linux" });
    expect(worker(c).transfers).toBe(2);
  });

  it("has a task wait only for the files it needs", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const id = await submit(c, job(0, { inputs: { sim: "sim" }, tasks: [{ command: "a", inputs: { data: "big" } }, { command: "b" }] }), { sim: "s", big: "much data" });
    const m1 = worker(c);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    // The transfers of one start begin in the order of its inputs: the second is that of `data`.
    m1.transfer = () => (m1.transfers === 2 ? held : Promise.resolve());
    c.enqueue(id, "m1", 1);
    await vi.waitFor(() => expect(m1.transfers).toBe(2));
    c.enqueue(id, "m1", 1);
    await vi.waitFor(() => expect(c.executor.task(dir("2-0", id))).toBeDefined());
    expect(c.executor.task(dir("1-0", id))).toBeUndefined();
    release();
    await c.slaim.dispatcher.settled();
    expect(given(c, "1-0", id)).toEqual({ sim: "s", data: "much data" });
    expect(m1.transfers).toBe(2);
  });

  it("tries a transfer that breaks again, and starts the task", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const id = await submit(c, job(2, { inputs: { a: "a" } }), { a: "content" });
    const m1 = worker(c);
    m1.transfer = async () => {
      if (m1.transfers < 3) throw new Error("connection reset");
    };
    c.enqueue(id, "m1");
    await c.slaim.dispatcher.settled();
    expect(m1.transfers).toBe(3);
    expect(given(c, "1-0", id)).toEqual({ a: "content" });
    expect(tasksOf(c, id)).toMatchObject([{ state: "running", attempt: 0 }, { state: "running", attempt: 0 }]);
    expect(c.slaim.store.getMachine("m1")!.status).toBe("ready");
  });

  it("treats a transfer that keeps breaking as a start that failed: the task is queued again, the machine in error", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const id = await submit(c, job(1, { inputs: { a: "a" } }), { a: "content" });
    worker(c).transfer = async () => {
      throw new Error("disk full");
    };
    c.enqueue(id, "m1");
    await c.slaim.dispatcher.settled();
    expect(worker(c).transfers).toBe(3);
    expect(tasksOf(c, id)).toMatchObject([{ state: "queued", machine: null, attempt: 1 }]);
    expect(reasonsOf(c, 1)).toEqual(["submitted", "enqueued", "started", "start_failed"]);
    expect(c.slaim.store.getMachine("m1")).toMatchObject({ status: "error", error: expect.stringContaining("disk full") });
    expect(c.slaim.store.pendingKills("m1")).toEqual([]); // no command was sent
  });

  it("fails a task whose file was not uploaded without running it or blaming the machine, and goes on with the next", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 1 });
    const id = await submit(c, job(3, { inputs: { sim: "bin/sim-{os}-{arch}" } }), { "bin/sim-macos-arm64": "for macos" });
    mkdirSync(join(c.dataDir, `users/alice/jobs/${id}/inputs/bin/sim-linux-x86_64`)); // not a file
    const other = await submit(c, job(1));
    c.enqueue(id, "m1");
    c.enqueue(other, "m1");
    // No poll was needed, but a pass after each that fails, and the monitor rests in between: seconds on a slow machine.
    await vi.waitFor(() => expect(statesOf(c, other)).toEqual(["running"]), 20_000);
    const why = "no input file bin/sim-linux-x86_64 was uploaded for the job";
    expect(tasksOf(c, id)).toMatchObject([1, 2, 3].map(() => ({ state: "failed", machine: null, exitCode: null, startedAt: null, stderrTail: null, errorLine: why, attempt: 0 })));
    expect(c.slaim.store.getMachine("m1")).toMatchObject({ status: "ready", error: null });
    expect(worker(c).tasks.size).toBe(1);

    const { body: history } = await c.api("alice", "GET", "/api/tasks/1/history");
    expect(history.at(-1)).toMatchObject({ state: "failed", reason: "input_missing", machine: "m1", exitCode: null, ranMs: null });
    const { body: summary } = await c.api("alice", "GET", `/api/jobs/${id}/summary`);
    expect(summary.failureGroups).toMatchObject([{ exitCode: null, errorLine: why, tasks: 3 }]);
    expect(summary.machines).toEqual([]);
    const group = await c.api("alice", "GET", `/api/jobs/${id}/tasks?failure=${summary.failureGroups[0].key}`);
    expect(group.body).toHaveLength(3);
    expect((await c.api("alice", "GET", `/api/jobs/${id}`)).body.state).toBe("failed");
    expect((await c.api("alice", "GET", "/api/tasks/1/files")).status).toBe(404);
  });

  it("needs few scheduling passes for many tasks that fail for lack of a file, and the task behind them starts without a poll", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 100 });
    const id = await submit(c, job(200, { resources: { cores: 1, memoryMb: 1 }, inputs: { a: "a" } }));
    const other = await submit(c, job(1));
    c.slaim.store.enqueue({ machine: "m1", jobId: id, count: 200, fit: anySize });
    const passes = vi.spyOn(c.slaim.dispatcher, "schedule");
    c.enqueue(other, "m1");
    // A slow machine takes some seconds for this.
    await vi.waitFor(() => expect(statesOf(c, other)).toEqual(["running"]), 20_000);
    await vi.waitFor(() => expect(c.slaim.store.countTasks({ jobId: id, state: "failed" })).toBe(200), 20_000);
    expect(passes.mock.calls.length).toBeLessThan(40);
  }, 45_000);

  it("sends no other file of the head to a machine that reports a path as its architecture", async () => {
    const c = testCluster();
    const id = await submit(c, job(2, { inputs: { x: "{arch}" } }), { secret: "the job's own" });
    const other = await submit(c, job(1), { data: "another job's" });
    writeFileSync(join(c.dataDir, "secret"), "the head's");
    await c.addMachine("m1", { arch: "../../../../../secret" });
    await c.addMachine("m2", { arch: `../../${other}/inputs/data` });
    for (const m of ["m1", "m2"]) c.enqueue(id, m, 1);
    await c.slaim.dispatcher.settled();
    expect([...worker(c).cache, ...worker(c, "m2").cache]).toEqual([]);
    expect(tasksOf(c, id).map((t) => [t.state, t.errorLine]).sort()).toEqual([
      ["failed", "no input file ../../../../../secret was uploaded for the job"],
      ["failed", `no input file ../../${other}/inputs/data was uploaded for the job`],
    ]);
  });

  it("gives each task what the head has when it starts, whole, also if an upload replaces a file while it is sent", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const id = await submit(c, job(3, { inputs: { a: "a" } }), { a: "first" });
    const { release, begun } = holdTransfers(c);
    c.enqueue(id, "m1", 1);
    await begun();
    await upload(c, id, { a: "second, longer" });
    c.enqueue(id, "m1", 1);
    await vi.waitFor(() => expect(worker(c).transfers).toBe(2)); // another content: it does not wait for the first
    release();
    await c.slaim.dispatcher.settled();
    await upload(c, id, { a: "third" });
    c.enqueue(id, "m1", 1);
    await c.slaim.dispatcher.settled();
    expect(["1-0", "2-0", "3-0"].map((t) => given(c, t, id).a)).toEqual(["first", "second, longer", "third"]);
  });
});

describe("while inputs are on their way", () => {
  it("the task is not taken for lost, and one that is cancelled is not started and frees the machine at once", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 1 });
    const id = await submit(c, job(1, { inputs: { a: "a" } }), { a: "content" });
    const other = await submit(c, job(1));
    const { release, begun } = holdTransfers(c);
    c.enqueue(id, "m1");
    c.enqueue(other, "m1");
    await begun();
    await c.slaim.monitor.requestTick();
    expect(tasksOf(c, id)).toMatchObject([{ state: "running", startedAt: null, attempt: 0 }]);
    expect(statesOf(c, other)).toEqual(["pending"]);

    await c.api("alice", "POST", "/api/tasks/1/cancel");
    // Once the monitor has rested from the pass before: more than a second if that was held up.
    await vi.waitFor(() => expect(statesOf(c, other)).toEqual(["running"]), 20_000);
    expect(c.slaim.store.pendingKills("m1")).toEqual([]);
    release();
    await c.tick();
    expect(tasksOf(c, id)).toMatchObject([{ state: "cancelled", startedAt: null }]);
    expect([...worker(c).tasks.keys()]).toEqual([dir("2-0", other)]);
    expect(c.slaim.store.getMachine("m1")!.status).toBe("ready");
  });

  it("a machine short of memory still has a running task stopped, and starts the waiting one only once it has recovered", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    const c = testCluster();
    vi.setSystemTime(Date.now() + 10_000); // before that, a new head cannot know what an earlier one has just killed
    await c.addMachine("m1", { memoryMb: 10_000 });
    const running = await submit(c, job(2));
    c.enqueue(running, "m1");
    await c.tick();
    const id = await submit(c, job(1, { inputs: { a: "a" } }), { a: "content" });
    const { release, begun } = holdTransfers(c);
    c.enqueue(id, "m1");
    await begun();
    for (const t of ["1-0", "2-0"]) c.executor.use(dir(t, running), 4000);
    worker(c).freeMemoryMb = 500;
    await c.slaim.monitor.requestTick();
    expect(statesOf(c, running)).toEqual(["running", "queued"]);
    expect(statesOf(c, id)).toEqual(["running"]);

    release();
    for (let i = 0; i < 3; i++) await c.tick(); // it is not tried over and over either
    expect(tasksOf(c, id)).toMatchObject([{ state: "pending", machine: "m1", attempt: 1 }]);
    expect(reasonsOf(c, 3)).toEqual(["submitted", "enqueued", "started", "start_not_sent"]);
    expect(c.slaim.store.takeAgentEvents(100).map((e) => e.event.type)).not.toContain("tasks_returned");
    worker(c).freeMemoryMb = 6000;
    await c.tick();
    expect(tasksOf(c, id)).toMatchObject([{ state: "running", attempt: 1 }]);
    expect(given(c, "3-1", id)).toEqual({ a: "content" });
    expect(worker(c).transfers).toBe(1);
  });

  it.each<[string, (c: TestCluster) => unknown]>([
    ["an attempt there is yet to be killed", (c) => c.slaim.store.addKill("m1", "of/another/task")],
    ["less memory is free than is booked for it, though the machine is not short of it", (c) => {
      worker(c).freeMemoryMb = 2500; // of which 1638 are the reserve
      return c.slaim.monitor.requestTick();
    }],
  ])("the start is held back while %s", async (_, change) => {
    const c = testCluster();
    await c.addMachine("m1");
    const id = await submit(c, job(1, { inputs: { a: "a" } }), { a: "content" });
    const { release, begun } = holdTransfers(c);
    c.enqueue(id, "m1");
    await begun();
    await change(c);
    release();
    await c.slaim.dispatcher.settled();
    expect(statesOf(c, id)).toEqual(["pending"]);
    worker(c).freeMemoryMb = 16384;
    await c.tick(); // measures, and delivers the kill
    expect(statesOf(c, id)).toEqual(["running"]);
  });

  it("the head can stop: the transfer is broken off, and the next head starts the task from its place in the queue", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 1 });
    const id = await submit(c, job(2, { inputs: { a: "a" } }), { a: "content" });
    const { begun } = holdTransfers(c); // for good
    c.enqueue(id, "m1");
    await begun();
    await c.slaim.stop();

    const again = testCluster({ dataDir: c.dataDir, executor: c.executor });
    expect(tasksOf(again, id)).toMatchObject([{ state: "pending", machine: "m1" }, { state: "pending", machine: "m1" }]);
    expect(reasonsOf(again, 1).at(-1)).toBe("start_not_sent");
    expect(again.slaim.store.getMachine("m1")!.status).toBe("ready");
    worker(c).transfer = async () => {};
    await again.tick();
    expect(statesOf(again, id)).toEqual(["running", "pending"]);
    expect(given(again, "1-1", id)).toEqual({ a: "content" });
  });

  it("the head can stop while many starts wait for their turn to ask a machine that hangs for their files", async () => {
    /** Runs commands that never end, in the sessions of the real executor, and counts them. */
    class HungSsh extends SshExecutor {
      sent = 0;
      constructor() {
        super({ keyPath: "/dev/null", hostKeysDir: "/dev/null", timeoutMs: 1000 });
      }
      protected override argv(_target: unknown, sshArgs: string[] = []): string[] {
        if (sshArgs.length === 0) this.sent++;
        return ["sleep", "60"];
      }
    }
    const ssh = new HungSsh();
    const executor = new FakeExecutor();
    const asks = vi.spyOn(executor, "missingInputs").mockImplementation((...args) => ssh.missingInputs(...args));
    const c = testCluster({ executor });
    await c.addMachine("m1", { cores: 20 });
    const tasks = Array.from({ length: 20 }, (_, i) => ({ command: "true", inputs: { a: `${i}` } }));
    const id = await submit(c, { resources: { cores: 1, memoryMb: 1 }, tasks }, Object.fromEntries(tasks.map((_, i) => [`${i}`, `content ${i}`])));
    c.enqueue(id, "m1");
    await vi.waitFor(() => expect(asks).toHaveBeenCalledTimes(20));
    expect(ssh.sent).toBe(4);
    await c.slaim.stop();
    expect(ssh.sent).toBe(4); // these ran into their timeout

    const again = testCluster({ dataDir: c.dataDir });
    const queue = again.slaim.store.listTasks({ jobId: id, limit: 100, order: "index" });
    expect(queue.map((t) => [t.state, t.machine, t.attempt])).toEqual(tasks.map(() => ["pending", "m1", 1]));
    expect(queue.map((t) => t.queuePos)).toEqual(queue.map((t) => t.queuePos).toSorted((a, b) => a! - b!));
    expect(again.slaim.store.getMachine("m1")!.status).toBe("ready");
  });
});
