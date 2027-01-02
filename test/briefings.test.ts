/** The records as models may ask about them, and the briefings that a small model writes from them. */
import { describe, expect, it, vi } from "vitest";
import { Briefer, type BriefingRunner } from "../src/policy/briefer.ts";
import { Records } from "../src/policy/records.ts";
import { INTERRUPTED, TURNED_OFF } from "../src/policy/run.ts";
import { agentTools, concernedWith, snapshot } from "../src/policy/tools.ts";
import { addModel, anySize, newJob, startOn, testCluster, turnAgent, type TestCluster } from "./helpers.ts";
import { call, say, scripted, type Answer } from "./model.ts";

const never = new AbortController().signal;
/** Each task runs `./sim`, its size in a variable. */
const sized = (...sizes: number[]) =>
  newJob(0, { tasks: sizes.map((n) => ({ command: "./sim", fingerprint: "./sim", env: { SIZE: String(n) }, cores: 1, memoryMb: 1000, gpus: 0, diskMb: 0 })) });
const tasksOf = (c: TestCluster, jobId: number) => c.slaim.store.listTasks({ jobId, limit: 100, order: "index" });
/** Of job 1's tasks these ran on m1 and used so much. */
function ran(c: TestCluster, peaks: Record<number, number>, jobId = 1): void {
  const { store } = c.slaim;
  for (const [idx, mb] of Object.entries(peaks)) {
    const task = tasksOf(c, jobId)[Number(idx)]!;
    startOn(store, task, "m1");
    store.confirmTaskStart(task.id);
    store.recordTaskPeak(task.id, mb);
    store.finishTask(task.id, 0);
  }
}
/** A task is stopped for its memory. */
function stopped(c: TestCluster, idx: number, memoryMb: number, jobId = 1): void {
  const task = tasksOf(c, jobId)[idx]!;
  startOn(c.slaim.store, task, "m1");
  c.slaim.store.confirmTaskStart(task.id);
  c.slaim.store.loseTask({ id: task.id, attempt: task.attempt }, "memory_limit", { kill: false, memoryMb });
}
const ESTIMATE = "SELECT idx, 'size ' || (env->>'SIZE') AS kind, 100.5 * (env->>'SIZE') AS memoryMb, 'growth' AS basis FROM pool";
const write = (estimate = ESTIMATE, notes: { kind: string; text: string }[] = []): Answer => call(["write_briefing", { estimate, notes }]);
/** A head whose agent does nothing, and whose small model gives these answers. */
const withBriefer = (...answers: (Answer | Error)[]) => {
  const small = scripted(...answers);
  const own = scripted(...Array.from({ length: 50 }, () => say("Nothing to do.")));
  const asked: [string | undefined, boolean | undefined][] = [];
  const c = testCluster({ agentModel: (settings, use) => (asked.push([settings.model, use?.briefing]), use?.briefing ? small : own) });
  return { c, small, own, asked };
};
/** What happens in the millisecond in which a briefing begins counts as unknown to it: so not in the same. */
const later = () => new Promise((r) => setTimeout(r, 5));
const brief = async (c: TestCluster) => {
  await later();
  c.slaim.briefer.look();
  await c.slaim.briefer.idle();
  await later();
};
const tools = (c: TestCluster) => {
  const { store } = c.slaim;
  const runId = store.startAgentRun({ eventIds: [], provider: "p", model: "m", instructions: "", prompt: "" });
  const all = agentTools(store, runId, (x) => x, never, concernedWith(), { emit: () => {}, queuesChanged: () => {}, killsWaiting: () => {} });
  return async (name: keyof typeof all, input: object): Promise<any> => (all[name].execute as any)(input, { toolCallId: "t", messages: [], context: {} });
};
/** What the agent was told of briefings, the last first. */
const briefed = async (c: TestCluster) => {
  await c.slaim.policy.idle();
  return c.slaim.store.listAgentRuns({ limit: 50 }).flatMap((r) => r.events).filter((e) => e.type === "tasks_briefed");
};

