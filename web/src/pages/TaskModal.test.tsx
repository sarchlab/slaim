import { act, screen, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import type { Task, TaskEvent } from "../api/types.ts";
import { renderApp } from "../test/render.tsx";
import { TaskModal } from "./TaskModal.tsx";

const task = (change: Partial<Task>): Task => ({
  id: 7, jobId: 1, idx: 0, command: "./sim", env: {}, inputs: {}, fingerprint: "./sim", commandKey: "key", cores: 1, memoryMb: 512, gpus: 0, diskMb: 0, state: "running", machine: "epyc-020", node: null, waitsInSlurm: false, slurmReason: null, slurmStartsAt: null, queuePos: null, enqueuedAt: null, attempt: 1, runTag: "3f9a2c1b5d7e8064", estimateMinutes: null,
  exitCode: null, peakMemoryMb: null, placedAt: 1, startedAt: 2, finishedAt: null, stderrTail: null, stderrHead: null, stderrBytes: null, stdoutTail: null, stdoutBytes: null, errorLine: null, failureKey: null, bookedMemoryMb: null, askMinutes: null, ...change,
});

test("the output shown is that of the task's current attempt, and is read again when the task ends", async () => {
  let current = task({});
  let stdout = "first attempt, so far";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    switch (String(input)) {
      case "/api/tasks/7":
        return new Response(JSON.stringify(current));
      case "/api/tasks/7/files":
        return new Response(JSON.stringify([{ path: "stdout", size: stdout.length }, { path: `result-${current.attempt}.csv`, size: 10 }]));
      case "/api/tasks/7/files/stdout":
        return new Response(stdout);
      default:
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }
  });
  const { queryClient } = renderApp(<TaskModal taskId={7} cancelFor={null} onClose={() => {}} />);
  expect(await screen.findByText("first attempt, so far")).toBeTruthy();
  expect(screen.getByText("result-1.csv")).toBeTruthy();

  // Only the task itself is fetched again, as its regular poll does; the files follow from what it says.
  const taskChanges = (next: Task, output: string) => {
    current = next;
    stdout = output;
    return act(() => queryClient.refetchQueries({ queryKey: ["/api/tasks/7"], exact: true }));
  };

  // The task is lost and retried: the first attempt's output is not passed off as the second's.
  await taskChanges(task({ attempt: 2 }), "second attempt");
  expect(await screen.findByText("second attempt")).toBeTruthy();
  expect(screen.queryByText("first attempt, so far")).toBeNull();
  expect(screen.getByText("result-2.csv")).toBeTruthy();
  expect(screen.queryByText("result-1.csv")).toBeNull();

  // It finishes: the complete output is fetched, although polling stops.
  await taskChanges(task({ attempt: 2, state: "succeeded", exitCode: 0, finishedAt: 3 }), "second attempt, complete");
  expect(await screen.findByText("second attempt, complete")).toBeTruthy();
});

test.each([
  [{ state: "queued", machine: null }, "in the global queue"],
  [{ state: "pending", machine: "marin-2" }, "in the queue of marin-2"],
  [{ state: "cancelled", machine: null, startedAt: null, placedAt: null, finishedAt: 3 }, "never started"],
  [{ state: "cancelled", machine: "marin-1", finishedAt: 3 }, "marin-1"],
] as [Partial<Task>, string][])("says where a %o task is, or ran: %s", async (change, where) => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    String(input) === "/api/tasks/7" ? new Response(JSON.stringify(task(change))) : new Response(JSON.stringify({ error: "not found" }), { status: 404 }));
  renderApp(<TaskModal taskId={7} cancelFor={null} onClose={() => {}} />);
  expect(await screen.findByText(where)).toBeTruthy();
  if (where !== "marin-1") expect(screen.getByText(/No output for the current attempt yet/)).toBeTruthy();
});

test("a task that failed without having run says why, and its input files are listed with their paths", async () => {
  const errorLine = "no input file bin/sim-linux-x86_64 was uploaded for the job";
  const failed = task({ state: "failed", machine: null, startedAt: null, finishedAt: 3, errorLine, failureKey: "k", inputs: { sim: "bin/sim-{os}-{arch}", "data/in.txt": "in/7.txt" } });
  const answers: Record<string, unknown> = { "/api/tasks/7": failed, "/api/tasks/7/history": [entry(1, {}), entry(2, { state: "failed", reason: "input_missing", machine: "marin-1" })] };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    String(input) in answers ? new Response(JSON.stringify(answers[String(input)])) : new Response(JSON.stringify({ error: "not found" }), { status: 404 }));
  renderApp(<TaskModal taskId={7} cancelFor={null} onClose={() => {}} />);
  expect(await screen.findByText(`It did not run: ${errorLine}.`)).toBeTruthy();
  expect(await screen.findByText("Failed without having run on marin-1, as an input file was missing")).toBeTruthy();
  expect(screen.getByText(/^sim: bin\/sim-\{os\}-\{arch\}\s+data\/in\.txt: in\/7\.txt$/)).toBeTruthy();
});

