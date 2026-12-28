import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION, SchemaVersionError, Store } from "../src/db.ts";
import { tempDir } from "./helpers.ts";

const versionOf = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  db.close();
  return user_version;
};
/** The schema of an earlier version, as that commit wrote it. */
const schemaOf = (commit: string) => readFileSync(new URL(`fixtures/schema-${commit}.sql`, import.meta.url), "utf8");
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("the database's schema version", () => {
  it("is written into a new database, also one whose file is there but empty, which opens again", () => {
    const path = join(tempDir(), "slaim.db");
    const empty = join(tempDir(), "slaim.db");
    writeFileSync(empty, "");
    for (const p of [path, empty]) {
      const store = new Store(p);
      store.upsertUser("alice", false);
      store.close();
      expect(versionOf(p)).toBe(SCHEMA_VERSION);
      const again = new Store(p);
      expect(again.getUser("alice")).toBeTruthy();
      again.close();
    }
  });

  it("stays the same for a table that came later: a database without it gets it, and keeps what it has", () => {
    const path = join(tempDir(), "slaim.db");
    const store = new Store(path);
    store.addMachine({ name: "m1", host: "m1", port: null, sshUser: "slaim", workDir: "slaim", labels: [], capCores: null, capMemoryMb: null, capGpus: null });
    const use = { usedCores: 2, scheduledMemoryMb: 500, load1: 1.5, memoryInUseMb: 800 };
    store.sampleUsage([{ id: 1, ...use }], 1000);
    store.close();
    const old = new DatabaseSync(path);
    old.exec("DROP TABLE machine_samples");
    old.close();

    const again = new Store(path);
    expect(again.listMachines().map((m) => m.name)).toEqual(["m1"]);
    expect(again.usageHistory(0)).toHaveLength(1);
    expect(again.machineHistory(0)).toEqual({ at: [], machines: {} });
    again.sampleUsage([{ id: 1, ...use }], 1_000_000);
    expect(again.machineHistory(0).machines.m1).toEqual({ usedCores: [2], scheduledMemoryMb: [500], load1: [1.5], memoryInUseMb: [800] });
    again.close();
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
  });

  /** The schemas of versions from before they were counted, as those versions wrote them. */
  it.each(["5adc459", "725e750"])("refuses a database of %s and leaves it as it is", (commit) => {
    const path = join(tempDir(), "slaim.db");
    const old = new DatabaseSync(path);
    old.exec("PRAGMA journal_mode = WAL");
    old.exec(schemaOf(commit));
    // Still open, as after a crash: the tables are only in the write-ahead log, which opening it for writing would move.
    const before = [digest(path), digest(`${path}-wal`)];
    expect(() => new Store(path)).toThrow(SchemaVersionError);
    expect(() => new Store(path)).toThrow(/slaim\.db was made by another version.*Start slaim with a new data directory/);
    expect([digest(path), digest(`${path}-wal`)]).toEqual(before);
    old.close();

    const closed = digest(path);
    expect(() => new Store(path)).toThrow(SchemaVersionError);
    expect(digest(path)).toBe(closed);
  });

  it.each([SCHEMA_VERSION + 1, SCHEMA_VERSION - 2])("refuses a database of version %i", (version) => {
    const path = join(tempDir(), "slaim.db");
    new Store(path).close();
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${version}`);
    db.close();
    expect(() => new Store(path)).toThrow(SchemaVersionError);
    expect(versionOf(path)).toBe(version);
  });

  describe("of version 11", () => {
    /** A database as version 11 left it: an open job with a finished, a running, a pending and a queued task, a run of the agent, and these rows of `params`. */
    const version11 = (params: Record<string, unknown> = {}) => {
      const path = join(tempDir(), "slaim.db");
      const db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(schemaOf("dac7974"));
      db.exec(`
        INSERT INTO users (login, isAdmin, createdAt) VALUES ('alice', 1, 1);
        INSERT INTO machines (name, host, sshUser, workDir, status, cores, memoryMb, createdAt) VALUES ('m1', 'm1', 'slaim', 'slaim', 'ready', 8, 16000, 1);
        INSERT INTO sessions (user, openingId, createdAt) VALUES ('alice', 1, 1);
        INSERT INTO messages (sessionId, author, text, at) VALUES (1, 'alice', 'soon, please', 1);
        INSERT INTO jobs (user, name, sessionId, token, acceptsTasks, defaultResources, defaultEstimateMinutes, waitingSince, createdAt)
          VALUES ('alice', 'sweep', 1, 't', 1, '{"cores":1,"memoryMb":100}', 5, 1, 1);
        INSERT INTO tasks (jobId, idx, command, cores, memoryMb, gpus, diskMb, estimateMinutes, fingerprint, commandKey, state, machine, queuePos, enqueuedAt, peakMemoryMb, placedAt, startedAt, finishedAt, bookedMemoryMb) VALUES
          (1, 0, './sim 0', 2, 100, 0, 0, 2.5, './sim _', 'a', 'succeeded', 'm1', NULL, 500, 90, 1000, 1000, 61000, 150),
          (1, 1, './sim 1', 1, 200, 0, 0, NULL, './sim _', 'b', 'running', 'm1', NULL, 500, 70, 2000, 2000, NULL, 250),
          (1, 2, './sim 2', 1, 300, 0, 0, NULL, './sim _', 'c', 'pending', 'm1', 1, 600, NULL, NULL, NULL, NULL, 350),
          (1, 3, './sim 3', 1, 400, 0, 0, NULL, './sim _', 'd', 'queued', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
        INSERT INTO task_events (taskId, jobId, attempt, at, state, reason, machine, bookedMemoryMb) VALUES (2, 1, 0, 2000, 'running', 'started', 'm1', 250);
        INSERT INTO agent_runs (startedAt, finishedAt, attempt, provider, model, instructions, prompt, summary) VALUES (1, 3, 1, 'openai', 'some-model', 'i', 'p', 'Done.');
        INSERT INTO agent_steps (runId, step, at, text, toolCalls, inputTokens, outputTokens) VALUES (1, 1, 2, 'Done.', '[]', 100, 10);
        PRAGMA user_version = 11;
      `);
      const insert = db.prepare("INSERT INTO params (key, value) VALUES (?, ?)");
      for (const [key, value] of Object.entries(params)) insert.run(key, JSON.stringify(value));
      return { path, db };
    };

    it("is converted where it is, and keeps all that it holds", () => {
      const others = {
        ssh: { user: "runner", workDir: "w", extraArgs: ["-v"] },
        monitor: { pollIntervalSeconds: 30, unreachableAfterPolls: 3, longWaitMinutes: 60, reprobeMinutes: 5 },
        scheduler: { maxLoadFactor: 1.5 },
        globalNote: "alice goes first",
        agent: { maxSteps: 7, wakeMinutes: 15 },
        agentModels: { lastId: 2, models: [{ id: 2, provider: "chatgpt", account: "client-1" }] },
        chatgpt: { hostId: "urn:uuid:1", accounts: [{ id: "client-1", subject: "user-ada", email: "ada@example.com" }] },
      };
      const { path, db } = version11(others);
      db.close();
      const store = new Store(path);
      for (const [key, value] of Object.entries(others)) expect(store.getParam(key), key).toEqual(value);
      expect(store.getUser("alice")).toMatchObject({ isAdmin: true });
      expect(store.getMachine("m1")).toMatchObject({ status: "ready", cores: 8 });
      expect(store.getJobSummary(1)).toMatchObject({
        name: "sweep", intent: "soon, please", defaultResources: { cores: 1, memoryMb: 100 }, defaultEstimateMinutes: 5,
        defaultInputs: {}, taskCounts: { succeeded: 1, running: 1, pending: 1, queued: 1 },
      });
      expect(store.listTasks({ jobId: 1, limit: 10 })).toMatchObject([
        { command: "./sim 0", state: "succeeded", peakMemoryMb: 90, finishedAt: 61000, estimateMinutes: 2.5, bookedMemoryMb: 150, inputs: {} },
        { command: "./sim 1", state: "running", peakMemoryMb: 70, startedAt: 2000, bookedMemoryMb: 250, inputs: {} },
        { command: "./sim 2", state: "pending", enqueuedAt: 600, bookedMemoryMb: 350, inputs: {} },
        { command: "./sim 3", state: "queued", bookedMemoryMb: null, inputs: {} },
      ]);
      expect(store.taskHistory(2)).toMatchObject([{ state: "running", reason: "started", bookedMemoryMb: 250 }]);
      // The open job takes tasks with inputs from now on.
      const task = { command: "./sim 4", env: {}, fingerprint: "./sim _", cores: 1, memoryMb: 100, gpus: 0, diskMb: 0, inputs: { sim: "bin/sim" } };
      expect(store.appendTasks(1, "later", "hash", () => [task])).toMatchObject({ outcome: "added" });
      expect(store.getTask(5)).toMatchObject({ inputs: { sim: "bin/sim" } });
      const notKnown = { cachedInputTokens: null, cacheWriteTokens: null, costUsd: null };
      expect(store.getAgentRun(1)).toMatchObject({ summary: "Done.", inputTokens: 100, outputTokens: 10, ...notKnown, steps: [{ text: "Done.", inputTokens: 100, outputTokens: 10, ...notKnown }] });
      store.close();
      expect(versionOf(path)).toBe(SCHEMA_VERSION);
      new Store(path).close(); // and is not converted again
    });

    it("has the same tables, columns and indexes afterwards as a new one", () => {
      const { path, db } = version11();
      db.close();
      const fresh = join(tempDir(), "slaim.db");
      for (const p of [path, fresh]) new Store(p).close();
      const shape = (p: string) => {
        const db = new DatabaseSync(p, { readOnly: true });
        const columns = db.prepare(`SELECT m.name AS tableName, c.name, c.type, c."notnull", c.dflt_value, c.pk
          FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type = 'table' ORDER BY 1, 2`).all();
        const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name").all();
        db.close();
        return { columns, indexes };
      };
      expect(shape(path)).toEqual(shape(fresh));
    });

    it("is converted whole or not at all", () => {
      const { path, db } = version11();
      // In the way of the last step of the conversion.
      db.exec("ALTER TABLE tasks ADD COLUMN inputs TEXT");
      db.close();
      expect(() => new Store(path)).toThrow(/duplicate column name/);
      expect(versionOf(path)).toBe(11);
      const after = new DatabaseSync(path, { readOnly: true });
      // Nothing of the steps before it stays.
      expect(after.prepare("SELECT name FROM pragma_table_info('jobs') WHERE name = 'defaultInputs'").all()).toEqual([]);
      after.close();
    });

    it("is converted with what is still in its write-ahead log, as after a crash", () => {
      const { path, db } = version11();
      const store = new Store(path);
      expect(store.countTasks({})).toBe(4);
      store.close();
      db.close();
    });
  });
});