describe("the records", () => {
  it("show the waiting tasks, what came back and why, and the attempts that are over", async () => {
    const c = testCluster();
    const { store } = c.slaim;
    store.createJob(sized(1, 2, 3, 4));
    store.createJob(sized(9));
    ran(c, { 0: 120 });
    stopped(c, 1, 250);
    const records = new Records(store.path);
    const ask = async (sql: string, jobId?: number) => (await records.query(sql, { jobId, signal: never })).rows;
    expect(await ask("SELECT job, idx, attempt, env->>'SIZE' AS size, timesRun, cameBackFor, cameBackFrom, usedThenMb, kind, needsMemoryMb FROM pool ORDER BY job, idx")).toEqual([
      { job: 1, idx: 1, attempt: 1, size: "2", timesRun: 1, cameBackFor: "memory_limit", cameBackFrom: "m1", usedThenMb: 250, kind: null, needsMemoryMb: null },
      ...[[1, 2, "3"], [1, 3, "4"], [2, 0, "9"]].map(([job, idx, size]) => ({ job, idx, attempt: 0, size, timesRun: 0, cameBackFor: null, cameBackFrom: null, usedThenMb: null, kind: null, needsMemoryMb: null })),
    ]);
    expect(await ask("SELECT job, idx FROM pool", 2)).toEqual([{ job: 2, idx: 0 }]);
    expect(await ask("SELECT idx, machine, outcome, peakMemoryMb FROM runs ORDER BY idx", 2)).toEqual([
      { idx: 0, machine: "m1", outcome: "succeeded", peakMemoryMb: 120 },
      { idx: 1, machine: "m1", outcome: "memory_limit", peakMemoryMb: 250 },
    ]);
  });

  it("answer one question at a time, and go on after one that failed or was stopped", async () => {
    const c = testCluster();
    c.slaim.store.createJob(sized(1));
    const stop = new AbortController();
    const order: string[] = [];
    const [briefing, agent] = [new Records(c.slaim.store.path), new Records(c.slaim.store.path)];
    const ask = (name: string, sql: string, signal = never, records = briefing) =>
      records.query(sql, { signal }).then(() => order.push(name), (e) => order.push(`${name}: ${e === "enough" ? e : "wrong"}`));
    // What another run asks does not wait for it.
    const other = ask("of another run", "SELECT 1", never, agent).then(() => stop.abort("enough"));
    await Promise.all([other, ask("endless", "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n", stop.signal), ask("bad", "no SQL"), ask("good", "SELECT 1")]);
    expect(order).toEqual(["of another run", "endless: enough", "bad: wrong", "good"]);
  });

  it("show also what did not get as far as to run", async () => {
    const c = testCluster();
    const { store } = c.slaim;
    store.createJob(sized(1));
    const [task] = tasksOf(c, 1);
    startOn(store, task!, "m1");
    store.loseTask({ id: task!.id, attempt: 0 }, "start_failed", { kill: false });
    startOn(store, tasksOf(c, 1)[0]!, "m1");
    store.failUnstarted({ id: task!.id, attempt: 1 }, "no input file in.txt");
    expect((await new Records(store.path).query("SELECT attempt, outcome, minutes, error FROM runs ORDER BY attempt", { signal: never })).rows).toEqual([
      { attempt: 0, outcome: "start_failed", minutes: null, error: null },
      { attempt: 1, outcome: "input_missing", minutes: null, error: "no input file in.txt" },
    ]);
  });

  it("find no tasks of another job, also by a condition that is no single one", async () => {
    const c = testCluster();
    c.slaim.store.createJob(sized(1, 2));
    c.slaim.store.createJob(sized(1, 2, 3, 4));
    const records = new Records(c.slaim.store.path);
    expect(await records.matching([{ jobId: 1, where: "idx = 1) OR (idx = 3" }, { jobId: 2, where: "idx = 3" }], never)).toEqual([[1], [3]]);
  });

  it("show how long Slurm was asked for, also once the task is back", async () => {
    const c = testCluster();
    const { store } = c.slaim;
    store.createJob(sized(1, 2));
    const [task] = tasksOf(c, 1);
    for (const askedMinutes of [60, 180]) {
      store.enqueue({ machine: "m1", jobId: 1, count: 1, indices: [0], fit: anySize });
      store.startTask(task!.id, true);
      store.recordHandOver(task!.id, { askedMinutes, expectedWaitMs: null });
      store.recordSlurmStart(task!.id, Date.now());
      store.loseTask({ id: task!.id, attempt: store.getTask(task!.id)!.attempt }, "time_limit", { kill: false });
    }
    const ask = async (sql: string) => (await new Records(store.path).query(sql, { signal: never })).rows;
    expect(await ask("SELECT cameBackFor, askedThenMinutes FROM pool ORDER BY idx")).toEqual([{ cameBackFor: "time_limit", askedThenMinutes: 180 }, { cameBackFor: null, askedThenMinutes: null }]);
    expect(await ask("SELECT attempt, outcome, askedMinutes FROM runs ORDER BY attempt")).toEqual([60, 180].map((askedMinutes, attempt) => ({ attempt, outcome: "time_limit", askedMinutes })));
  });

  it("show nothing else of the database, whatever is asked, and change nothing", async () => {
    const c = testCluster();
    const { store } = c.slaim;
    store.createJob(newJob(2, { token: "slaim_job_secret" }));
    store.setParam("agentModels", { lastId: 1, models: [{ id: 1, provider: "openai", apiKey: "sk-secret" }] });
    const records = new Records(store.path);
    for (const sql of [
      "SELECT token FROM main.jobs",
      "SELECT value FROM params",
      "SELECT * FROM main.params",
      "SELECT count(*) FROM main.params",
      "SELECT count(*) FROM sqlite_master",
      "SELECT count(*) FROM sqlite_schema",
      "SELECT count(*) FROM SQLITE_SCHEMA",
      "SELECT count(*) FROM main.PARAMS",
      "SELECT hash FROM tokens",
      "SELECT text FROM messages",
      "SELECT (SELECT group_concat(value) FROM params) AS x FROM pool",
      "SELECT sql FROM sqlite_master",
      "SELECT * FROM pragma_table_info('jobs')",
      "PRAGMA writable_schema = ON",
      `ATTACH '${store.path}' AS other`,
      "UPDATE main.tasks SET state = 'cancelled'",
      "DELETE FROM pool",
      "CREATE TEMP VIEW all_params AS SELECT * FROM main.params",
      "SELECT load_extension('x')",
      "COMMIT",
      "no SQL",
    ]) await expect(records.query(sql, { signal: never }), sql).rejects.toThrow(/prohibited|not authorized|no such|cannot modify|syntax error/);
    // Of several statements the first is run.
    expect((await records.query("SELECT 1 AS one; DELETE FROM main.tasks", { signal: never })).rows).toEqual([{ one: 1 }]);
    expect(store.getJobSummary(1)!.taskCounts).toEqual({ queued: 2 });
  });

  it("are shown in part if they are long, and a question that takes too long is stopped", async () => {
    const c = testCluster();
    c.slaim.store.createJob(newJob(0, { tasks: Array.from({ length: 200 }, (_, i) => ({ command: `./x ${"y".repeat(i === 0 ? 50_000 : 10)}`, fingerprint: "./x", env: {}, cores: 1, memoryMb: 1, gpus: 0, diskMb: 0 })) }));
    const records = new Records(c.slaim.store.path);
    const all = await records.query("SELECT idx FROM pool", { signal: never });
    expect([all.rows.length, all.total]).toEqual([60, 200]);
    const long = await records.query("SELECT command FROM pool ORDER BY idx LIMIT 2", { signal: never });
    expect((long.rows[0]!.command as string).length).toBeLessThan(5000);
    expect(long.rows[1]).toEqual({ command: "./x yyyyyyyyyy" });
    const broad = await records.query(`SELECT ${Array.from({ length: 300 }, (_, i) => `command AS c${i}`).join(", ")} FROM pool ORDER BY idx`, { signal: never });
    expect([broad.rows.length, broad.total, JSON.stringify(broad.rows).length < 20_000]).toEqual([1, 200, true]);
    expect((await records.query("SELECT zeroblob(50000000) AS x", { signal: never })).rows).toEqual([{ x: "(50000000 bytes)" }]);
    // Of an estimate only its columns go back to the head, and of those the beginning.
    const wide = await records.estimate(1, "SELECT pool.*, command AS kind, 1 AS memoryMb, 'nothing' AS basis FROM pool", never);
    expect([wide.length, wide[0]!.kind.length]).toEqual([200, 100]);
    await expect(records.estimate(1, "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT 1000000) SELECT i AS idx, hex(zeroblob(90)) AS kind, 1 AS memoryMb, hex(zeroblob(90)) AS basis FROM n", never)).rejects.toThrow("the answer is too long");
    // Without end: only killing its process stops it.
    const stop = new AbortController();
    setTimeout(() => stop.abort("enough"), 300);
    await expect(records.query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n", { signal: stop.signal })).rejects.toBe("enough");
  });

  it("give an estimate for each waiting task, or say what is wrong with it", async () => {
    const c = testCluster();
    c.slaim.store.createJob(sized(1, 2, 3));
    c.slaim.store.createJob(sized(1));
    const records = new Records(c.slaim.store.path);
    const estimate = (sql: string) => records.estimate(1, sql, never);
    expect(await estimate(ESTIMATE)).toEqual([1, 2, 3].map((n, i) => ({ taskId: i + 1, attempt: 0, kind: `size ${n}`, memoryMb: Math.ceil(100.5 * n), basis: "growth" })));
    await expect(estimate("SELECT idx, 'a' AS kind, 1 AS memoryMb FROM pool")).rejects.toThrow("it has no column basis");
    await expect(estimate(`${ESTIMATE} WHERE idx > 0`)).rejects.toThrow("1 waiting tasks have no row, e.g. idx 0");
    await expect(estimate(`${ESTIMATE} UNION ALL ${ESTIMATE} WHERE idx = 1`)).rejects.toThrow("1 rows are for a task that has another one");
    await expect(estimate("SELECT idx, 'a' AS kind, nullif(idx, 1) AS memoryMb, '' AS basis FROM pool")).rejects.toThrow("1 rows have a memoryMb that is neither null nor a number above 0, e.g. idx 0");
  });

  it("are summed up for a job's waiting tasks, whatever they are", async () => {
    const c = testCluster();
    const { store } = c.slaim;
    store.createJob(sized(1, 2, 3, 4, 5));
    ran(c, { 0: 120 });
    stopped(c, 1, 250);
    const failing = tasksOf(c, 1)[2]!;
    startOn(store, failing, "m2");
    store.confirmTaskStart(failing.id);
    store.finishTask(failing.id, 3, { stderrTail: "x\nno | disk\n" });
    const text = await new Records(store.path).summary(1, never);
    expect(text).toContain("3 tasks of job 1 wait, 2 of them never ran. They have one and the same command, and each asks for 1 cores and 0 GPUs.");
    expect(text).toContain("| SIZE | 3 | 1 | 2 (1), 4 (1), 5 (1) |");
    expect(text).toMatch(/\| memory_limit \| m1 \| 1 \| 250 \|/);
    expect(text).toMatch(/\| m1 \| (succeeded 1, memory_limit 1|memory_limit 1, succeeded 1) \|/);
    expect(text).toContain("| no \\| disk | 3 | 1 | m2 |");
    expect(text).toContain("| 1 | 2 | 1 | memory_limit | 250 |");
  });
});

describe("a briefing", () => {
  it("is written by the small model from the records, and is stored with each task; the agent is told", async () => {
    const { c, small, asked } = withBriefer(
      call(["query", { sql: "SELECT idx, peakMemoryMb FROM runs" }], ["query", { sql: "SELECT token FROM main.jobs" }]),
      write("SELECT idx FROM pool"),
      write(ESTIMATE, [{ kind: "size 3", text: "Was stopped for memory on m1." }]),
    );
    await addModel(c);
    const { store } = c.slaim;
    store.createJob({ ...sized(1, 2, 3), intent: "the large ones first" });
    ran(c, { 0: 120 });
    stopped(c, 2, 250);
    await brief(c);

    expect(asked).toContainEqual(["gpt-6-luna", true]);
    const first = small.doGenerateCalls[0]!.prompt;
    const text = JSON.stringify(first);
    for (const part of ["2 tasks of job 1 wait, 1 of them never ran", "the large ones first", "| memory_limit | m1 |"]) expect(text, part).toContain(part);
    const results = JSON.stringify(small.doGenerateCalls[1]!.prompt.at(-1));
    expect(results).toContain('"peakMemoryMb":120');
    expect(results).toContain("access to jobs.token is prohibited");
    expect(JSON.stringify(small.doGenerateCalls[2]!.prompt.at(-1))).toContain("nothing was written, as the estimate cannot be used: it has no column kind, memoryMb, basis");

    const [run] = store.listAgentRuns({ limit: 10 }).filter((r) => r.briefs === 1);
    expect(run).toMatchObject({ briefs: 1, attempt: 1, model: "gpt-6-luna", error: null, events: [], changes: [], summary: "A briefing on 2 waiting tasks of 2 kinds, with 1 note." });
    expect(store.getAgentRun(run!.id)!.steps).toHaveLength(3);
    const { at } = store.getBriefing(1)!;
    expect(at).toBeLessThan(run!.startedAt);
    expect(store.getBriefing(1)).toEqual({ runId: run!.id, at, estimate: ESTIMATE, notes: [{ kind: "size 3", text: "Was stopped for memory on m1." }] });
    const waiting = [
      { kind: "size 2", tasks: 1, cameBack: {}, memoryMb: { lowest: 201, median: 201, highest: 201 }, withoutEstimate: 0 },
      { kind: "size 3", tasks: 1, cameBack: { memory_limit: 1 }, memoryMb: { lowest: 302, median: 302, highest: 302 }, withoutEstimate: 0 },
    ];
    expect(store.waitingByKind(1)).toEqual(waiting);
    expect(await briefed(c)).toEqual([{ type: "tasks_briefed", jobId: 1, tasks: 2 }]);
    expect((await c.api("bob", "GET", "/api/jobs/1/briefing")).body).toEqual({ briefing: { runId: run!.id, at, notes: [{ kind: "size 3", text: "Was stopped for memory on m1." }] }, waiting });
    expect((await c.api("bob", "GET", "/api/jobs/9/briefing")).status).toBe(404);
    expect((await c.api("bob", "GET", "/api/agent/runs?job=1")).body.map((r: any) => r.id)).toContain(run!.id);
    expect((await c.api("bob", "GET", "/api/agent/runs?user=alice")).body.map((r: any) => r.id)).toContain(run!.id);
  });

  it("is what the agent goes by: it sees the kinds, and each task is booked its own estimate", async () => {
    const { c } = withBriefer(write(ESTIMATE, [{ kind: "all", text: "Memory grows with SIZE." }]));
    await addModel(c);
    await c.addMachine("m1", { cores: 8, memoryMb: 1_000_000 });
    const { store } = c.slaim;
    store.createJob(sized(1, 20, 20, 3));
    await brief(c);
    store.createJob(sized(7));
    stopped(c, 3, 400);

    const jobs = JSON.parse(JSON.stringify(snapshot(store, (x) => x).activeJobs)) as any[];
    expect(jobs.find((j) => j.id === 1).waiting).toEqual({
      briefedAt: expect.any(String),
      notes: [{ kind: "all", text: "Memory grows with SIZE." }],
      kinds: [{ kind: "size 20", tasks: 2, needMb: 2010 }, { kind: "size 1", tasks: 1, needMb: 101 }],
      // It came back since: what was written does not hold for it any more.
      notBriefed: { tasks: 1, cameBack: { memory_limit: 1 } },
    });
    expect(jobs.find((j) => j.id === 2).waiting).toEqual({ notBriefed: { tasks: 1 } });

    const enqueue = async (...entries: object[]) => tools(c)("enqueue", { entries: entries.map((e) => ({ machine: "m1", jobId: 1, count: 100, ...e })), reason: "a test" });
    const result = await enqueue({ where: "kind = 'size 20'", count: 1 }, { where: "timesRun > 0", memoryMb: 900 }, {}, { jobId: 2, where: "env->>'SIZE' = '7' -- all" });
    expect(result.results.map((r: any) => r.tasks)).toEqual([1, 1, 2, 1]);
    expect([...tasksOf(c, 1), ...tasksOf(c, 2)].map((t) => t.bookedMemoryMb)).toEqual([101, 2010, 2010, 900, 1000]);
    expect(await enqueue({ where: "no such column" })).toMatchObject({ ok: false, error: expect.stringMatching(/^nothing was put in a queue, as a condition \(where\) cannot be used: /) });
    expect(await tools(c)("query", { sql: "SELECT count(*) AS n FROM pool" })).toEqual({ rows: [{ n: 0 }], total: 1 });
  });

  it("is used in the order of the agent's calls, also when it asks for several things at once", async () => {
    const enqueue = (jobId: number, where: string): [string, object] => ["enqueue", { entries: [{ machine: "m1", jobId, count: 9, where }], reason: "a test" }];
    const model = scripted(call(enqueue(1, "idx = 0"), enqueue(2, "true"), ["reorder", { jobId: 2, to: "front", reason: "a test" }], enqueue(1, "no such"), ["query", { sql: "SELECT idx FROM pool" }]), say("Done."));
    const c = testCluster({ model });
    await c.addMachine("m1");
    const { store } = c.slaim;
    store.updateMachine("m1", { draining: true });
    store.createJob(sized(1, 2));
    store.createJob(sized(3));
    c.slaim.policy.emit({ type: "job_waiting_long", jobId: 1 });
    await c.slaim.policy.idle();
    const calls = store.getAgentRun(1)!.steps[0]!.toolCalls as { tool: string; result?: any }[];
    expect(calls.map((t) => t.tool)).toEqual(["enqueue", "enqueue", "reorder", "enqueue", "query"]);
    expect(JSON.stringify(calls[3])).toContain("nothing was put in a queue, as a condition (where) cannot be used");
    expect(JSON.stringify(calls[4])).toMatch(/"idx":1\}\]/);
    expect(store.queueOrder("m1", 10).runs.map((r) => r.jobId)).toEqual([2, 1]);
  });

  it("does not put a task where its estimate does not fit, and says how many", async () => {
    const { c } = withBriefer(write());
    await addModel(c);
    await c.addMachine("m1", { memoryMb: 4000 });
    c.slaim.store.createJob(sized(1, 90));
    await brief(c);
    const { results } = await tools(c)("enqueue", { entries: [{ machine: "m1", jobId: 1, count: 10 }], reason: "a test" });
    expect(results[0]).toMatchObject({ tasks: 1, tooLarge: 1 });
    expect(tasksOf(c, 1).map((t) => t.state)).toEqual(["pending", "queued"]);
  });

  it("may leave open what a task needs: then what it declares is booked", async () => {
    const { c } = withBriefer(write("SELECT idx, iif(env->>'SIZE' = '1', 'new', 'large') AS kind, iif(idx > 1, 100 * (env->>'SIZE'), NULL) AS memoryMb, 'nothing' AS basis FROM pool"));
    await addModel(c);
    await c.addMachine("m1");
    const { store } = c.slaim;
    store.createJob(sized(1, 20, 30, 40));
    await brief(c);
    expect(store.waitingByKind(1).map((k) => [k.kind, k.memoryMb])).toEqual([["large", { lowest: 3000, median: 3000, highest: 4000 }], ["new", null]]);
    // Of the large ones one is not known either.
    expect((JSON.parse(JSON.stringify(snapshot(store, (x) => x).activeJobs)) as any[])[0].waiting.kinds).toEqual([
      { kind: "large", tasks: 3, needMb: { lowest: 3000, median: 3000, highest: 4000 }, withoutNeedMb: 1 },
      { kind: "new", tasks: 1 },
    ]);
    await tools(c)("enqueue", { entries: [{ machine: "m1", jobId: 1, count: 10 }], reason: "a test" });
    expect(tasksOf(c, 1).map((t) => t.bookedMemoryMb)).toEqual([1000, 1000, 3000, 4000]);
  });

  it("is renewed once something has happened that it does not know of, with what the last one said", async () => {
    const { c, small } = withBriefer(write(ESTIMATE, [{ kind: "all", text: "the first" }]), write(ESTIMATE, [{ kind: "all", text: "the second" }]), write());
    await addModel(c);
    const { store } = c.slaim;
    c.slaim.settings.get = ((get) => (section: any) => (section === "agent" ? { ...(get(section) as object), wakeMinutes: 0 } : get(section)))(c.slaim.settings.get.bind(c.slaim.settings)) as typeof c.slaim.settings.get;
    store.createJob(sized(1, 2, 3));
    await brief(c);
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(1);
    ran(c, { 0: 120 });
    await brief(c);
    expect(store.getBriefing(1)!.notes).toEqual([{ kind: "all", text: "the second" }]);
    expect(JSON.stringify(small.doGenerateCalls[1]!.prompt)).toContain("- all: the first");
    // Nothing that had no briefing got one.
    expect(await briefed(c)).toEqual([{ type: "tasks_briefed", jobId: 1, tasks: 3 }]);
    // A user says something, and the agent too, which is no news.
    store.addMessage(1, { author: null, text: "They wait." });
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(2);
    store.addMessage(1, { author: "alice", text: "size 3 is not needed" });
    await brief(c);
    expect(JSON.stringify(small.doGenerateCalls[2]!.prompt)).toContain("size 3 is not needed");
    store.addMessage(1, { author: "alice", text: "nor are the others" });
    store.cancelJob(1);
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(3);
  });

  it("is renewed for tasks that came back while it was written, and the agent hears when an estimate was open and no longer is", async () => {
    const open = ESTIMATE.replace("100.5 * (env->>'SIZE')", "NULL");
    const { c, small } = withBriefer(call(["query", { sql: "SELECT 1" }]), call(["write_briefing", { estimate: open, notes: [] }], ["write_briefing", { estimate: open, notes: [] }]), write(), write(ESTIMATE.replace("100.5", "50")), write());
    await addModel(c);
    const { store } = c.slaim;
    c.slaim.settings.get = ((get) => (section: any) => (section === "agent" ? { ...(get(section) as object), wakeMinutes: 0 } : get(section)))(c.slaim.settings.get.bind(c.slaim.settings)) as typeof c.slaim.settings.get;
    store.createJob(sized(1, 2));
    c.slaim.briefer.look();
    await vi.waitFor(() => expect(small.doGenerateCalls.length).toBeGreaterThan(0));
    stopped(c, 1, 250);
    await c.slaim.briefer.idle();
    await later();
    const runs = store.listAgentRuns({ limit: 10 }).filter((r) => r.briefs === 1);
    expect(runs).toHaveLength(2);
    // Of two at once one counts.
    expect(JSON.stringify(store.getAgentRun(runs[1]!.id)!.steps).match(/is written already/g)).toHaveLength(1);
    expect(store.waitingByKind(1).map((k) => k.memoryMb?.median)).toEqual([101, 201]);
    // The agent hears of a lower estimate too, but not if nothing is different.
    for (const text of ["a", "b"]) {
      store.addMessage(1, { author: "alice", text });
      await brief(c);
    }
    expect(await briefed(c)).toEqual([2, 2, 1].map((tasks) => ({ type: "tasks_briefed", jobId: 1, tasks })));
  });

  it("goes by what users said: its owner in sessions that count now, and the admins; and is renewed when that changes", async () => {
    const { c, small } = withBriefer(write(), write(), write(), write());
    await addModel(c);
    const { store } = c.slaim;
    c.slaim.settings.get = ((get) => (section: any) => (section === "agent" ? { ...(get(section) as object), wakeMinutes: 0 } : get(section)))(c.slaim.settings.get.bind(c.slaim.settings)) as typeof c.slaim.settings.get;
    const starts = (user: string, text: string) => store.startSession(user, { text, token: null }).sessionId;
    store.resolveSession(starts("alice", "what runs now?"), "done", "Nothing.", 1);
    const lasting = starts("Alice", "version 5 needs a third less");
    store.resolveSession(lasting, "lasting", "The briefings go by it.", 1);
    starts("bob", "mine need more");
    store.setGlobalNote("All simulators need less at night.");
    store.createJob({ ...sized(1), intent: "small ones" });
    const prompt = (n: number) => (small.doGenerateCalls[n]!.prompt[1] as any).content[0].text as string;
    await brief(c);
    for (const part of ["small ones", "version 5 needs a third less", "All simulators need less at night."]) expect(prompt(0), part).toContain(part);
    for (const part of ["what runs now?", "mine need more"]) expect(prompt(0), part).not.toContain(part);

    store.addMessage(lasting, { author: "alice", text: "no, a quarter" });
    await brief(c);
    expect(prompt(1)).toContain("no, a quarter");
    starts("bob", "and more");
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(2);
    store.endSession(lasting, "withdrawn", "by its user");
    const open = starts("alice", "version 6 needs more");
    await brief(c);
    expect(prompt(2)).not.toContain("a third less");
    expect(prompt(2)).toContain("version 6 needs more");
    store.resolveSession(open, "declined", "It is not known yet.", 1);
    await brief(c);
    expect(prompt(3)).not.toContain("version 6 needs more");
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(4);
  });

  it("is renewed once a task came back from a machine, also if it is placed again by then", async () => {
    const { c, small } = withBriefer(write(), write());
    await addModel(c);
    const { store } = c.slaim;
    c.slaim.settings.get = ((get) => (section: any) => (section === "agent" ? { ...(get(section) as object), wakeMinutes: 0 } : get(section)))(c.slaim.settings.get.bind(c.slaim.settings)) as typeof c.slaim.settings.get;
    store.createJob(sized(1, 2));
    await brief(c);
    const place = () => store.enqueue({ machine: "m1", jobId: 1, count: 1, indices: [0], fit: anySize });
    place();
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(1);
    store.returnTooLarge([tasksOf(c, 1)[0]!.id]);
    place();
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(2);
  });

  it("holds for tasks that came back meanwhile without having run, and not for those that did run", async () => {
    const { store } = testCluster().slaim;
    store.createJob(sized(1, 2, 3));
    const ids = store.listTasks({ jobId: 1, limit: 10, order: "index" }).map((t) => t.id);
    const runId = store.startAgentRun({ eventIds: [], briefs: 1, provider: "p", model: "m", instructions: "", prompt: "" });
    const at = Date.now();
    await later();
    store.enqueue({ machine: "m1", jobId: 1, count: 1, indices: [0], fit: anySize });
    store.returnTooLarge([ids[0]!]);
    startOn(store, store.getTask(ids[1]!)!, "m1");
    store.confirmTaskStart(ids[1]!);
    store.loseTask({ id: ids[1]!, attempt: 0 }, "memory_limit", { kill: false, memoryMb: 9 });
    const tasks = ids.map((taskId) => ({ taskId, attempt: store.getTask(taskId)!.attempt, kind: "a", memoryMb: 7, basis: "" }));
    expect(tasks.map((t) => t.attempt)).toEqual([0, 1, 0]);
    expect(store.addBriefing(1, { runId, at, estimate: "", notes: [], tasks })).toBe(2);
    expect(store.waitingByKind(1).map((k) => [k.kind, k.tasks, k.cameBack])).toEqual([["a", 2, { too_large: 1 }], [null, 1, { memory_limit: 1 }]]);
  });

  it("is tried with the next model if one fails, in the end with the agent's own, and does not count as its failure", async () => {
    const asked: string[] = [];
    const answers: Record<string, (Answer | Error)[]> = { small: [new Error("no such model"), say("Done.")], own: [write()] };
    const models = Object.fromEntries(Object.entries(answers).map(([name, of]) => [name, scripted(...of)]));
    const c = testCluster({ agentModel: (s, use) => (use?.briefing ? models[s.model!]! : scripted(say("Nothing to do."))) });
    await c.slaim.policy.stop();
    await addModel(c, { provider: "openai", apiKey: "sk-test-0123456789", model: "own", briefingModel: "small" });
    c.slaim.store.createJob(sized(1));
    await brief(c);
    asked.push(...c.slaim.store.listAgentRuns({ limit: 10 }).map((r) => `${r.model} ${r.attempt}: ${r.error}`));
    expect(asked).toEqual(["own 2: null", "small 1: no such model"]);
    expect(c.slaim.store.agentFailures(INTERRUPTED, TURNED_OFF)).toBeNull();
  });

  it("waits until the job is started if its owner holds it, and is not written while the agent is off", async () => {
    const { c, small } = withBriefer(write());
    c.slaim.store.createJob({ ...sized(1), held: true });
    await brief(c);
    await addModel(c);
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(0);
    await c.api("alice", "POST", "/api/jobs/1/start");
    await turnAgent(c, false);
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(0);
    await turnAgent(c, true);
    await brief(c);
    expect(c.slaim.store.getBriefing(1)).toBeTruthy();
  });

  it("has an end: a run that writes nothing has failed", async () => {
    const { c } = withBriefer(say("They need 2 GB."), say("They need 2 GB."));
    await addModel(c);
    c.slaim.store.createJob(sized(1));
    await brief(c);
    expect(c.slaim.store.listAgentRuns({ limit: 10 }).filter((r) => r.briefs === 1).map((r) => r.error)).toEqual(Array(2).fill("The model ended without having written anything."));
  });
});