test.each([
  ["of one that succeeded, or failed before more was kept, the end of stderr", { stderrTail: "the end" }, ["End of stderr", "Up to the last 500 bytes as text, kept by the head when the task exited.", "the end"]],
  ["all of what a failed one wrote, if that is short", { state: "failed", stderrTail: "x", stderrBytes: 1, stdoutTail: "said", stdoutBytes: 4 },
    ["End of stderr", "All 1 byte as text, kept by the head when the task exited.", "x", "End of stdout", "All 4 bytes as text, kept by the head when the task exited.", "said"]],
  ["the start and the end of more, with what is left out", { state: "failed", stderrHead: "the start", stderrTail: "the end", stderrBytes: 10_240, stdoutTail: "said", stdoutBytes: 6500 },
    ["Start and end of stderr", "The first 1 kB and the last 3 kB of 10,240 bytes as text, kept by the head when the task exited.", "the start", "6,144 bytes left out", "the end",
      "End of stdout", "The last 1 kB of 6,500 bytes as text, kept by the head when the task exited.", "said"]],
  ["nothing of one that wrote nothing", { state: "failed", stderrBytes: 0, stdoutBytes: 0 }, []],
] as [string, Partial<Task>, string[]][])("the output that the head kept is shown: %s", async (_, change, texts) => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    String(input) === "/api/tasks/7" ? new Response(JSON.stringify(task({ state: "succeeded", finishedAt: 3, ...change }))) : new Response(JSON.stringify({ error: "not found" }), { status: 404 }));
  renderApp(<TaskModal taskId={7} cancelFor={null} onClose={() => {}} />);
  await screen.findByText("Output files");
  // In this order, and nothing else of the kind.
  const found = [...document.querySelectorAll("h5, p, pre")].map((e) => e.textContent!).filter((t) => /std(err|out)|bytes? |^x$|^the (start|end)$|^said$/.test(t));
  expect(found).toEqual(texts);
});

test("the files of a task are not asked for while its start is under way: there may be none yet", async () => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return String(input) === "/api/tasks/7" ? new Response(JSON.stringify(task({ startedAt: null }))) : new Response(JSON.stringify([]));
  });
  renderApp(<TaskModal taskId={7} cancelFor={null} onClose={() => {}} />);
  expect(await screen.findByText(/No output for the current attempt yet/)).toBeTruthy();
  expect(asked).not.toContain("/api/tasks/7/files");
});

const entry = (id: number, change: Partial<TaskEvent>): TaskEvent => ({
  id, taskId: 7, jobId: 1, attempt: 0, at: id, state: "queued", reason: "submitted", machine: null, runId: null, agentReason: null, bookedMemoryMb: null, memoryMb: null,
  peakMemoryMb: null, freeMemoryMb: null, runningTasks: null, ranMs: null, exitCode: null,
  node: null, askedMinutes: null, expectedWaitMs: null, waitedMs: null, ...change,
});
const withHistory = (history: TaskEvent[]) => {
  const answers: Record<string, unknown> = { "/api/tasks/7": task({ bookedMemoryMb: 4096 }), "/api/tasks/7/history": history };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    String(input) in answers ? new Response(JSON.stringify(answers[String(input)])) : new Response(JSON.stringify({ error: "not found" }), { status: 404 }));
  renderApp(<TaskModal taskId={7} cancelFor={null} onClose={() => {}} />);
};

test("what happened to the task is told in plain words, with the memory and the agent's run", async () => {
  withHistory([
    entry(1, {}),
    entry(2, { state: "pending", reason: "enqueued", machine: "marin-1", runId: 12, agentReason: "similar tasks used 1.5 GB", bookedMemoryMb: 2048 }),
    entry(3, { state: "running", reason: "started", machine: "marin-1", bookedMemoryMb: 2048, freeMemoryMb: 8192, runningTasks: 3 }),
    entry(4, { reason: "low_memory", machine: "marin-1", bookedMemoryMb: 2048, memoryMb: 3072, peakMemoryMb: 3584, freeMemoryMb: 512, runningTasks: 1, ranMs: 600_000 }),
  ]);
  const [submitted, enqueued, started, stopped] = await screen.findAllByRole("listitem");
  expect(submitted!.textContent).toContain("Submitted, into the global queue");
  expect(enqueued!.textContent).toContain("Put in the queue of marin-1");
  expect(enqueued!.textContent).toContain("2.0 GB booked");
  expect(enqueued!.textContent).toContain("similar tasks used 1.5 GB");
  expect(within(enqueued!).getByRole("link", { name: "run #12" }).getAttribute("href")).toBe("/agent/runs/12");
  expect(started!.textContent).toContain("8.0 GB free on the machine when last measured, 2 other tasks of Slaim's there");
  expect(stopped!.textContent).toContain("Stopped, as marin-1 ran short of memory; back in the global queue");
  expect(stopped!.textContent).toContain("used 3.0 GB at that moment, used 3.5 GB at most, 2.0 GB booked, 512 MB free on the machine when last measured");
  expect(stopped!.textContent).not.toContain("other task");
  expect(screen.queryByText(/not recorded/)).toBeNull();
  expect(screen.getByText("Memory booked").parentElement!.textContent).toContain("4.0 GB");
  expect(screen.queryByText("Time limit set by agent")).toBeNull();
});

