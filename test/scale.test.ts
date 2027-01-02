import { describe, expect, it, vi } from "vitest";
import { alikeLine, FAILURE_GROUPS, lastLine, type NewJob, type NewTask, USAGE_KEEP_MS, USAGE_SAMPLE_MS } from "../src/db.ts";
import { machineUse } from "../src/views.ts";
import { anySize, dir, job, startOn, testCluster } from "./helpers.ts";

/** What the website's at-scale pages read: paged lists, summaries and history. */
describe("paged and filtered lists", () => {
  it("pages jobs newest first and says how many match", async () => {
    const c = testCluster();
    for (let i = 0; i < 5; i++) await c.api("alice", "POST", "/api/jobs", job(1, { name: `run ${i}`, intent: i === 2 ? "Sweep the L2 size" : "Baseline" }));
    await c.api("bob", "POST", "/api/jobs", job(1, { name: "bob's", constraints: { labels: ["gpu"] } }));

    const page = await c.api("alice", "GET", "/api/jobs?limit=2&offset=1");
    expect(page.headers.get("x-total-count")).toBe("6");
    expect(page.body.map((j: any) => j.id)).toEqual([5, 4]);

    const ids = async (query: string) => (await c.api("alice", "GET", `/api/jobs?${query}`)).body.map((j: any) => j.id);
    expect(await ids("user=BOB")).toEqual([6]);
    expect(await ids("label=gpu")).toEqual([6]);
    expect(await ids("q=%233")).toEqual([3]);
    expect(await ids("q=l2%20size")).toEqual([3]);
    expect(await ids("q=50%25")).toEqual([]); // % is matched literally
    expect(await ids("state=unfinished")).toEqual([6, 5, 4, 3, 2, 1]);
    expect(await ids("active=true")).toEqual(await ids("state=unfinished"));
    expect((await c.api("alice", "GET", "/api/jobs?state=bogus")).status).toBe(400);
    expect((await c.api("alice", "GET", "/api/jobs?limit=1.5")).status).toBe(400);
    expect((await c.api("alice", "GET", "/api/jobs/1/tasks?limit=abc")).status).toBe(400);
    expect((await c.api("alice", "GET", "/api/jobs?limit=0")).body).toHaveLength(6); // as before: 0 is the default
    expect((await c.api("alice", "GET", "/api/jobs?limit=99999")).status).toBe(200);
  });

  it("filters jobs by state with the same rules as a job's own state", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 2 });
    await c.api("alice", "POST", "/api/jobs", job(2)); // 1: runs, then one task fails
    await c.api("alice", "POST", "/api/jobs", job(1, { hold: true })); // 2: held
    await c.api("alice", "POST", "/api/jobs", job(1, { resources: { cores: 2, memoryMb: 1000 } })); // 3: waits for two cores
    c.enqueue(1, "m1");
    c.enqueue(3, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 1);
    c.executor.finish(dir("2-0"), 0);
    await c.tick(); // job 3 starts on the freed cores
    await c.api("alice", "POST", "/api/jobs", job(1)); // 4: in the global queue
    await c.api("alice", "POST", "/api/jobs", job(1)); // 5: in m1's queue
    c.enqueue(5, "m1");

    const states = Object.fromEntries((await c.api("alice", "GET", "/api/jobs")).body.map((j: any) => [j.id, j.state]));
    for (const state of ["running", "held", "queued", "pending", "failed", "succeeded"]) {
      const ids = (await c.api("alice", "GET", `/api/jobs?state=${state}`)).body.map((j: any) => j.id);
      expect(ids).toEqual(Object.keys(states).filter((id) => states[id] === state).map(Number).reverse());
    }
    expect(states).toMatchObject({ 1: "failed", 2: "held", 3: "running", 4: "queued", 5: "pending" });
    expect((await c.api("alice", "GET", "/api/jobs?state=failures")).body.map((j: any) => j.id)).toEqual([1]);
    expect((await c.api("alice", "GET", "/api/jobs/counts")).body).toEqual({ unfinished: 4, running: 1, pending: 1, queued: 1, idle: 0, held: 1, failures: 1, finished: 1 });
    expect((await c.api("alice", "GET", "/api/jobs/counts?user=bob")).body).toEqual({ unfinished: 0, running: 0, pending: 0, queued: 0, idle: 0, held: 0, failures: 0, finished: 0 });
    expect((await c.api("alice", "GET", "/api/jobs/5")).body.pendingOn).toEqual([{ machine: "m1", tasks: 1 }]);
  });

  it("filters tasks by their exact machine, apart from text in their commands", async () => {
    const c = testCluster();
    const store = c.slaim.store;
    const id = store.createJob(newJob([
      { command: "./sim --host m1", fingerprint: "./sim --host _" }, // names m1, runs on m2
      { command: "./sim", fingerprint: "./sim" },
    ]));
    const [a, b] = store.listTasks({ jobId: id, limit: 2 });
    startOn(store, a!, "m2");
    startOn(store, b!, "m1");
    const ids = async (query: string) => (await c.api("alice", "GET", `/api/jobs/${id}/tasks?${query}`)).body.map((t: any) => t.id);
    expect(await ids("machine=m1")).toEqual([b!.id]);
    expect(await ids("q=m1")).toEqual([a!.id, b!.id]); // free text: the command, or the machine
    // Free text matches part of a machine's name, on both routes; `machine` only the whole.
    const other = store.createJob(newJob([{ command: "./x", fingerprint: "./x" }]));
    const [x] = store.listTasks({ jobId: other, limit: 1 });
    startOn(store, x!, "epyc-031");
    expect((await c.api("alice", "GET", `/api/jobs/${other}/tasks?q=PYC-03`)).body.map((t: any) => t.id)).toEqual([x!.id]);
    expect((await c.api("alice", "GET", "/api/tasks?q=pyc-03")).body.map((t: any) => t.id)).toEqual([x!.id]);
    expect((await c.api("alice", "GET", "/api/tasks?machine=pyc-03")).body).toEqual([]);
    expect((await c.api("alice", "GET", `/api/tasks?machine=m2`)).body.map((t: any) => t.id)).toEqual([a!.id]);
  });

  it("keeps failures apart that differ only late in a long last line", () => {
    const store = testCluster().slaim.store;
    const id = store.createJob(newJob([0, 1, 2].map((i) => ({ command: `x ${i}`, fingerprint: "x _" }))));
    const shared = "E".repeat(320);
    store.listTasks({ jobId: id, limit: 3 }).forEach((t, i) => {
      startOn(store, t, "m1");
      store.finishTask(t.id, 1, { stderrTail: `${shared} ${i === 2 ? "b" : "a"}\n` });
    });
    const groups = store.jobProgress(id)!.failureGroups;
    expect(groups.map((g) => [g.errorLine, g.tasks])).toEqual([[`${shared} a`, 2], [`${shared} b`, 1]]);
    expect(groups[0]!.key).not.toBe(groups[1]!.key);
    expect(store.countTasks({ jobId: id, failure: groups[1]!.key })).toBe(1);
  });

  it("groups failures whose last lines differ only in numbers, paths and random names, and shows the line of one", () => {
    const store = testCluster().slaim.store;
    const lines = [
      "ValueError: cell[0]: step 4 row 2: token 262 score 11.21875", "ValueError: cell[17]: step 12 row 0: token 9 score -3.5e-07",
      "Command '['bash', PosixPath('/srv/work/jobs/3/8-0-3f9a2c1b5d7e8064/helper.sh'), 'tier5']' returned non-zero exit status 128.", "Command '['bash', PosixPath('/srv/work/jobs/3/912-1-b07c44de19a3f256/helper.sh'), 'tier7']' returned non-zero exit status 128.",
    ];
    const id = store.createJob(newJob(lines.map((command) => ({ command, fingerprint: "x" }))));
    store.listTasks({ jobId: id, limit: 9 }).forEach((t) => (startOn(store, t, "m1"), store.finishTask(t.id, 1, { stderrTail: `${t.command}\n` })));
    const groups = store.jobProgress(id)!.failureGroups;
    expect(groups.map((g) => g.tasks)).toEqual([2, 2]);
    for (const g of groups) {
      const tasks = store.listTasks({ jobId: id, failure: g.key, limit: 9 });
      expect(tasks.map((t) => t.command)).toContain(g.errorLine);
      expect(tasks).toHaveLength(2);
    }
  });

  it.each([
    ["FileNotFoundError: [Errno 2] No such file or directory: '/home/ada/run/17/tool'", "FileNotFoundError: [Errno 2] No such file or directory: '…/tool'"],
    ["PermissionError: [Errno 13] Permission denied: 'incoming/source.tar'", "PermissionError: [Errno 13] Permission denied: 'incoming/source.tar'"],
    ["Command '['./sim', '-out=/tmp/tmpab12cd34/output/replay.json']' died with <Signals.SIGKILL: 9>.", "Command '['./sim', '-out=…/replay.json']' died with <Signals.SIGKILL: #>."],
    ["Command './sim' timed out after 3599.858980715275 seconds", "Command './sim' timed out after # seconds"],
    ["IncompleteRead(80117760 bytes read, 12345678.25 more)", "IncompleteRead(# bytes read, # more)"],
    ["rm: cannot remove '/home/ada/.venv/lib/python3.12/site-packages': Directory not empty", "rm: cannot remove '…/site-packages': Directory not empty"],
    ["exited with code=137, signal 9, errno = 28, exit_code: -11, HTTP status code 503", "exited with code=137, signal 9, errno = 28, exit_code: -11, HTTP status code 503"],
    ["barcode 12345, opcode 12 at 0x7ffdeadbeef", "barcode #, opcode # at #"],
    ["cannot open tmpab12cd34, tmp.Ab12Cd34Ef or run_3f9a2c1b", "cannot open #, # or run_#"],
    ["worker 550e8400-e29b-41d4-a716-446655440000 lost", "worker # lost"],
    ["no route to https://data.example.com/a/b and https://other.example.com/a/b", "no route to https://data.example.com/a/b and https://other.example.com/a/b"],
    ["AssertionError", "AssertionError"],
  ])("takes %s for alike with what differs only in what it replaces", (line, alike) => {
    expect(alikeLine(line)).toBe(alike);
  });

  it("does not take long over a line made to be slow", () => {
    const start = performance.now();
    for (const part of ["/", "/a", "1.", "code:", "deadbeef-", "tmp", "f"]) alikeLine(part.repeat(4096) + "!");
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("pages all tasks in submission order across jobs without repeats", () => {
    const store = testCluster().slaim.store;
    const tasks = (n: number) => Array.from({ length: n }, (_, i) => ({ command: `x ${i}`, fingerprint: "x _" }));
    const a = store.createJob(newJob(tasks(3)));
    const b = store.createJob(newJob(tasks(3)));
    const pages = [0, 2, 4].flatMap((offset) => store.listTasks({ order: "index", limit: 2, offset }).map((t) => [t.jobId, t.idx]));
    expect(pages).toEqual([[a, 0], [a, 1], [a, 2], [b, 0], [b, 1], [b, 2]]);
  });

  it("sums up what a job's tasks were seen to use, together and by program", () => {
    const store = testCluster().slaim.store;
    const id = store.createJob(newJob([
      ...[50, 90, 130, 400].map((_, i) => ({ command: `./a ${i}`, fingerprint: "./a _", memoryMb: 100 })),
      ...[0, 7000].map((_, i) => ({ command: `./b ${i}`, fingerprint: "./b _", memoryMb: 8000 })),
      { command: "./a live", fingerprint: "./a _", memoryMb: 100 },
      { command: "./c", fingerprint: "./c", memoryMb: 100 },
    ]));
    const other = store.createJob(newJob([{ command: "./a 1", fingerprint: "./a _" }]));
    const tasks = store.listTasks({ jobId: id, limit: 100 }).sort((a, b) => a.idx - b.idx);
    [50, 90, 130, 400, 0, 7000].forEach((peakMb, i) => {
      startOn(store, tasks[i]!, "m1");
      store.recordTaskPeak(tasks[i]!.id, peakMb); // 0: too short to be measured
      store.finishTask(tasks[i]!.id, i % 2);
    });
    startOn(store, tasks[6]!, "m1");
    store.recordTaskPeak(tasks[6]!.id, 600);
    startOn(store, tasks[7]!, "m1");
    store.loseTask(tasks[7]!, "low_memory", { kill: false, memoryMb: 900 });
    const a = { measured: 4, medianMb: 110, highestMb: 400, aboveDeclared: 2, runningMb: 600, stoppedForMemory: 0 };
    expect(store.taskPeaks(id, { limit: 10 })).toEqual([
      { program: "./a _", ...a },
      { program: "./b _", measured: 1, medianMb: 7000, highestMb: 7000, aboveDeclared: 0, runningMb: null, stoppedForMemory: 0 },
      { program: "./c", measured: 0, medianMb: null, highestMb: null, aboveDeclared: 0, runningMb: null, stoppedForMemory: 1 },
    ]);
    expect(store.taskPeaks(id, { limit: 1 })).toHaveLength(1);
    expect(store.taskPeaks(id)).toEqual({ measured: 5, medianMb: 130, highestMb: 7000, aboveDeclared: 2, runningMb: 600, stoppedForMemory: 1 });
    expect(store.taskPeaks(other)).toEqual({ measured: 0, medianMb: null, highestMb: null, aboveDeclared: 0, runningMb: null, stoppedForMemory: 0 });
  });

  it("sums up what a job's tasks declare, and the cores its running ones hold", () => {
    const store = testCluster().slaim.store;
    const id = store.createJob(newJob([
      { command: "a", fingerprint: "a", cores: 1, memoryMb: 8000 },
      { command: "b", fingerprint: "b", cores: 4, memoryMb: 500, gpus: 1 },
      { command: "c", fingerprint: "c", cores: 2, memoryMb: 1000 },
    ]));
    const [a, b] = store.listTasks({ jobId: id, limit: 3 });
    startOn(store, a!, "m1");
    startOn(store, b!, "m1");
    expect(store.getJobSummary(id)).toMatchObject({
      coresInUse: 5,
      taskResources: { min: { cores: 1, memoryMb: 500, gpus: 0, diskMb: 0 }, max: { cores: 4, memoryMb: 8000, gpus: 1, diskMb: 0 } },
    });
    expect(store.usageByUser()).toMatchObject([{ user: "alice", cores: 5, gpus: 1, running: 2, waiting: 1 }]);
  });

  it("keeps finished jobs within a number of days", () => {
    const c = testCluster();
    const store = c.slaim.store;
    const id = store.createJob(newJob([{ command: "x", fingerprint: "f" }]));
    store.cancelJob(id);
    const now = Date.now();
    expect(store.listJobs({ state: "finished", days: 7, limit: 10 }, now)).toHaveLength(1);
    expect(store.listJobs({ state: "finished", days: 7, limit: 10 }, now + 8 * 86_400_000)).toHaveLength(0);
  });

  it("pages and filters a job's tasks and all tasks", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 3 });
    await c.api("alice", "POST", "/api/jobs", job(5));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 2, null, { stderr: "loading\nSegmentation fault\n" });
    c.executor.finish(dir("2-0"), 2, null, { stderr: "Segmentation fault\n" });
    c.executor.finish(dir("3-0"), 1, null, { stderr: "out of memory\n" });
    await c.tick();
    await c.tick();

    const failed = await c.api("alice", "GET", "/api/jobs/1/tasks?state=failed&limit=2");
    expect(failed.headers.get("x-total-count")).toBe("3");
    expect(failed.body.map((t: any) => t.idx)).toEqual([0, 1]);
    expect(failed.body[0]).toMatchObject({ stderrTail: "loading\nSegmentation fault\n", errorLine: "Segmentation fault" });

    // A failure group is named by its key, not its line: task output stays out of the address.
    const { failureGroups } = (await c.api("alice", "GET", "/api/jobs/1/summary")).body;
    expect(failureGroups.map((g: any) => [g.exitCode, g.errorLine, g.tasks])).toEqual([[2, "Segmentation fault", 2], [1, "out of memory", 1]]);
    expect(failureGroups[0].key).toMatch(/^[\w-]{16}$/);
    const group = await c.api("alice", "GET", `/api/jobs/1/tasks?failure=${failureGroups[0].key}`);
    expect(group.body.map((t: any) => t.idx)).toEqual([0, 1]);
    expect(group.body[0].failureKey).toBe(failureGroups[0].key);
    expect((await c.api("alice", "GET", "/api/jobs/1/tasks?state=waiting")).body).toHaveLength(0);
    expect((await c.api("alice", "GET", "/api/jobs/1/tasks?q=seed%204")).body.map((t: any) => t.idx)).toEqual([4]);
    expect((await c.api("alice", "GET", "/api/jobs/1/tasks?q=m1&state=running")).body).toHaveLength(2);

    // Old parameters still work.
    expect((await c.api("alice", "GET", "/api/jobs/1/tasks?limit=1&offset=4")).body.map((t: any) => t.idx)).toEqual([4]);

    const all = await c.api("alice", "GET", "/api/tasks?state=failed&limit=1");
    expect(all.headers.get("x-total-count")).toBe("3");
    expect(all.body.map((t: any) => t.idx)).toEqual([2]); // newest first
    expect((await c.api("alice", "GET", "/api/tasks?sort=recent&limit=5")).body).toHaveLength(5);
  });

  it("takes the last non-empty line of stderr", () => {
    expect(lastLine("a\nb\n\n  \n")).toBe("b");
    expect(lastLine("x\r\nTraceback\r\n")).toBe("Traceback");
    expect(lastLine("")).toBeNull();
    expect(lastLine(null)).toBeNull();
    expect(lastLine("y".repeat(1000))).toHaveLength(1000); // whole: the tail itself is 500 bytes
  });
});