describe("the briefer", () => {
  const run = (calls: string[], name: string, result: boolean | ((signal: AbortSignal) => Promise<boolean>) = true): BriefingRunner => async (jobId, signal) => {
    calls.push(`${name}:${jobId}`);
    return typeof result === "function" ? result(signal) : result;
  };

  it("takes the jobs in turn, those first that had none, and each only after a while", async () => {
    const { store } = testCluster().slaim;
    const calls: string[] = [];
    const briefer = new Briefer(store, () => [run(calls, "a", false), Object.assign(run(calls, "b"), { unusable: true }), run(calls, "c", false)], () => 60_000);
    const all = async () => {
      briefer.look();
      await briefer.idle();
      return calls.splice(0);
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      store.createJob(sized(1));
      store.createJob(sized(1));
      expect(await all()).toEqual(["a:1", "c:1", "a:2", "c:2"]);
      expect(await all()).toEqual([]);
      vi.setSystemTime(Date.now() + 60_000);
      store.createJob(sized(1));
      expect(await all()).toEqual(["a:3", "c:3", "a:1", "c:1", "a:2", "c:2"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on with the next model if one does not answer, and with none of a list that was changed", async () => {
    const { store } = testCluster().slaim;
    store.createJob(sized(1));
    const calls: string[] = [];
    const silent = (signal: AbortSignal) => new Promise<boolean>((resolve) => signal.addEventListener("abort", () => resolve(false)));
    let runners = [run(calls, "silent", silent), run(calls, "next")];
    const briefer = new Briefer(store, () => runners, () => 60_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      briefer.look();
      await vi.advanceTimersByTimeAsync(19 * 60_000);
      expect(calls).toEqual(["silent:1"]);
      await vi.advanceTimersByTimeAsync(60_000);
      await briefer.idle();
      expect(calls.splice(0)).toEqual(["silent:1", "next:1"]);

      let fail = (_: boolean) => {};
      runners = [run(calls, "failing", () => new Promise((resolve) => (fail = resolve))), run(calls, "removed")];
      briefer.settingsChanged();
      briefer.look();
      runners = [run(calls, "new")];
      briefer.settingsChanged();
      fail(false);
      await briefer.idle();
      expect(calls).toEqual(["failing:1", "new:1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops what is being written when the agent is turned off, or with the head", async () => {
    const { store } = testCluster().slaim;
    store.createJob(sized(1));
    const reasons: unknown[] = [];
    const until = (signal: AbortSignal) => new Promise<boolean>((resolve) => signal.addEventListener("abort", () => (reasons.push(signal.reason), resolve(false))));
    let on = true;
    const briefer = new Briefer(store, () => (on ? [run([], "a", until), run([], "b", until)] : []), () => 60_000);
    briefer.look();
    on = false;
    briefer.settingsChanged();
    await briefer.idle();
    on = true;
    briefer.settingsChanged();
    briefer.look();
    await briefer.stop();
    briefer.look();
    expect(reasons).toEqual([TURNED_OFF, INTERRUPTED]);
  });
});