test("the history of an unfinished task is looked at again, also if the task itself seems unchanged", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const history = [entry(1, {})];
    const answers: Record<string, unknown> = { "/api/tasks/7": task({ state: "queued", machine: null }), "/api/tasks/7/history": history };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => new Response(JSON.stringify(answers[String(input)] ?? []), { status: 200 }));
    renderApp(<TaskModal taskId={7} cancelFor={null} onClose={() => {}} />);
    expect(await screen.findAllByRole("listitem")).toHaveLength(1);
    history.push(entry(2, { state: "pending", reason: "enqueued", machine: "marin-1" }), entry(3, { reason: "dequeued", machine: "marin-1" }));
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(await screen.findAllByRole("listitem")).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

test("a task on a Slurm cluster has been handed over, and then waited until Slurm started it", async () => {
  const [cluster, hour] = [{ state: "running", machine: "cluster" } as const, 3_600_000];
  withHistory([
    entry(1, {}),
    entry(2, { ...cluster, reason: "handed_to_slurm", askedMinutes: 180, expectedWaitMs: 6 * hour }),
    entry(3, { ...cluster, reason: "started", node: "node7", askedMinutes: 180, expectedWaitMs: 6 * hour, waitedMs: 22 * 60_000 }),
    entry(4, { ...cluster, reason: "started", node: "node8", expectedWaitMs: 0, waitedMs: 12_000 }),
    // From before it was recorded what was expected, and with a node that is not known.
    entry(5, { ...cluster, reason: "started", waitedMs: 2 * hour }),
  ]);
  await screen.findByText("Handed to Slurm on cluster");
  expect(screen.getAllByRole("listitem").slice(1).map((li) => [...li.children].slice(1).map((p) => p.textContent))).toEqual([
    ["Handed to Slurm on cluster", "asked for 3 h"],
    ["Slurm started it on node7, after 22 min (expected: up to 6 h)"],
    ["Slurm started it on node8, after 12 s (expected: at once)"],
    ["Slurm started it on cluster, after 2 h"],
  ]);
});

test("a task from before its history was kept says so", async () => {
  withHistory([entry(9, { state: "succeeded", reason: "exited", machine: "marin-1", exitCode: 0 })]);
  expect(await screen.findByText("What happened to it before this was not recorded.")).toBeTruthy();
  expect(screen.getByText("Exited on marin-1 with code 0")).toBeTruthy();
});

test("a task without any history says so", async () => {
  withHistory([]);
  expect(await screen.findByText(/it is from before Slaim kept this/)).toBeTruthy();
});

test("a task on a Slurm cluster says that it waits there, then on which node it runs, and why Slurm ended it", async () => {
  let current = task({ machine: "cluster", waitsInSlurm: true, startedAt: null, slurmReason: "Priority", slurmStartsAt: Date.now() + 30 * 86_400_000, askMinutes: 90 });
  const history = [
    entry(1, { reason: "time_limit", machine: "cluster", ranMs: 7_200_000 }),
    entry(2, { reason: "memory_limit", machine: "cluster", bookedMemoryMb: 2048 }),
    entry(3, { reason: "access_lost", machine: "cluster" }),
  ];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    String(input) === "/api/tasks/7" ? new Response(JSON.stringify(current)) : new Response(JSON.stringify(String(input).endsWith("/history") ? history : [])));
  const { queryClient } = renderApp(<TaskModal taskId={7} cancelFor={null} onClose={() => {}} />);
  expect(await screen.findByText("waits in Slurm")).toBeTruthy();
  expect(screen.queryByText("Node")).toBeNull();
  expect(screen.getByText("others are ahead of it (Priority)")).toBeTruthy();
  expect(screen.getByText("Time limit set by agent").parentElement!.textContent).toContain("1.5 h");
  expect(screen.getByText(/^not yet; expected by .+/)).toBeTruthy();
  const [time, memory, access] = await screen.findAllByRole("listitem");
  expect(time!.textContent).toContain("Ended by Slurm on cluster, as its time was up; back in the global queue");
  expect(memory!.textContent).toContain("Ended by Slurm on cluster, as it used more memory than was booked for it; back in the global queue");
  expect(access!.textContent).toContain("as its owner's account on the cluster of cluster does not work there");

  // Slurm has many more reasons, and need not know when.
  current = { ...current, slurmReason: "QOSMaxCpuPerUserLimit", slurmStartsAt: null };
  await queryClient.refetchQueries();
  expect(await screen.findByText("QOSMaxCpuPerUserLimit")).toBeTruthy();
  expect(screen.getAllByText("not yet")).toHaveLength(2); // started, finished

  current = task({ machine: "cluster", node: "node7", startedAt: 2 });
  await queryClient.refetchQueries();
  expect(await screen.findByText("running")).toBeTruthy();
  expect(screen.getByText("node7")).toBeTruthy();
  expect(screen.queryByText("Why it waits")).toBeNull();
});
