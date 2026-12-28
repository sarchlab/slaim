import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION, SchemaVersionError, Store } from "../src/db.ts";
import { snapshot } from "../src/policy/tools.ts";
import { machineUse } from "../src/views.ts";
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
    const use = { usedCores: 2, scheduledMemoryMb: 500, load1: 1.5, memoryInUseMb: 800, partition: null };
    store.sampleUsage([{ id: 1, ...use }], 1000);
    store.close();
    const old = new DatabaseSync(path);
    for (const table of ["machine_samples", "source_runs", "source_jobs", "sources"]) old.exec(`DROP TABLE ${table}`);
    old.close();

    const again = new Store(path);
    expect(again.listMachines().map((m) => m.name)).toEqual(["m1"]);
    expect(again.usageHistory(0)).toHaveLength(1);
    expect(again.machineHistory(0)).toEqual({ at: [], machines: {} });
    again.sampleUsage([{ id: 1, ...use }], 1_000_000);
    expect(again.machineHistory(0).machines.m1).toEqual({ usedCores: [2], scheduledMemoryMb: [500], load1: [1.5], memoryInUseMb: [800] });
    again.upsertUser("alice", false);
    const id = again.addSource({ user: "alice", name: "Pool", url: "https://example.com", token: "pool-token" });
    expect(again.listSources()).toMatchObject([{ id, name: "Pool" }]);
    expect(again.openSourceRuns(id)).toEqual([]);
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

  describe("of version 13", () => {
    /** A partition as version 13 kept it. */
    const batch = { partition: "batch", jumpHost: null, setup: "module load slurm", sbatchArgs: null, size: { nodes: 4, idleNodes: 1, largestNodes: [{ cores: 32, memoryMb: 128_000 }], maxMinutes: 1440 } };
    const { idleNodes: _, ...known } = batch.size;
    const fresh = { partition: "long", jumpHost: null, setup: null, sbatchArgs: null, size: null };
    /**
     * A database as version 13 left it: two machines and a third that was removed, a partition and one that was never
     * probed, an open job with a finished, a running, a pending and a queued task, one that waits in Slurm and one that has run there and before on
     * another machine of that name, a run of the agent, a sample of the machines' use, and these rows of `params`.
     */
    const version13 = (params: Record<string, unknown> = {}) => {
      const path = join(tempDir(), "slaim.db");
      const db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(schemaOf("09f4bb9"));
      db.exec(`
        INSERT INTO users (login, isAdmin, createdAt) VALUES ('alice', 1, 1);
        INSERT INTO machines (name, host, sshUser, workDir, status, cores, memoryMb, createdAt) VALUES
          ('m1', 'm1', 'slaim', 'slaim', 'ready', 8, 16000, 1), ('gone', 'gone', 'slaim', 'slaim', 'ready', 8, 16000, 1), ('m3', 'm3', 'runner', 'work', 'ready', 4, 8000, 1);
        INSERT INTO machines (name, host, slurm, workDir, capCores, status, os, arch, cores, memoryMb, gpus, createdAt) VALUES
          ('cluster', 'login', '${JSON.stringify(batch)}', 'slaim', 8, 'ready', 'linux', 'x86_64', 128, 512000, 0, 2400), ('fresh', 'login', '${JSON.stringify(fresh)}', 'slaim', 8, 'unprobed', NULL, NULL, NULL, NULL, NULL, 1);
        INSERT INTO slurm_accounts (user, address, username) VALUES ('alice', 'login:22', 'ada');
        INSERT INTO slurm_access (user, machineId, checkedAt) VALUES ('alice', 4, 1);
        INSERT INTO sessions (user, openingId, createdAt) VALUES ('alice', 1, 1);
        INSERT INTO messages (sessionId, author, text, at) VALUES (1, 'alice', 'soon, please', 1);
        INSERT INTO jobs (user, name, sessionId, token, acceptsTasks, defaultResources, defaultEstimateMinutes, defaultInputs, waitingSince, createdAt)
          VALUES ('alice', 'sweep', 1, 't', 1, '{"cores":1,"memoryMb":100}', 5, '{"sim":"bin/sim"}', 1, 1);
        INSERT INTO tasks (jobId, idx, command, cores, memoryMb, gpus, diskMb, estimateMinutes, fingerprint, commandKey, state, machine, queuePos, enqueuedAt, peakMemoryMb, placedAt, startedAt, finishedAt, bookedMemoryMb) VALUES
          (1, 0, './sim 0', 2, 100, 0, 0, 2.5, './sim _', 'a', 'succeeded', 'm1', NULL, 500, 90, 1000, 1000, 61000, 150),
          (1, 1, './sim 1', 1, 200, 0, 0, NULL, './sim _', 'b', 'running', 'm1', NULL, 500, 70, 2000, 2000, NULL, 250),
          (1, 2, './sim 2', 1, 300, 0, 0, NULL, './sim _', 'c', 'pending', 'm1', 1, 600, NULL, NULL, NULL, NULL, 350),
          (1, 3, './sim 3', 1, 400, 0, 0, NULL, './sim _', 'd', 'queued', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
          (1, 4, './sim 4', 3, 500, 0, 0, NULL, './sim _', 'e', 'running', 'cluster', 1, 700, NULL, 3000, NULL, NULL, 550),
          (1, 5, './sim 5', 2, 500, 0, 0, NULL, './sim _', 'f', 'succeeded', 'cluster', NULL, 700, 90, 3000, 63000, 64000, 550);
        UPDATE tasks SET attempt = 2, node = 'n7' WHERE id = 6;
        INSERT INTO task_events (taskId, jobId, attempt, at, state, reason, machine, bookedMemoryMb) VALUES
          (2, 1, 0, 2000, 'running', 'started', 'm1', 250), (5, 1, 0, 3000, 'running', 'started', 'cluster', 550),
          (6, 1, 0, 2300, 'running', 'started', 'cluster', 550), (6, 1, 0, 2350, 'queued', 'machine_lost', 'cluster', 550),
          (6, 1, 1, 2500, 'running', 'started', 'cluster', 550), (6, 1, 1, 2600, 'queued', 'process_gone', 'cluster', 550), (6, 1, 2, 3000, 'running', 'started', 'cluster', 550);
        INSERT INTO agent_runs (startedAt, finishedAt, attempt, provider, model, instructions, prompt, summary) VALUES (1, 3, 1, 'openai', 'some-model', 'i', 'p', 'Done.');
        INSERT INTO agent_steps (runId, step, at, text, toolCalls, inputTokens, outputTokens) VALUES (1, 1, 2, 'Done.', '[]', 100, 10);
        INSERT INTO usage_samples (at, running, waiting) VALUES (5000, 1, 2);
        INSERT INTO machine_samples (at, machineId, usedCores, scheduledMemoryMb, load1, memoryInUseMb) VALUES (5000, 1, 1, 250, 0.5, 900), (5000, 3, 0, 0, 0, 100);
        INSERT INTO machine_samples (at, machineId, usedCores, scheduledMemoryMb, waitingCores, nodes, idleNodes) VALUES (5000, 4, 3, 550, 3, 4, 1);
        DELETE FROM machines WHERE name = 'gone';
        PRAGMA user_version = 13;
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
      const { path, db } = version13(others);
      db.close();
      const store = new Store(path);
      for (const [key, value] of Object.entries(others)) expect(store.getParam(key), key).toEqual(value);
      expect(store.getUser("alice")).toMatchObject({ isAdmin: true });
      const size = { ...known, freeCores: null, hourStartsAt: null, longestStartsAt: null };
      expect(store.listMachines()).toMatchObject([
        { id: 4, name: "cluster", sshUser: null, capCores: 8, status: "ready", cores: 128, memoryMb: 512_000 },
        { id: 5, name: "fresh", sshUser: null, slurm: fresh, status: "unprobed" },
        { id: 1, name: "m1", sshUser: "slaim", workDir: "slaim", slurm: null, status: "ready", cores: 8, memoryMb: 16000 },
        { id: 3, name: "m3", sshUser: "runner", workDir: "work", slurm: null, status: "ready", cores: 4, memoryMb: 8000 },
      ]);
      expect(store.getMachine("cluster")!.slurm).toEqual({ ...batch, size });
      expect(store.hasSlurmAccess({ id: 4 }, "alice")).toBe(true);
      // What refers to machines still does.
      const { at, machines } = store.machineHistory(0);
      expect(at).toEqual([5000]);
      expect(machines).toEqual({
        m1: { usedCores: [1], scheduledMemoryMb: [250], load1: [0.5], memoryInUseMb: [900] },
        m3: { usedCores: [0], scheduledMemoryMb: [0], load1: [0], memoryInUseMb: [100] },
        cluster: { usedCores: [3], scheduledMemoryMb: [550], load1: [null], memoryInUseMb: [null], partition: { waitingCores: [3], takenCores: [null] } },
      });
      expect(store.getJobSummary(1)).toMatchObject({
        name: "sweep", intent: "soon, please", defaultResources: { cores: 1, memoryMb: 100 }, defaultEstimateMinutes: 5,
        defaultInputs: { sim: "bin/sim" }, taskCounts: { succeeded: 2, running: 2, pending: 1, queued: 1 }, waitingInSlurm: 1,
      });
      expect(store.listTasks({ jobId: 1, limit: 10 })).toMatchObject([
        { command: "./sim 0", state: "succeeded", peakMemoryMb: 90, finishedAt: 61000, estimateMinutes: 2.5, bookedMemoryMb: 150, inputs: {}, node: null },
        { command: "./sim 1", state: "running", peakMemoryMb: 70, startedAt: 2000, bookedMemoryMb: 250, waitsInSlurm: false, node: null },
        { command: "./sim 2", state: "pending", enqueuedAt: 600, bookedMemoryMb: 350, inputs: {} },
        { command: "./sim 3", state: "queued", bookedMemoryMb: null, inputs: {} },
        { command: "./sim 4", state: "running", placedAt: 3000, startedAt: null, bookedMemoryMb: 550, waitsInSlurm: true, node: null, slurmReason: null, slurmStartsAt: null },
        { command: "./sim 5", state: "succeeded", node: "n7" },
      ]);
      const notRecorded = { askedMinutes: null, expectedWaitMs: null };
      const history = (id: number) => store.taskHistory(id).map(({ reason, at, waitedMs, node }) => [reason, at, waitedMs, node]);
      expect(store.taskHistory(2)).toMatchObject([{ state: "running", reason: "started", bookedMemoryMb: 250, waitedMs: null, ...notRecorded }]);
      // Of an attempt that is over nobody knows whether Slurm had started it.
      expect([history(5), history(6)]).toEqual([
        [["handed_to_slurm", 3000, null, null]],
        [["started", 2300, null, null], ["machine_lost", 2350, null, null], ["handed_to_slurm", 2500, null, null], ["process_gone", 2600, null, null], ["started", 63000, 60000, "n7"]],
      ]);
      expect(store.slurmStarts("cluster", 0, 10)).toEqual([{ at: 63000, jobId: 1, tasks: 1, cores: 2, waitedMs: 60000, ...notRecorded }]);
      // Until the partition is probed again, no one stumbles over what is not known of it.
      expect(machineUse(store).find((m) => m.id === 4)).toMatchObject({ usedCores: 3, partition: { waitingCores: 3, takenCores: null } });
      expect(snapshot(store).machines.find((m) => m.name === "cluster")).toMatchObject({
        slurm: { nodes: 4, freeCores: null, expectedWaitMinutes: { askingForAnHour: null, askingForTheLongest: null }, maxMinutes: 1440, waitingInSlurm: 1, users: ["alice"] },
      });
      store.deleteMachine("m3");
      expect(Object.keys(store.machineHistory(0).machines).sort()).toEqual(["cluster", "m1"]);
      const notKnown = { cachedInputTokens: null, cacheWriteTokens: null, costUsd: null };
      expect(store.getAgentRun(1)).toMatchObject({ summary: "Done.", inputTokens: 100, outputTokens: 10, ...notKnown, steps: [{ text: "Done.", inputTokens: 100, outputTokens: 10, ...notKnown }] });
      store.close();
      expect(versionOf(path)).toBe(SCHEMA_VERSION);
      new Store(path).close(); // and is not converted again
    });

    it("has the same tables, columns and indexes afterwards as a new one", () => {
      const { path, db } = version13();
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
      const { path, db } = version13();
      // In the way of a late step of the conversion.
      db.exec("ALTER TABLE machine_samples ADD COLUMN takenCores INTEGER");
      db.close();
      expect(() => new Store(path)).toThrow(/duplicate column name/);
      expect(versionOf(path)).toBe(13);
      const after = new DatabaseSync(path, { readOnly: true });
      // Nothing of the steps before it stays.
      expect(after.prepare("SELECT nodes, idleNodes FROM machine_samples WHERE machineId = 4").all()).toEqual([{ nodes: 4, idleNodes: 1 }]);
      expect(after.prepare("SELECT slurm FROM machines WHERE id = 4").all()).toEqual([{ slurm: JSON.stringify(batch) }]);
      after.close();
    });

    it("is converted with what is still in its write-ahead log, as after a crash", () => {
      const { path, db } = version13();
      const store = new Store(path);
      expect(store.countTasks({})).toBe(6);
      store.close();
      db.close();
    });
  });
});
