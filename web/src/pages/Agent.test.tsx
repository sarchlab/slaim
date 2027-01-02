import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { Route } from "wouter";
import type { AgentRun, AgentRunDetail, AgentStatus, Session } from "../api/types.ts";
import { fakeFetch, renderApp } from "../test/render.tsx";
import { Agent } from "./Agent.tsx";
import { AgentRunPage } from "./AgentRun.tsx";
import { JobDetail } from "./JobDetail.tsx";

const run = (id: number, change: Partial<AgentRun> = {}): AgentRun => ({
  id, startedAt: 1_800_000_000_000, finishedAt: 1_800_000_042_000, attempt: 1, provider: "openai", model: "some-model",
  events: [{ type: "job_submitted", jobId: 7, sessionId: 70, messageId: 1, user: "alice", intent: "paper deadline" }],
  summary: `Summary of ${id}`, error: null, inputTokens: 41_200, cachedInputTokens: 30_000, cacheWriteTokens: 1_100, outputTokens: 310, costUsd: 0.0521, changes: [], briefs: null, ...change,
});
const detail = (change: Partial<AgentRunDetail> = {}): AgentRunDetail => ({ ...run(3), instructions: "You are the policy agent", prompt: `## Events ${"x".repeat(5000)}`, steps: [], ...change });
const alice = { login: "alice", isAdmin: false, createdAt: 0 };
const well: AgentStatus = { enabled: true, failing: null };
const noQuestions = { "GET /api/sessions?user=alice&awaitingReply=true&limit=1000": { body: [] as Session[] }, "GET /api/note": { body: { note: "" } } };

