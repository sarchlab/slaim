import { cpSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSlaim } from "../src/app.ts";
import { parseConfig } from "../src/config.ts";
import { runDir, Store, type Task } from "../src/db.ts";
import { anySize, newJob, startOn, tempDir } from "./helpers.ts";
import { LocalExecutor } from "./local-executor.ts";

/** Each attempt gets a directory that no other one had before, also none that this database knows nothing of. */
describe("the directory of an attempt", () => {
  /** A head on this data directory. Its machine m1 is this computer, where the real scripts run in the executor's home. */
  function headOn(dataDir: string, executor: LocalExecutor) {
    const slaim = createSlaim(parseConfig({}), { dataDir, executor, headPublicKey: "" });
    const { store, dispatcher, monitor } = slaim;
    if (!store.getMachine("m1")) {
      store.upsertUser("alice", false);
      store.addMachine({ name: "m1", host: "m1", port: null, sshUser: "slaim", workDir: "slaim", labels: [], capCores: null, capMemoryMb: null, capGpus: null });
      store.updateMachine("m1", { status: "ready", cores: 8, memoryMb: 1000, gpus: 0, load1: 0, freeMemoryMb: 1000, freeDiskMb: 1000, measuredAt: Date.now() });
    }
    return {
      store,
      stop: () => slaim.stop(),
      submit(command: string) {
        const [task] = newJob(1).tasks;
        store.createJob(newJob(1, { tasks: [{ ...task!, command }] }));
      },
      /** Starts task 1 and returns it, and where its directory is on this computer. */
      async start(): Promise<{ task: Task; dir: string }> {
        store.enqueue({ machine: "m1", jobId: 1, count: 1, fit: anySize });
        dispatcher.schedule();
        await dispatcher.settled();
        const task = store.getTask(1)!;
        return { task, dir: executor.dir(runDir(store.getJob(1)!, task)) };
      },
      /** Task 1 after a poll. */
      async poll(): Promise<Task> {
        await monitor.requestTick();
        return store.getTask(1)!;
      },
    };
  }
  /** For a command: waits for a file, but not for ever if a test fails. */
  const UNTIL_GO = "n=0; until [ -e go ] || [ $n = 100 ]; do sleep 0.1; n=$((n+1)); done";
  const content = (dir: string) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort().map((path) => [path, readFileSync(path, "utf8")]));

  it("is new for the first task of a new database, on a machine that has files of an earlier first task", async () => {
    const executor = new LocalExecutor();
    const before = headOn(tempDir(), executor);
    before.submit("echo old > result; exit 3");
    const old = await before.start();
    await vi.waitFor(async () => expect(await before.poll()).toMatchObject({ state: "failed", exitCode: 3 }), 10_000);
    await before.stop();
    const left = content(old.dir);
    expect(left).toMatchObject({ [join(old.dir, "result")]: "old\n", [join(old.dir, ".slaim/exit_code")]: "3\n" });

    const head = headOn(tempDir(), executor);
    head.submit(`ls; ${UNTIL_GO}; echo new > result`);
    const { task, dir } = await head.start();
    expect([task.id, task.jobId, task.attempt]).toEqual([old.task.id, old.task.jobId, old.task.attempt]);
    expect(await head.poll()).toMatchObject({ state: "running", exitCode: null });
    // The command may begin only after the poll, and is not to list `go`.
    await vi.waitFor(() => expect(readFileSync(join(dir, "stdout"), "utf8")).toBe("stderr\nstdout\n"), 5_000);
    writeFileSync(join(dir, "go"), "");
    await vi.waitFor(async () => expect(await head.poll()).toMatchObject({ state: "succeeded", attempt: 0 }), 10_000);
    expect(readFileSync(join(dir, "result"), "utf8")).toBe("new\n");
    expect(content(old.dir)).toEqual(left);
    await head.stop();
  });

  it("is another one when a copy of the database is put back that does not know that the task has started", async () => {
    const executor = new LocalExecutor();
    const [dataDir, copy] = [tempDir(), tempDir()];
    const before = headOn(dataDir, executor);
    before.submit(`${UNTIL_GO}; echo done > result`);
    await before.stop();
    cpSync(dataDir, copy, { recursive: true });
    const since = headOn(dataDir, executor);
    const first = await since.start();
    await since.stop();

    // The attempt that the copy does not know runs on by itself, and what the head does with its own is nothing to it.
    const head = headOn(copy, executor);
    const second = await head.start();
    expect(second.task).toMatchObject({ id: 1, attempt: 0, state: "running" });
    expect(second.dir).not.toBe(first.dir);
    head.store.cancelTask(1);
    await head.poll();
    expect(head.store.pendingKills("m1")).toEqual([]);
    const pid = Number(readFileSync(join(second.dir, ".slaim/pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow("ESRCH"), 5_000);
    writeFileSync(join(first.dir, "go"), "");
    await vi.waitFor(() => expect(readFileSync(join(first.dir, "result"), "utf8")).toBe("done\n"), 5_000);
    await head.stop();
  });

  it("has a tag of its own in its name for as long as the task has this attempt", () => {
    const store = new Store(join(tempDir(), "slaim.db"));
    store.upsertUser("alice", false);
    store.addMachine({ name: "m1", host: "m1", port: null, sshUser: "slaim", workDir: "slaim", labels: [], capCores: null, capMemoryMb: null, capGpus: null });
    store.createJob(newJob(1));
    const task = () => store.getTask(1)!;
    const tags = new Set<string | null>();
    const started = () => {
      const { attempt, runTag } = task();
      expect(runTag).toMatch(/^[0-9a-f]{16}$/);
      expect(runDir(store.getJob(1)!, task())).toBe(`users/alice/jobs/1/1-${attempt}-${runTag}`);
      tags.add(runTag);
    };
    expect(task().runTag).toBeNull();
    startOn(store, task(), "m1");
    started();
    store.loseTask(task(), "process_gone", { kill: false });
    expect(task()).toMatchObject({ state: "queued", attempt: 1, runTag: null });
    startOn(store, task(), "m1");
    started();
    store.putBack(task());
    expect(task()).toMatchObject({ state: "pending", attempt: 2, runTag: null });
    store.startTask(1);
    started();
    // Its files stay there.
    store.finishTask(1, 0, null);
    started();
    expect(tags.size).toBe(3);
    store.close();
  });
});