describe("job summary", () => {
  it("counts, buckets finished tasks, estimates time left and groups failures", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 4 });
    await c.addMachine("m2", { cores: 2 });
    await c.api("alice", "POST", "/api/jobs", job(10));
    c.enqueue(1, "m1", 6);
    c.enqueue(1, "m2");
    await c.slaim.dispatcher.settled();
    const placed = c.slaim.store.listTasks({ jobId: 1, state: "running", limit: 10 });
    expect(placed).toHaveLength(6);
    const exits = [0, 0, 3, 3, 0, 1];
    placed.forEach((t, i) => c.executor.finish(dir(`${t.id}-0`), exits[i]!, null, { stderr: exits[i]! === 3 ? "boom\n" : "" }));
    await c.tick();

    const { status, body } = await c.api("alice", "GET", "/api/jobs/1/summary");
    expect(status).toBe(200);
    expect(body.counts).toMatchObject({ succeeded: 3, failed: 3 });
    expect(body.bucketMs).toBe(600_000);
    const finished = body.finished.reduce((n: number, b: any) => n + b.succeeded + b.failed, 0);
    expect(finished).toBe(6);
    expect(body.etaMs).toBeGreaterThan(0);
    expect(body.failureGroups).toEqual([
      expect.objectContaining({ exitCode: 3, errorLine: "boom", tasks: 2 }),
      expect.objectContaining({ exitCode: 1, errorLine: null, tasks: 1 }),
    ]);
    const machines = [...body.machines.map((m: any) => m.machine)].sort();
    expect(machines).toEqual(["m1", "m2"]);
    expect(body.machines.reduce((n: number, m: any) => n + m.running + m.failed, 0)).toBe(3 + 4);
    expect(body.otherMachines).toEqual({ machines: 0, running: 0, failed: 0 });
    expect(body.otherFailures).toEqual({ groups: 0, tasks: 0 });
    expect((await c.api("alice", "GET", "/api/jobs/99/summary")).status).toBe(404);
  });

  it("lists the largest failure groups and counts the rest", () => {
    const c = testCluster();
    const store = c.slaim.store;
    // 25 groups: group g has g + 1 failed tasks, so groups 5..24 are the largest 20.
    const tasks = Array.from({ length: 25 }, (_, g) => Array.from({ length: g + 1 }, () => ({ command: `./run ${g}`, fingerprint: "./run _", group: g }))).flat();
    const letter = (g: number) => String.fromCharCode(65 + g);
    const id = store.createJob(newJob(tasks));
    store.listTasks({ jobId: id, limit: tasks.length }).forEach((t, i) => {
      startOn(store, t, "m1");
      store.finishTask(t.id, 1, { stderrTail: `error ${letter(tasks[i]!.group)}\n` });
    });
    const progress = store.jobProgress(id)!;
    expect(progress.failureGroups).toHaveLength(FAILURE_GROUPS);
    expect(progress.failureGroups[0]).toMatchObject({ errorLine: "error Y", tasks: 25 });
    expect(progress.failureGroups.at(-1)).toMatchObject({ errorLine: "error F", tasks: 6 });
    expect(progress.otherFailures).toEqual({ groups: 5, tasks: 1 + 2 + 3 + 4 + 5 });
  });

  it("has no time left for a finished job and none known when nothing finished lately", () => {
    const c = testCluster();
    const store = c.slaim.store;
    const id = store.createJob(newJob([{ command: "x", fingerprint: "f" }]));
    expect(store.jobProgress(id, Date.now() + 10)!.etaMs).toBeNull();
    store.cancelJob(id);
    expect(store.jobProgress(id)!.etaMs).toBe(0);
  });
});