test("the page lists the runs, each linked to its own page, and says nothing of failures when there are none", async () => {
  vi.stubGlobal("fetch", fakeFetch({
    "GET /api/agent/status": { body: well },
    "GET /api/sessions?limit=50": { body: [] },
    "GET /api/sessions?kind=standalone&status=lasting&limit=1000": { body: [] },
    ...noQuestions,
    "GET /api/agent/wakeups": { body: [] },
    "GET /api/agent/runs?limit=20": { body: [run(3, { attempt: 2, summary: null, error: "provider down" }), run(2)], total: 45 },
  }));
  renderApp(<Agent me={alice} agentEnabled />, "/agent");
  expect((await screen.findByRole("link", { name: "Run #3" })).getAttribute("href")).toBe("/agent/runs/3");
  expect(screen.getByText("failed, attempt 2")).toBeTruthy();
  expect(screen.getByText("provider down")).toBeTruthy();
  expect(screen.getAllByRole("link", { name: "job #7" })[0]!.getAttribute("href")).toBe("/jobs/7");
  expect(screen.getByText("1–20 of 45")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the runs about one job can be opened by address, and all shown again", async () => {
  vi.stubGlobal("fetch", fakeFetch({
    "GET /api/agent/status": { body: well },
    "GET /api/sessions?limit=50": { body: [] },
    "GET /api/sessions?kind=standalone&status=lasting&limit=1000": { body: [] },
    ...noQuestions,
    "GET /api/agent/wakeups": { body: [] },
    "GET /api/agent/runs?job=7&limit=20": { body: [run(3)] },
    "GET /api/agent/runs?limit=20": { body: [run(4), run(3)] },
  }));
  renderApp(<Agent me={alice} agentEnabled />, "/agent?job=7");
  expect(await screen.findByText("About job #7")).toBeTruthy();
  expect(await screen.findByText("Run #3")).toBeTruthy();
  expect(screen.queryByText("Run #4")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Show all runs" }));
  expect(await screen.findByText("Run #4")).toBeTruthy();
});

test("a failing agent is reported, with since when and the next attempt", async () => {
  vi.stubGlobal("fetch", fakeFetch({
    "GET /api/agent/status": { body: { enabled: true, failing: { since: 1_800_000_000_000, attempts: 4, error: "401 wrong key", nextAttemptAt: 1_800_000_600_000 } } satisfies AgentStatus },
    "GET /api/sessions?limit=50": { body: [] },
    "GET /api/sessions?kind=standalone&status=lasting&limit=1000": { body: [] },
    ...noQuestions,
    "GET /api/agent/wakeups": { body: [] },
    "GET /api/agent/runs?limit=20": { body: [] },
  }));
  renderApp(<Agent me={alice} agentEnabled />, "/agent");
  const notice = await screen.findByRole("alert");
  expect(notice.textContent).toMatch(/has been failing since .*4 attempts have failed, the latest with: 401 wrong key.*It tries again at/);
});

test("a run's page has everything: what it was given, its steps and changes; long parts open on demand", async () => {
  vi.stubGlobal("fetch", fakeFetch({
    "GET /api/agent/runs/3": {
      body: detail({
        changes: [{ id: 1, runId: 3, at: 1, action: "reorder", detail: { machine: "m1", jobId: 7, tasks: 5, to: "front" }, reason: "a deadline" }],
        steps: [
          { step: 1, at: 1_800_000_001_000, reasoning: "The deadline is near.", text: "", inputTokens: 100, cachedInputTokens: 40, cacheWriteTokens: 60, outputTokens: 10, costUsd: 0.0002, toolCalls: [
            { tool: "query_state", input: {}, output: { machines: "m".repeat(900) } },
            { tool: "reorder", input: { jobId: 999 }, error: "invalid input" },
          ] },
          { step: 2, at: 1_800_000_002_000, reasoning: null, text: "Put it first.", inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, costUsd: null, toolCalls: [] },
        ],
      }),
    },
  }));
  renderApp(<AgentRunPage id="3" />, "/agent/runs/3");
  expect(await screen.findByText("Summary of 3")).toBeTruthy();
  expect(screen.queryByText("The deadline is near.")).toBeNull(); // collapsed, also when it is short
  await userEvent.click(screen.getByRole("button", { name: /Show reasoning/ }));
  expect(screen.getByText("The deadline is near.")).toBeTruthy();
  expect(screen.getByText("some-model (OpenAI-compatible API)")).toBeTruthy();
  expect(screen.getByText("paper deadline")).toBeTruthy();
  expect(screen.getByText("a deadline")).toBeTruthy();
  expect(screen.getByText("Put it first.")).toBeTruthy();
  expect(screen.getByText("invalid input")).toBeTruthy();

  expect(screen.queryByText(/## Events/)).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /Show prompt/ }));
  expect(screen.getByText(/## Events/)).toBeTruthy();
  expect(screen.queryByText(/mmmm/)).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /Show result/ }));
  expect(screen.getByText(/mmmm/)).toBeTruthy();
});

test("a run's page tells the input that came from the provider's cache from the rest, and says so where it is not known", async () => {
  const step = { at: 1_800_000_001_000, reasoning: null, text: "", toolCalls: [] };
  const known = { inputTokens: 41_200, cachedInputTokens: 30_000, cacheWriteTokens: 1_100, outputTokens: 310, costUsd: 0.0521 };
  const notKnown = { ...known, cachedInputTokens: null, cacheWriteTokens: null, costUsd: null };
  vi.stubGlobal("fetch", fakeFetch({
    "GET /api/agent/runs/3": { body: detail({ ...known, steps: [{ ...step, ...known, step: 1 }] }) },
    "GET /api/agent/runs/4": { body: detail({ ...notKnown, id: 4, steps: [{ ...step, ...notKnown, step: 1 }] }) },
  }));
  const fact = (label: string) => screen.getByText(label).nextElementSibling!.textContent;

  const { unmount } = renderApp(<AgentRunPage id="3" />, "/agent/runs/3");
  await screen.findByText("Step 1");
  expect(["Tokens in", "Tokens in, cached", "Tokens in, not cached", "Tokens out"].map(fact)).toEqual(["41,200", "30,000", "11,200 (1,100 written to the cache)", "310"]);
  expect(screen.getByText(/41,200 tokens in \(30,000 cached\), 310 out, \$0\.052/)).toBeTruthy();
  expect(fact("Cost")).toBe("$0.052");
  unmount();

  renderApp(<AgentRunPage id="4" />, "/agent/runs/4");
  await screen.findByText("Step 1");
  expect(["Tokens in", "Tokens in, cached", "Tokens in, not cached", "Tokens out"].map(fact)).toEqual(["41,200", "not told", "not told", "310"]);
  expect(screen.getByText(/41,200 tokens in, 310 out$/)).toBeTruthy();
  expect(fact("Cost")).toBe("not known");
});

test("the list says what each run cost, and a run on a subscription that it is not charged", async () => {
  const runs = [run(3, { costUsd: 1.234 }), run(2, { costUsd: 0.0001 }), run(1, { cachedInputTokens: null, costUsd: null })];
  vi.stubGlobal("fetch", fakeFetch({
    "GET /api/agent/status": { body: well },
    "GET /api/sessions?limit=50": { body: [] },
    "GET /api/sessions?kind=standalone&status=lasting&limit=1000": { body: [] },
    ...noQuestions,
    "GET /api/agent/wakeups": { body: [] },
    "GET /api/agent/runs?limit=20": { body: runs, total: 3 },
    "GET /api/agent/runs/5": { body: detail({ id: 5, provider: "chatgpt" }) },
  }));
  const { unmount } = renderApp(<Agent me={alice} agentEnabled />, "/agent");
  const row = async (id: number) => (await screen.findByRole("link", { name: `Run #${id}` })).closest("tr")!.textContent;
  expect(await row(3)).toContain("41,20072% cached$1.23");
  expect(await row(2)).toContain("<$0.001");
  expect(await row(1)).not.toMatch(/cached|\$/);
  expect(screen.getByText(/a ChatGPT subscription is not charged for each run/)).toBeTruthy();
  unmount();

  renderApp(<AgentRunPage id="5" />, "/agent/runs/5");
  expect((await screen.findByText("Cost at the API's prices")).nextElementSibling!.textContent).toBe("$0.052");
});

const failed = { status: 403, body: { error: "out of order" } };
const failing = { body: { enabled: true, failing: { since: 1, attempts: 2, error: "provider down", nextAttemptAt: null } } satisfies AgentStatus };

test("whether the agent is failing is not passed over when it cannot be read; what was known stays", async () => {
  const routes: Parameters<typeof fakeFetch>[0] = {
    "GET /api/agent/status": failed,
    "GET /api/sessions?limit=50": { body: [] },
    "GET /api/sessions?kind=standalone&status=lasting&limit=1000": { body: [] },
    ...noQuestions,
    "GET /api/agent/wakeups": { body: [] },
    "GET /api/agent/runs?limit=20": { body: [] },
  };
  vi.stubGlobal("fetch", fakeFetch(routes));
  const { queryClient } = renderApp(<Agent me={alice} agentEnabled />, "/agent");
  expect((await screen.findByText("Could not load")).closest("[role=alert]")!.textContent).toContain("out of order");
  routes["GET /api/agent/status"] = failing;
  await queryClient.invalidateQueries();
  expect(await screen.findByText(/latest with: provider down/)).toBeTruthy();
  expect(screen.queryByText("Could not load")).toBeNull();
  routes["GET /api/agent/status"] = failed;
  await queryClient.invalidateQueries();
  expect(await screen.findByText("Could not refresh")).toBeTruthy();
  expect(screen.getByText(/latest with: provider down/)).toBeTruthy();
});

test("the agent's own status decides whether it is on; what the rest of the site knew counts only until then", async () => {
  let answer!: () => void;
  const asked = new Promise<void>((r) => (answer = r));
  const routes = fakeFetch({
    "GET /api/agent/status": failing,
    "GET /api/sessions?limit=50": { body: [] },
    "GET /api/sessions?kind=standalone&status=lasting&limit=1000": { body: [] },
    ...noQuestions,
    "GET /api/agent/wakeups": { body: [] },
    "GET /api/agent/runs?limit=20": { body: [] },
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/agent/status") await asked;
    return routes(input, init);
  });
  renderApp(<Agent me={alice} agentEnabled={false} />, "/agent");
  expect(await screen.findByText("The policy agent is off")).toBeTruthy();
  expect(screen.getByText(/new tasks stay in the global queue, tasks already in machines' queues still start, and sessions wait for an answer/)).toBeTruthy();
  answer();
  expect(await screen.findByText(/latest with: provider down/)).toBeTruthy();
  expect(screen.getByText("enabled")).toBeTruthy();
  expect(screen.queryByText("The policy agent is off")).toBeNull();
  expect(screen.getByText(/puts tasks from the global queue in machines' queues.*the dispatcher then starts the tasks of its queue as they fit/)).toBeTruthy();
});

const one = { cores: 1, memoryMb: 512, gpus: 0, diskMb: 0 };
const jobRoute = { body: { id: 7, user: "me", name: "sweep", sessionId: 70, state: "queued", intent: "", taskResources: { min: one, max: one }, coresInUse: 0, os: null, arch: null, labels: [], held: false, cancelled: false, acceptsTasks: false, defaultResources: {}, waitingSince: 1, longWaitNotifiedAt: null, pendingOn: [], createdAt: 1, taskCounts: { queued: 1 } } };
const openJob = () => renderApp(<JobDetail id="7" me={{ login: "me", isAdmin: false, createdAt: 0 }} />, "/jobs/7");
const agentSection = async () => within((await screen.findByRole("heading", { name: "Policy agent" })).closest("section") as HTMLElement);

test("a job's page links to the runs about it", async () => {
  vi.stubGlobal("fetch", fakeFetch({ "GET /api/jobs/7": jobRoute, "GET /api/agent/runs?job=7&limit=5": { body: [run(3)], total: 9 } }));
  openJob();
  const section = await agentSection();
  expect(section.getByRole("link", { name: "Run #3" }).getAttribute("href")).toBe("/agent/runs/3");
  expect(section.getByRole("link", { name: "All 9 runs" }).getAttribute("href")).toBe("/agent?job=7");
});

test("a job's page says when its runs cannot be read, and leaves the section out only when there are none", async () => {
  const path = "GET /api/agent/runs?job=7&limit=5";
  const routes: Parameters<typeof fakeFetch>[0] = { "GET /api/jobs/7": jobRoute, [path]: failed };
  vi.stubGlobal("fetch", fakeFetch(routes));
  const { queryClient } = openJob();
  expect(await (await agentSection()).findByText("Could not load")).toBeTruthy();
  routes[path] = { body: [run(3)] };
  await queryClient.invalidateQueries();
  expect(await screen.findByText("Run #3")).toBeTruthy();
  routes[path] = failed;
  await queryClient.invalidateQueries();
  expect(await (await agentSection()).findByText("Could not refresh")).toBeTruthy();
  expect(screen.getByText("Run #3")).toBeTruthy();
  routes[path] = { body: [] };
  await queryClient.invalidateQueries();
  await waitFor(() => expect(screen.queryByRole("heading", { name: "Policy agent" })).toBeNull());
});

test("a job with queued tasks says that they wait for the agent, and that it is failing", async () => {
  vi.stubGlobal("fetch", fakeFetch({ "GET /api/jobs/7": jobRoute, "GET /api/agent/runs?job=7&limit=5": { body: [] }, "GET /api/agent/status": failing }));
  openJob();
  expect(await screen.findByText(/1 task in the global queue, until the policy agent puts them in a machine's queue/)).toBeTruthy();
  expect(await screen.findByText(/latest with: provider down/)).toBeTruthy();
});

test("a job with queued tasks says that nothing starts them while no policy agent is set up", async () => {
  vi.stubGlobal("fetch", fakeFetch({ "GET /api/jobs/7": jobRoute, "GET /api/agent/runs?job=7&limit=5": { body: [] }, "GET /api/agent/status": { body: { enabled: false, failing: null } } }));
  openJob();
  expect(await screen.findByText("No policy agent is set up")).toBeTruthy();
});

test("a job shows in which machines' queues its tasks are, and the agent's changes about it", async () => {
  const pending = { body: { ...jobRoute.body, state: "pending", taskCounts: { pending: 5, queued: 2 }, pendingOn: [{ machine: "m2", tasks: 3 }, { machine: "m3", tasks: 2 }] } };
  const change = { id: 1, runId: 3, at: 1, action: "enqueue", detail: { machine: "m2", jobId: 7, tasks: 3 }, reason: "because of session 3" };
  const other = { ...change, id: 2, detail: { machine: "m2", jobId: 8, tasks: 1 }, reason: "another job" };
  vi.stubGlobal("fetch", fakeFetch({ "GET /api/jobs/7": pending, "GET /api/agent/runs?job=7&limit=5": { body: [run(3, { changes: [change, other] })] }, "GET /api/agent/status": { body: well } }));
  openJob();
  expect(await screen.findByRole("button", { name: "m2" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "m3" })).toBeTruthy();
  expect(screen.getByText(/started there as they fit/)).toBeTruthy();
  expect(screen.getByText(/2 tasks in the global queue/)).toBeTruthy();
  expect(await screen.findByText("enqueue: because of session 3")).toBeTruthy();
  expect(screen.queryByText(/another job/)).toBeNull();
});

const session = (id: number, user: string, over: Partial<Session> = {}): Session =>
  ({ id, user, jobId: null, jobName: null, text: `wish ${id}`, status: "lasting", resolution: "kept", runId: 1, createdAt: 1, resolvedAt: 1, endsAt: null, endedAt: null, endReason: null, messages: 1, awaitingReply: false, ...over });

test("sessions in force can be withdrawn, after asking: one's own, and by admins all", async () => {
  const withdrawn = vi.fn();
  const routes = fakeFetch({
    "GET /api/agent/status": { body: well },
    "GET /api/sessions?limit=50": { body: [session(3, "alice", { status: "open", resolution: null })] },
    "GET /api/sessions?kind=standalone&status=lasting&limit=1000": { body: [session(1, "Alice"), session(2, "bob", { endsAt: 1_800_000_000_000 })] },
    ...noQuestions,
    "GET /api/agent/wakeups": { body: [{ id: 1, at: 1_800_000_000_000, note: "m1 is free again", reason: "session 1", status: "pending", runId: 4, createdAt: 1 }] },
    "GET /api/agent/runs?limit=20": { body: [] },
    "POST /api/sessions/1/withdraw": { body: session(1, "alice", { status: "withdrawn" }) },
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => (init?.method === "POST" && withdrawn(String(input)), routes(input, init)));
  const { unmount } = renderApp(<Agent me={alice} agentEnabled />, "/agent");
  expect(await screen.findByText("m1 is free again")).toBeTruthy();
  expect(await screen.findByRole("button", { name: "Withdraw session 3" })).toBeTruthy(); // still open
  expect(screen.queryByRole("button", { name: "Withdraw session 2" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Withdraw session 1" }));
  expect(withdrawn).not.toHaveBeenCalled();
  await userEvent.click(await screen.findByRole("button", { name: "Withdraw" }));
  await waitFor(() => expect(withdrawn).toHaveBeenCalledWith("/api/sessions/1/withdraw"));
  unmount();
  renderApp(<Agent me={{ ...alice, login: "root", isAdmin: true }} agentEnabled />, "/agent");
  expect(await screen.findByRole("button", { name: "Withdraw session 2" })).toBeTruthy();
});

test("the sessions list has every conversation, jobs' too, each linked to where it is shown and to the runs about it", async () => {
  const jobs = session(70, "alice", { jobId: 7, jobName: "", status: null, resolution: null, runId: null, resolvedAt: null, text: "paper deadline", messages: 1 });
  vi.stubGlobal("fetch", fakeFetch({
    "GET /api/agent/status": { body: well },
    "GET /api/sessions?limit=50": { body: [jobs, session(3, "bob", { status: "open", resolution: null })] },
    "GET /api/sessions?kind=standalone&status=lasting&limit=1000": { body: [] },
    ...noQuestions,
    "GET /api/agent/wakeups": { body: [] },
    "GET /api/agent/runs?limit=20": { body: [] },
  }));
  renderApp(<Agent me={alice} agentEnabled />, "/agent");
  const list = within((await screen.findByRole("heading", { name: "Sessions" })).closest("section") as HTMLElement);
  expect((await list.findByRole("link", { name: "Job #7" })).getAttribute("href")).toBe("/jobs/7");
  expect(list.getByText("paper deadline")).toBeTruthy();
  expect(list.getByRole("link", { name: "Runs about job #7" }).getAttribute("href")).toBe("/agent?job=7");
  expect(list.getByRole("link", { name: "#3" }).getAttribute("href")).toBe("/agent/sessions/3");
  expect(list.getByRole("link", { name: "Runs about session #3" }).getAttribute("href")).toBe("/agent?session=3");
  expect(list.queryByText("No sessions yet.")).toBeNull();
  expect(screen.queryByText("waits for a reply")).toBeNull();
});

test("what awaits the reader's reply is listed first, jobs' sessions too, marked in the tables, and what is asked starts a session", async () => {
  const asked = session(3, "alice", { status: "open", resolution: null, messages: 2, awaitingReply: true });
  const jobs = session(70, "alice", { jobId: 7, jobName: "cache sweep", status: null, resolution: null, runId: null, resolvedAt: null, text: "paper deadline", messages: 2, awaitingReply: true });
  vi.stubGlobal("fetch", fakeFetch({
    "GET /api/agent/status": { body: well },
    "GET /api/sessions?limit=50": { body: [asked, session(2, "bob")] },
    "GET /api/sessions?kind=standalone&status=lasting&limit=1000": { body: [] },
    "GET /api/agent/wakeups": { body: [] },
    "GET /api/agent/runs?limit=20": { body: [] },
    "GET /api/sessions?user=alice&awaitingReply=true&limit=1000": { body: [jobs, asked] },
    "GET /api/note": { body: { note: "marin-5 is kept for the class" } },
    "POST /api/sessions": { status: 201, body: session(4, "alice", { status: "open" }) },
  }));
  renderApp(<><Agent me={alice} agentEnabled /><Route path="/agent/sessions/:id">{({ id }) => <p>conversation of {id}</p>}</Route></>, "/agent");
  const waiting = within((await screen.findByRole("heading", { name: "Waiting for your reply" })).closest("section") as HTMLElement);
  expect((await waiting.findByRole("link", { name: "Session #3" })).getAttribute("href")).toBe("/agent/sessions/3");
  expect((await waiting.findByRole("link", { name: "Job #7" })).getAttribute("href")).toBe("/jobs/7");
  expect(waiting.getByText("cache sweep")).toBeTruthy();
  expect(waiting.queryByText("paper deadline")).toBeNull();
  expect(await screen.findByText("marin-5 is kept for the class")).toBeTruthy(); // the global note, for everybody
  expect((await screen.findByRole("link", { name: "#2" })).getAttribute("href")).toBe("/agent/sessions/2");
  expect(screen.getAllByText("waits for a reply")).toHaveLength(1);
  await userEvent.type(screen.getByLabelText("What you need"), "keep off m1");
  await userEvent.click(screen.getByRole("button", { name: "Start session" }));
  expect(await screen.findByText("conversation of 4")).toBeTruthy();
});