describe("cluster summary and history", () => {
  it("adds up capacity and use, per user, and lists what needs attention", async () => {
    const c = testCluster({ monitor: { unreachableAfterPolls: 1 } });
    await c.addMachine("m1", { cores: 4, memoryMb: 8000, gpus: 1 });
    await c.addMachine("m2", { cores: 4, memoryMb: 8000 });
    await c.api("alice", "POST", "/api/jobs", job(3, { resources: { cores: 2, memoryMb: 1000 } }));
    await c.api("bob", "POST", "/api/jobs", job(2, { resources: { cores: 1, memoryMb: 500, gpus: 1 } }));
    await c.api("bob", "POST", "/api/jobs", job(4, { hold: true }));
    c.enqueue(1, "m2");
    c.enqueue(2, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 4, null, { stderr: "bad input\n" });
    await c.tick();

    const { body } = await c.api("alice", "GET", "/api/cluster/summary");
    expect(body.cores).toEqual({ capacity: 8, used: 2 * 2 + 1 });
    expect(body.gpus).toEqual({ capacity: 1, used: 1 });
    expect(body.memoryMb.capacity).toBe(16000);
    expect(body.machines).toEqual({ total: 2, ready: 2, draining: 0, down: 0 });
    // bob's second task waits for the GPU; his held job does not count.
    expect(body.tasks).toEqual({ running: 3, waitingInSlurm: 0, pending: 1, queued: 0 });
    expect(body.users).toEqual([
      { user: "alice", cores: 4, gpus: 0, running: 2, waiting: 0, jobs: 1 },
      { user: "bob", cores: 1, gpus: 1, running: 1, waiting: 1, jobs: 1 },
    ]);
    expect(body.attention).toEqual([expect.objectContaining({ kind: "failures", jobId: 1, failed: 1, user: "alice" })]);

    c.executor.workers.get("m2")!.reachable = false;
    await c.tick();
    const down = (await c.api("alice", "GET", "/api/cluster/summary")).body;
    expect(down.machines).toMatchObject({ ready: 1, down: 1 });
    expect(down.attention[0]).toMatchObject({ kind: "machines", machines: [{ name: "m2", status: "unreachable" }] });
  });

  it("lists machines whose probe failed, not those whose probe is still running", async () => {
    const c = testCluster();
    const attention = async () => (await c.api("alice", "GET", "/api/cluster/summary")).body;
    let answer = () => {};
    const probe = c.executor.probe.bind(c.executor);
    c.executor.probe = async (target) => (await new Promise<void>((resolve) => (answer = resolve)), probe(target));
    const adding = c.api("admin", "POST", "/api/admin/machines", { name: "ghost" });
    await vi.waitFor(() => expect(c.slaim.store.getMachine("ghost")).toBeTruthy());
    expect(await attention()).toMatchObject({ attention: [], machines: { total: 1, down: 0 } });

    await vi.waitFor(() => (answer(), expect(c.slaim.store.getMachine("ghost")!.error).not.toBeNull()));
    await adding;
    expect(await attention()).toMatchObject({
      attention: [{ kind: "machines", machines: [{ name: "ghost", status: "unprobed", error: "cannot reach ghost", lastSeen: null }] }],
      machines: { total: 1, ready: 0, down: 1 },
    });
  });

  it("lists a job for the wait it was reported for, not for a later, short one", async () => {
    const c = testCluster({ monitor: { longWaitMinutes: 0.0001 } });
    const waiting = async () => (await c.api("alice", "GET", "/api/cluster/summary")).body.attention.filter((a: { kind: string }) => a.kind === "waiting");
    await c.addMachine("m1", { cores: 4 });
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    await c.api("alice", "POST", "/api/jobs", job(2, { resources: { cores: 4, memoryMb: 1000 } }));
    c.enqueue(1, "m1");
    await new Promise((r) => setTimeout(r, 20));
    await c.tick();
    expect(await waiting()).toMatchObject([{ jobId: 1, waiting: 2, taskResources: { min: { cores: 4 }, max: { cores: 4 } } }]);

    // One task runs and finishes; the other has only just begun to wait again.
    c.slaim.store.setParam("monitor", { longWaitMinutes: 60 });
    await c.api("admin", "POST", "/api/admin/machines/m1/drain", { draining: false });
    await c.tick();
    expect(await waiting()).toEqual([]); // something runs
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    expect(c.slaim.store.getJobSummary(1)).toMatchObject({ state: "pending", taskCounts: { succeeded: 1, pending: 1 } });
    expect(await waiting()).toEqual([]);

    // Reported again for the new wait, it is listed again.
    await new Promise((r) => setTimeout(r, 20));
    expect(c.slaim.store.takeLongWaitingJobs(5)).toEqual([1]);
    expect(await waiting()).toMatchObject([{ jobId: 1, waiting: 1 }]);
  });

  it("takes a start as the end of the wait a job was reported for, and a lost task's new place in a queue as the beginning of the next", async () => {
    const c = testCluster({ monitor: { longWaitMinutes: 0.0001, unreachableAfterPolls: 1 } });
    const waiting = async () => (await c.api("alice", "GET", "/api/cluster/summary")).body.attention.filter((a: { kind: string }) => a.kind === "waiting");
    await c.addMachine("m1", { cores: 4 });
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1");
    await new Promise((r) => setTimeout(r, 20));
    await c.tick();
    expect(await waiting()).toHaveLength(1);

    c.slaim.store.setParam("monitor", { longWaitMinutes: 60, unreachableAfterPolls: 1 });
    await c.api("admin", "POST", "/api/admin/machines/m1/drain", { draining: false });
    await c.tick();
    expect(c.slaim.store.getTask(1)!.state).toBe("running");
    expect(await waiting()).toEqual([]);
    c.executor.workers.get("m1")!.reachable = false;
    await c.tick();
    expect(c.slaim.store.getTask(1)).toMatchObject({ state: "queued", placedAt: null });
    expect(await waiting()).toEqual([]);

    // Back in a queue: the next report, and the time waited, count from then.
    c.enqueue(1, "m1");
    const enqueuedAt = c.slaim.store.getTask(1)!.enqueuedAt!;
    expect(c.slaim.store.takeLongWaitingJobs(60_000)).toEqual([]);
    await new Promise((r) => setTimeout(r, 20));
    expect(c.slaim.store.takeLongWaitingJobs(5)).toEqual([1]);
    expect(await waiting()).toMatchObject([{ jobId: 1, since: enqueuedAt }]);
  });

  it("samples use every few minutes, serves it and forgets old samples", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 4 });
    await c.api("alice", "POST", "/api/jobs", job(6));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    const store = c.slaim.store;
    const t0 = Date.now() - USAGE_KEEP_MS - 2 * USAGE_SAMPLE_MS;
    store.sampleUsage([], t0);
    store.sampleUsage([], t0 + 1000); // too soon: skipped
    store.sampleUsage([], t0 + USAGE_SAMPLE_MS);
    expect(store.usageHistory(0)).toHaveLength(2);

    store.sampleUsage([]);
    const history = store.usageHistory(0);
    expect(history).toHaveLength(1); // the two old ones are gone
    expect(history[0]).toMatchObject({ running: 4, waiting: 2, cores: { alice: 4 } });

    const served = await c.api("alice", "GET", "/api/cluster/history?hours=1");
    expect(served.body).toEqual(history);
    expect((await c.api("alice", "GET", "/api/cluster/history?hours=1000")).status).toBe(400);
  });

  it("samples each machine with the cluster and serves what it held and measured, for all or for one", async () => {
    const c = testCluster();
    const store = c.slaim.store;
    await c.addMachine("m1", { cores: 4, memoryMb: 16_000 });
    await c.addMachine("m2", { cores: 8, memoryMb: 32_000 });
    Object.assign(c.executor.workers.get("m1")!, { load1: 3.456, freeMemoryMb: 6000.4 });
    await c.api("alice", "POST", "/api/jobs", job(3));
    c.enqueue(1, "m1");
    await c.tick();
    const now = Date.now();
    const sample = (at: number) => store.sampleUsage(machineUse(store), at);
    sample(now - USAGE_KEEP_MS - 3 * USAGE_SAMPLE_MS);
    sample(now - 2 * USAGE_SAMPLE_MS);
    expect(store.machineHistory(0).at).toEqual([now - 2 * USAGE_SAMPLE_MS]); // the old one went with the cluster's

    // m2 stops answering: what it measured last is not recorded as its use then.
    c.executor.workers.get("m2")!.reachable = false;
    await c.tick();
    await c.tick();
    expect(store.getMachine("m2")!.status).toBe("unreachable");
    sample(now - USAGE_SAMPLE_MS);
    await c.addMachine("m3");
    sample(now);

    const at = [now - 2 * USAGE_SAMPLE_MS, now - USAGE_SAMPLE_MS, now];
    const history = (await c.api("alice", "GET", "/api/machines/history?hours=1")).body;
    expect(history.at).toEqual(at);
    expect(history.machines.m1).toEqual({ usedCores: [3, 3, 3], scheduledMemoryMb: [3000, 3000, 3000], load1: [3.46, 3.46, 3.46], memoryInUseMb: [10_000, 10_000, 10_000] });
    expect(history.machines.m2).toEqual({ usedCores: [0, 0, 0], scheduledMemoryMb: [0, 0, 0], load1: [0, null, null], memoryInUseMb: [0, null, null] });
    expect(history.machines.m3.usedCores).toEqual([null, null, 0]); // not there yet

    const one = await c.api("alice", "GET", "/api/machines/history?machine=m3");
    expect(one.body).toEqual({ at: [now], machines: { m3: { usedCores: [0], scheduledMemoryMb: [0], load1: [0], memoryInUseMb: [0] } } });
    expect((await c.api("alice", "GET", "/api/machines/history?machine=m9")).status).toBe(404);
    expect((await c.api("alice", "GET", "/api/machines/history?hours=1000")).status).toBe(400);

    // A machine's samples go with it: one registered later under its name starts without any.
    await c.api("admin", "POST", "/api/admin/machines/m3/drain", { draining: true });
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m3")).status).toBe(200);
    await c.addMachine("m3");
    expect(store.machineHistory(0, store.getMachine("m3")!.id)).toEqual({ at: [], machines: {} });
    expect(store.usageHistory(0)).toHaveLength(3);
  });

  it("records no measurement of a machine that is not polled since its SSH settings changed and the probe failed", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    Object.assign(c.executor.workers.get("m1")!, { load1: 3, freeMemoryMb: 100 });
    await c.tick();
    expect(machineUse(c.slaim.store)).toMatchObject([{ load1: 3, memoryInUseMb: expect.any(Number) }]);
    c.executor.workers.get("m1")!.reachable = false;
    expect((await c.api("admin", "POST", "/api/admin/machines/m1/ssh", { sshUser: "other" })).body).toMatchObject({ status: "unprobed", load1: 3, freeMemoryMb: 100 });
    expect(machineUse(c.slaim.store)).toMatchObject([{ load1: null, memoryInUseMb: null }]);
  });
});

/** A job of alice's; its tasks declare 1 core and 100 MB unless they say otherwise. */
function newJob(tasks: (Pick<NewTask, "command" | "fingerprint"> & Partial<NewTask>)[]): NewJob {
  return {
    user: "alice", name: "j", intent: "test", os: null, arch: null, labels: [], token: "t", held: false,
    tasks: tasks.map((t) => ({ env: {}, cores: 1, memoryMb: 100, gpus: 0, diskMb: 0, ...t })),
  };
}
