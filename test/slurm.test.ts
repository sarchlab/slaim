import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { admits } from "../src/db.ts";
import { PartitionError, type PartitionSize } from "../src/executor/types.ts";
import { FakeExecutor } from "../src/executor/fake.ts";
import { snapshot } from "../src/policy/tools.ts";
import { anySize, dir, job, newJob, startOn, tempDir, testCluster, turnAgent, type TestCluster } from "./helpers.ts";
import { call, say, scripted } from "./model.ts";

const LOGIN = "login:22";
const MINUTE = 60_000;

/** A head to which an admin has added the partition `batch` of a cluster, as `cluster`. Time stands still but for `pass`. */
async function withPartition(size: Partial<PartitionSize> = {}, extra: Record<string, unknown> = {}, options: Parameters<typeof testCluster>[0] = {}) {
  const c = testCluster(options);
  const login = c.executor.addCluster("login", { batch: size, other: {} });
  const added = await add(c, "cluster", "batch", extra);
  if (added.status !== 201) throw new Error(JSON.stringify(added.body));
  return { ...c, login };
}
const add = (c: TestCluster, name: string, partition: string, extra: Record<string, unknown> = {}) =>
  c.api("admin", "POST", "/api/admin/machines", { name, host: "login", capCores: 8, slurm: { partition }, ...extra });

/** What the head keeps the private half of a user's key in. */
const keyOf = (c: TestCluster, user: string) => join(c.dataDir, "user_keys", user, "id_ed25519");
type Slurm = Awaited<ReturnType<typeof withPartition>>;
/** What a user does: enters their account, puts the key they are shown into it, and has slaim look again. */
async function connect(c: Slurm, user: string, username = `${user}-hpc`) {
  await c.api(user, "PUT", `/api/slurm/${LOGIN}`, { username });
  c.login.slurm.keys.set(username, [keyOf(c, user)]);
  return c.api(user, "POST", `/api/slurm/${LOGIN}/check`);
}
/** Time goes by, and the monitor ticks at its end. */
const pass = async (c: TestCluster, ms: number) => {
  vi.setSystemTime(Date.now() + ms);
  await c.tick();
};
/** Holds the checks of accounts on a partition back until `go`. */
function holdChecks(c: TestCluster, partition: string) {
  let go!: () => void;
  const held = new Promise<void>((resolve) => (go = resolve));
  const check = c.executor.checkAccess.bind(c.executor);
  const spy = vi.spyOn(c.executor, "checkAccess").mockImplementation(async (target) => {
    if (target.slurm!.partition === partition) await held;
    return check(target);
  });
  return { go, spy };
}
const task = async (c: TestCluster, id: number) => (await c.api("admin", "GET", `/api/tasks/${id}`)).body;
const reasons = async (c: TestCluster, id: number) => (await c.api("admin", "GET", `/api/tasks/${id}/history`)).body.map((e: { reason: string }) => e.reason);
const machine = async (c: TestCluster, name = "cluster") => (await c.api("alice", "GET", "/api/machines")).body.find((m: { name: string }) => m.name === name);

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

describe("adding a partition of a Slurm cluster", () => {
  it("takes what a partition has, and refuses what it has not", async () => {
    const c = testCluster();
    const refused = async (extra: Record<string, unknown>, why: RegExp) => {
      const { status, body } = await add(c, "cluster", "batch", extra);
      expect(status).toBe(400);
      expect(body.error).toMatch(why);
    };
    await refused({ sshUser: "slaim" }, /each user connects an account of their own/);
    await refused({ capCores: undefined }, /how many cores Slaim may take there/);
    await refused({ capCores: 1.5 }, /whole cores only/);
    await refused({ capGpus: 1 }, /does not use the GPUs/);
    await refused({ slurm: { partition: "a b" } }, /not a partition's name/);
    await refused({ slurm: { partition: "batch", setup: "one\ntwo" } }, /a single line/);
    await refused({ slurm: {} }, /partition/);
    await refused({ workDir: "/scratch/slaim" }, /must contain \{user\}.*all accounts would share one directory/);
    for (const workDir of ["/scratch/../{user}", "/scratch/./{user}", "/scratch//{user}", "/scratch/{user}/", "/{user", "/scratch/{user}/$HOME", "/scratch/{user}/{job}", "~/slaim", "../slaim", "{user}/slaim", ""]) {
      await refused({ workDir }, workDir === "/{user" ? /must contain \{user\}/ : /must be a path of letters.* relative to the homes or absolute with \{user\} in it/);
    }
    for (const jumpHost of ["-oProxyCommand=x", "a b", "$(id)", "me@-gate", "-l@gate", "gate:", "gate:22:22", "fe80::1", "a@b@gate", ""]) {
      await refused({ slurm: { partition: "batch", jumpHost } }, /not of the form \[user@\]host\[:port\]/);
    }
    // Of other machines it is in the home.
    const overSsh = await c.api("admin", "POST", "/api/admin/machines", { name: "m1", workDir: "/scratch/{user}/slaim" });
    expect(overSsh).toMatchObject({ status: 400, body: { error: expect.stringContaining("must be a relative path") } });
    const slurm = { partition: "batch", setup: ". /etc/profile; module load slurm", sbatchArgs: "--qos=low" };
    const { status, body } = await add(c, "cluster", "batch", { slurm });
    expect(status).toBe(201);
    expect(body).toMatchObject({ sshUser: null, slurm: { ...slurm, jumpHost: null, size: null }, capCores: 8, status: "unprobed", error: null, inSlurm: { accounts: { connected: 0, working: 0 } } });
  });

  it("goes through a jump host if it has one, the same for all partitions at one address", async () => {
    const c = testCluster();
    c.executor.addCluster("login", { batch: {}, other: {} });
    const added = async (name: string, jumpHost?: string, extra = {}) => (await add(c, name, "batch", { slurm: { partition: "batch", jumpHost }, ...extra })).body;
    expect((await added("p1", "gate")).slurm.jumpHost).toEqual({ user: "slaim", host: "gate", port: null });
    expect((await added("p2", "slaim@gate")).name).toBe("p2");
    for (const other of [undefined, "me@gate", "gate:2222", "gate2"]) {
      expect((await added("p3", other)).error).toBe("for p1, Slaim reaches login:22 through slaim@gate:22: it must be the same for all partitions at one address");
    }
    // Another port is another address.
    expect((await added("p4", "me.too@[fe80::1]:2222", { port: 2222 })).slurm.jumpHost).toEqual({ user: "me.too", host: "fe80::1", port: 2222 });

    const target = vi.spyOn(c.executor, "checkAccess");
    await c.api("alice", "PUT", `/api/slurm/${LOGIN}`, { username: "ada" });
    expect(target.mock.calls[0]![0]).toMatchObject({ user: "ada", host: "login", keyPath: keyOf(c, "alice"), jumpHost: { user: "slaim", host: "gate", port: null } });
  });

  it("uses a work directory outside of the homes under each account's own name, whatever it does there", async () => {
    const c = await withPartition({}, { workDir: "/scratch/{user}.lab/{user}/slaim" });
    const spies = (["checkAccess", "probe", "startTask", "poll", "listFiles"] as const).map((name) => vi.spyOn(c.executor, name));
    await connect(c, "alice", "ada");
    await connect(c, "bob");
    for (const user of ["alice", "bob"]) await c.api(user, "POST", "/api/jobs", job(1));
    for (const id of [1, 2]) c.enqueue(id, "cluster");
    await c.tick();
    await pass(c, MINUTE);
    await c.api("bob", "GET", "/api/tasks/1/files"); // of alice's task
    const targets = spies.map((spy) => spy.mock.calls.map(([target]) => target));
    const [, , started, polled, listed] = targets.map((ts) => ts.map((t) => t.user).sort());
    expect({ started, polled, listed }).toEqual({ started: ["ada", "bob-hpc"], polled: ["ada", "bob-hpc"], listed: ["ada"] });
    for (const { user, workDir, slurm } of targets.flat()) {
      expect([workDir, slurm!.ownDir]).toEqual([`/scratch/${user}.lab/${user}/slaim`, `/scratch/${user}.lab`]);
    }
    // It is shown to everybody as the admin has entered it.
    expect(await machine(c)).toMatchObject({ workDir: "/scratch/{user}.lab/{user}/slaim" });
    c.executor.end(dir("1-0"), "directory_not_seen");
    await pass(c, MINUTE);
    expect((await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions[0].error).toMatch(/do not see the work directory, \/scratch\/\{user\}\.lab\/\{user\}\/slaim: it must/);
  });

  it("waits, which is no failure, until somebody has an account there that works", async () => {
    const c = await withPartition();
    await pass(c, 5 * MINUTE);
    expect(await machine(c)).toMatchObject({ status: "unprobed", error: null });
    await c.api("alice", "PUT", `/api/slurm/${LOGIN}`, { username: "ada" }); // her key is not there yet
    await pass(c, 5 * MINUTE);
    expect(await machine(c)).toMatchObject({ status: "unprobed", error: null, inSlurm: { accounts: { connected: 1, working: 0 } } });
    expect((await c.api("alice", "GET", "/api/cluster/summary")).body.attention).toEqual([]);

    await connect(c, "alice", "ada");
    expect(await machine(c)).toMatchObject({
      status: "ready", error: null, os: "linux", arch: "x86_64", cores: 128, memoryMb: 512_000, gpus: 0, load1: null, freeMemoryMb: null,
      capacity: { cores: 8 }, slurm: { size: { nodes: 4, freeCores: 128, maxMinutes: 1440 } }, inSlurm: { accounts: { connected: 1, working: 1 } },
    });
  });

  it("looks at once at the accounts that users have there already", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await c.api("bob", "PUT", `/api/slurm/${LOGIN}`, { username: "bob-hpc" });
    expect((await add(c, "second", "other")).body).toMatchObject({ status: "ready", inSlurm: { accounts: { connected: 2, working: 1 } } });
    expect((await add(c, "third", "nosuch")).body).toMatchObject({ status: "unprobed", error: "Slurm has no partition nosuch there" });
  });

  it("says so if it was removed while the accounts there were looked at, whatever has its name by then", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    const { go, spy } = holdChecks(c, "other");
    const first = add(c, "second", "other");
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    expect((await c.api("admin", "DELETE", "/api/admin/machines/second")).status).toBe(200);
    expect((await add(c, "second", "batch")).body).toMatchObject({ status: "ready", slurm: { partition: "batch" } });
    go();
    expect(await first).toMatchObject({ status: 409, body: { error: "machine second was removed or changed while it was being probed" } });
  });

  it("does not change its account or directory, which are not slaim's, nor take its name for a machine that joins", async () => {
    const c = await withPartition();
    const { status, body } = await c.api("admin", "POST", "/api/admin/machines/cluster/ssh", { workDir: "x" });
    expect([status, body.error]).toEqual([409, expect.stringContaining("remove it and add it again")]);
    const asks = new URLSearchParams({ name: "cluster", address: "login", hostKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"A".repeat(43)}` });
    const code = await (await c.slaim.app.request("/api/join", { method: "POST", body: asks })).text();
    const path = `/api/admin/join-requests/${code}`;
    expect((await c.api("admin", "GET", path)).body.conflict).toMatch(/Another machine named cluster is registered/);
    expect((await c.api("admin", "POST", `${path}/approve`)).status).toBe(409);
  });
});

describe("a user's own account on a cluster", () => {
  it("gets a key of its own when it is connected, and works once that is in place", async () => {
    const c = await withPartition();
    expect((await c.api("alice", "GET", "/api/slurm")).body).toEqual({
      publicKey: null,
      clusters: [{ address: LOGIN, username: null, account: null, partitions: [{ machine: "cluster", partition: "batch", works: false, error: null, checkedAt: null }] }],
    });
    const { status, body } = await c.api("alice", "PUT", `/api/slurm/${LOGIN}`, { username: "ada", account: "lab-1" });
    expect(status).toBe(200);
    expect(body.publicKey).toMatch(/^ssh-ed25519 \S+ slaim:alice$/);
    expect(body.clusters).toEqual([
      { address: LOGIN, username: "ada", account: "lab-1", partitions: [{ machine: "cluster", partition: "batch", works: false, error: "ada@login: Permission denied (publickey).", checkedAt: Date.now() }] },
    ]);
    expect(statSync(keyOf(c, "alice")).mode & 0o777).toBe(0o600);
    expect(statSync(join(c.dataDir, "user_keys", "alice")).mode & 0o777).toBe(0o700);

    c.login.slurm.keys.set("ada", [keyOf(c, "alice")]);
    const again = (await c.api("alice", "POST", `/api/slurm/${LOGIN}/check`)).body;
    expect(again.clusters[0].partitions).toEqual([{ machine: "cluster", partition: "batch", works: true, error: null, checkedAt: Date.now() }]);
    expect(again.publicKey).toBe(body.publicKey);
    // Another user has another key.
    await c.api("bob", "PUT", `/api/slurm/${LOGIN}`, { username: "ada" });
    const bobs = (await c.api("bob", "GET", "/api/slurm")).body;
    expect(bobs.publicKey).not.toBe(body.publicKey);
    expect(bobs.clusters[0].partitions[0]).toMatchObject({ works: false, error: expect.stringContaining("Permission denied") });
  });

  it("takes only names that neither ssh nor a shell could take for anything else, at the address of a partition", async () => {
    const c = await withPartition();
    for (const name of ["-oProxyCommand=x", "a b", "a;b", "$(id)", "a/b", "", "a\nb", ".", ".."]) {
      expect((await c.api("alice", "PUT", `/api/slurm/${LOGIN}`, { username: name })).status, name).toBe(400);
      expect((await c.api("alice", "PUT", `/api/slurm/${LOGIN}`, { username: "ada", account: name })).status, name).toBe(400);
    }
    expect((await c.api("alice", "PUT", "/api/slurm/elsewhere:22", { username: "ada" })).status).toBe(404);
    expect((await c.api("alice", "POST", `/api/slurm/${LOGIN}/check`)).status).toBe(404);
    expect((await c.api(null, "GET", "/api/slurm")).status).toBe(401);
    expect(existsSync(join(c.dataDir, "user_keys"))).toBe(false);
  });

  it("is seen by its user and by admins only, and so is what goes wrong with it", async () => {
    const c = await withPartition();
    await c.api("alice", "PUT", `/api/slurm/${LOGIN}`, { username: "ada" });
    for (const path of ["/api/machines", "/api/slurm", "/api/cluster/summary"]) expect(JSON.stringify((await c.api("bob", "GET", path)).body)).not.toContain("ada");
    expect((await c.api("bob", "GET", "/api/admin/machines/cluster/accounts")).status).toBe(403);
    expect((await c.api("admin", "GET", "/api/admin/machines/cluster/accounts")).body).toEqual([
      { user: "alice", address: LOGIN, username: "ada", account: null, error: "ada@login: Permission denied (publickey).", checkedAt: Date.now() },
    ]);

    // What everybody may read of a task is read through its owner's account.
    await connect(c, "alice", "ada");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "cluster");
    await c.slaim.dispatcher.settled();
    c.executor.task(dir("1-0"))!.files.set("stdout", "hello");
    expect((await c.api("bob", "GET", "/api/tasks/1/files/stdout")).body).toBe("hello");
    c.login.slurm.keys.clear();
    expect((await c.api("bob", "GET", "/api/tasks/1/files")).body).toEqual({ error: "cannot read from the worker" });
    expect((await c.api("alice", "GET", "/api/tasks/1/files")).body.error).toContain("ada@login: Permission denied");
  });

  it("is tried again now and then while it does not work, but only by its check, so that no cluster shuts the head out", async () => {
    const c = await withPartition();
    await add(c, "second", "other");
    await c.api("alice", "PUT", `/api/slurm/${LOGIN}`, { username: "ada" });
    const logins = vi.spyOn(c.executor, "checkAccess");
    const probes = vi.spyOn(c.executor, "probe");
    for (let i = 0; i < 4; i++) await pass(c, MINUTE);
    expect(logins).toHaveBeenCalledTimes(0);
    await pass(c, MINUTE);
    expect(logins).toHaveBeenCalledTimes(1); // for both partitions
    expect(probes).toHaveBeenCalledTimes(0);
    c.login.slurm.keys.set("ada", [keyOf(c, "alice")]);
    await pass(c, 5 * MINUTE);
    expect((await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions).toMatchObject([{ works: true }, { works: true }]);
    logins.mockClear();
    await pass(c, 60 * MINUTE);
    expect(logins).toHaveBeenCalledTimes(0); // it works
  });

  it("counts as refused only if ssh says so of this very account", async () => {
    const c = await withPartition();
    await connect(c, "alice", "ada");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "cluster");
    await c.tick();
    const { polls } = c.login.slurm;
    for (const [said, goesOn] of [
      ["the head does not get through the jump host gate to login, which is no fault of the account there: slaim@gate: Permission denied (publickey).", true],
      ["mkdir: cannot create directory '/home/ada/slaim': Permission denied (disk full?)", true],
      ["command on login failed (exit 255): ada@login: Permission denied (publickey,password).", false],
    ] as const) {
      c.slaim.store.setSlurmAccess(c.slaim.store.getMachine("cluster")!, "alice", said);
      polls.length = 0;
      await pass(c, MINUTE);
      expect(polls, said).toHaveLength(goesOn ? 1 : 0);
    }
  });

  it("may not be changed or removed while tasks run under it; what is left to kill can be given up", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await connect(c, "bob");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "cluster");
    await c.slaim.dispatcher.settled();
    const change = () => c.api("alice", "PUT", `/api/slurm/${LOGIN}`, { username: "other" });
    const remove = (query = "") => c.api("alice", "DELETE", `/api/slurm/${LOGIN}${query}`);
    const removeUser = (query = "") => c.api("admin", "DELETE", `/api/admin/users/alice${query}`);
    for (const attempt of [change, remove, () => remove("?force=true"), removeUser, () => removeUser("?force=true")]) {
      expect(await attempt()).toMatchObject({ status: 409, body: { error: "tasks of alice are still running, or wait in Slurm: 1 at login:22. Cancel them or wait until they are over." } });
    }
    expect((await c.api("alice", "PUT", `/api/slurm/${LOGIN}`, { username: "alice-hpc" })).status).toBe(200); // nothing new
    expect((await c.api("bob", "DELETE", `/api/slurm/${LOGIN}`)).status).toBe(200);

    c.login.reachable = false;
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    await c.tick();
    for (const attempt of [change, remove, removeUser]) expect(await attempt()).toMatchObject({ status: 409, body: { error: expect.stringContaining("may still be running") } });
    expect((await remove("?force=true")).body.clusters).toMatchObject([{ username: null }]);
    await c.tick();
    expect(c.slaim.store.pendingKills("cluster")).toEqual([]);
  });

  it("is given up with its user only once the admin has been told of every cluster where something is left to kill", async () => {
    const c = await withPartition();
    const second = c.executor.addCluster("second", { batch: {} });
    await add(c, "far", "batch", { host: "second" });
    await connect(c, "alice");
    await c.api("alice", "PUT", "/api/slurm/second:22", { username: "ada" });
    second.slurm.keys.set("ada", [keyOf(c, "alice")]);
    await c.api("alice", "POST", "/api/slurm/second:22/check");
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.api("alice", "POST", "/api/jobs", job(2));
    c.enqueue(1, "cluster");
    c.enqueue(2, "far");
    await c.slaim.dispatcher.settled();
    c.login.reachable = second.reachable = false;
    const remove = async (query = "") => (await c.api("admin", "DELETE", `/api/admin/users/alice${query}`)).body;
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    // What runs is in the way wherever it runs, also if the first address has only kills left.
    expect((await remove("?force=true")).error).toBe("tasks of alice are still running, or wait in Slurm: 2 at second:22. Cancel them or wait until they are over.");
    await c.api("alice", "POST", "/api/jobs/2/cancel");
    await c.tick();
    expect((await remove()).error).toBe(
      "cancelled or lost tasks of alice may still be running: 1 at login:22, 2 at second:22. Slaim cancels them when it next gets there. Wait, or use ?force=true if all that is named here is gone for good.",
    );
    expect(await remove("?force=true")).toEqual({ ok: true });
  });

  it("goes with its user, and so does their key", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    expect(existsSync(keyOf(c, "alice"))).toBe(true);
    expect((await c.api("admin", "DELETE", "/api/admin/users/alice")).status).toBe(200);
    expect(existsSync(join(c.dataDir, "user_keys", "alice"))).toBe(false);
    expect((await c.api("admin", "GET", "/api/admin/machines/cluster/accounts")).body).toEqual([]);
  });
});

describe("tasks on a partition", () => {
  it("run under their owner's account, with whole cores and what is booked, and wait in Slurm first", async () => {
    const c = await withPartition({ freeCores: 100 }, { slurm: { partition: "batch", setup: "module load slurm", sbatchArgs: "--qos=low" } });
    await connect(c, "alice");
    await connect(c, "bob");
    await c.api("alice", "PUT", `/api/slurm/${LOGIN}`, { username: "alice-hpc", account: "lab-1" });
    await c.api("alice", "POST", "/api/jobs", job(1, { resources: { cores: 1.5, memoryMb: 1000 } }));
    await c.api("bob", "POST", "/api/jobs", job(1));
    c.enqueue(1, "cluster");
    c.enqueue(2, "cluster");
    await c.slaim.dispatcher.settled();
    expect(c.executor.task(dir("1-0"))).toMatchObject({
      spec: { cores: 1.5, memoryMb: 1000, minutes: 1440 },
      job: { username: "alice-hpc", slurm: { partition: "batch", setup: "module load slurm", sbatchArgs: "--qos=low", account: "lab-1", maxMinutes: 1440 } },
    });
    expect(c.executor.task(dir("2-0", 2, "bob"))).toMatchObject({ job: { username: "bob-hpc", slurm: { account: null } } });

    await c.tick();
    expect(await task(c, 1)).toMatchObject({ state: "running", waitsInSlurm: true, startedAt: null, node: null });
    expect((await c.api("alice", "GET", "/api/jobs/1")).body).toMatchObject({ state: "running", waitingInSlurm: 1 });
    expect((await c.api("alice", "GET", "/api/jobs/1/summary")).body).toMatchObject({ waitingInSlurm: 1 });
    expect((await c.api("alice", "GET", "/api/cluster/summary")).body.tasks).toMatchObject({ running: 2, waitingInSlurm: 2 });
    expect(await machine(c)).toMatchObject({ runningTasks: 2, usedCores: 3, inSlurm: { waitingTasks: 2, waitingCores: 3 } });

    c.executor.run(dir("1-0"), "node7", 40_000);
    await pass(c, MINUTE);
    // Slurm knows since when: a poll a minute does not.
    expect(await task(c, 1)).toMatchObject({ state: "running", waitsInSlurm: false, startedAt: Date.now() - 40_000, node: "node7" });
    expect(await machine(c)).toMatchObject({ inSlurm: { waitingTasks: 1, waitingCores: 1 } });
    c.slaim.store.sampleUsage((await import("../src/views.ts")).machineUse(c.slaim.store));
    expect((await c.api("alice", "GET", "/api/machines/history")).body.machines.cluster).toEqual({
      usedCores: [3], scheduledMemoryMb: [2000], load1: [null], memoryInUseMb: [null], partition: { waitingCores: [1], takenCores: [28] },
    });

    c.executor.finish(dir("1-0"), 0);
    c.executor.task(dir("1-0"))!.status.ranMs = 70_000;
    await pass(c, MINUTE);
    const done = await task(c, 1);
    expect(done).toMatchObject({ state: "succeeded", node: "node7", waitsInSlurm: false });
    expect(done.finishedAt - done.startedAt).toBe(70_000);
  });

  it("are handed over up to the core limit, whoever they belong to, those that wait in Slurm among them; its load, its memory and a kill to deliver hold none back", async () => {
    const c = await withPartition({}, { capCores: 4 });
    await connect(c, "alice");
    await connect(c, "bob");
    await c.api("alice", "POST", "/api/jobs", job(3));
    await c.api("bob", "POST", "/api/jobs", job(3, { resources: { cores: 1, memoryMb: 100_000 } }));
    c.enqueue(1, "cluster");
    c.enqueue(2, "cluster");
    await c.tick();
    expect((await c.api("alice", "GET", "/api/jobs/1")).body.taskCounts).toEqual({ running: 3 });
    expect((await c.api("alice", "GET", "/api/jobs/2")).body.taskCounts).toEqual({ running: 1, pending: 2 });
    // alice's kill does not get through, as her account is closed.
    c.login.slurm.keys.delete("alice-hpc");
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    await c.tick();
    expect(c.slaim.store.pendingKills("cluster")).toHaveLength(3);
    expect((await c.api("alice", "GET", "/api/jobs/2")).body.taskCounts).toEqual({ running: 3 });
  });

  it("go on if the core limit is lowered, also those that wait in Slurm; a partition has one of whole cores, and none of GPUs", async () => {
    const c = await withPartition({}, { capCores: 4 });
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(6));
    c.enqueue(1, "cluster");
    await c.slaim.dispatcher.settled();
    const setLimits = (capCores: number | null, capGpus: number | null = null) => c.api("admin", "PUT", "/api/admin/machines/cluster/limits", { capCores, capMemoryMb: null, capGpus });
    for (const [refused, why] of [[setLimits(null), "is needed for a partition"], [setLimits(1.5), "whole cores only"], [setLimits(4, 0), "does not use the GPUs"]] as const) {
      expect(await refused).toMatchObject({ status: 400, body: { error: expect.stringContaining(why) } });
    }
    expect((await setLimits(5)).body).toMatchObject({ runningTasks: 5, capCores: 5 });
    await c.slaim.dispatcher.settled();
    expect((await setLimits(2)).body).toMatchObject({ runningTasks: 5, inSlurm: { waitingTasks: 5 }, queue: { tasks: 1 } });
    await pass(c, MINUTE);
    expect((await c.api("alice", "GET", "/api/jobs/1")).body.taskCounts).toEqual({ running: 5, pending: 1 });
  });

  it("fit if one of its nodes is large enough, within the admin's limits", async () => {
    const c = await withPartition({ largestNodes: [{ cores: 32, memoryMb: 64_000 }, { cores: 8, memoryMb: 512_000 }] }, { capCores: 16, capMemoryMb: 300_000 });
    await connect(c, "alice");
    const fits = async (cores: number, memoryMb: number) => {
      const { id } = (await c.api("alice", "POST", "/api/jobs", job(1, { resources: { cores, memoryMb } }))).body;
      return c.enqueue(id, "cluster") === 1;
    };
    expect(await fits(16, 64_000)).toBe(true);
    expect(await fits(8, 300_000)).toBe(true);
    expect(await fits(9, 65_000)).toBe(false); // no node has both
    expect(await fits(17, 1000)).toBe(false);
    expect(await fits(1, 300_001)).toBe(false);
  });

  it("cannot be put there for a user without an account that works", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await c.api("bob", "POST", "/api/jobs", job(1));
    c.enqueue(1, "cluster"); // past the agent, whose tool refuses it
    await c.slaim.dispatcher.settled();
    expect(await task(c, 1)).toMatchObject({ state: "queued", machine: null });
    expect(await reasons(c, 1)).toEqual(["submitted", "enqueued", "access_lost"]);
  });

  it("are asked about once a minute for each user, and at once if one is to be killed", async () => {
    const c = await withPartition();
    await c.addMachine("m1");
    await connect(c, "alice");
    await connect(c, "bob");
    await c.api("alice", "POST", "/api/jobs", job(3));
    c.enqueue(1, "cluster");
    const { polls } = c.login.slurm;
    await c.tick();
    await c.tick();
    expect(polls).toEqual(["alice-hpc"]);
    for (let i = 0; i < 5; i++) await pass(c, 10_000);
    expect(polls).toHaveLength(1);
    await pass(c, 10_000);
    expect(polls).toHaveLength(2);

    await pass(c, 10_000);
    await c.api("alice", "POST", "/api/tasks/2/cancel");
    await c.slaim.monitor.settled();
    expect(polls).toHaveLength(3);
    expect(c.login.killed).toEqual([dir("2-0")]);
  });

  // "alice" comes before "bob" wherever one follows the other.
  it.each(["checkAccess", "probe", "poll"] as const)("do not wait for another user's account that does not answer: %s", async (method) => {
    const c = await withPartition();
    for (const [i, user] of ["alice", "bob"].entries()) {
      await connect(c, user);
      await c.api(user, "POST", "/api/jobs", job(1));
      c.enqueue(i + 1, "cluster");
    }
    await c.tick();
    // Only an account that did not work is checked again.
    if (method === "checkAccess") c.slaim.store.setSlurmAccess(c.slaim.store.getMachine("cluster")!, "alice", "sbatch: error: Unable to contact slurm controller");
    let go!: () => void;
    const held = new Promise<void>((resolve) => (go = resolve));
    const real = c.executor[method].bind(c.executor) as (...args: unknown[]) => Promise<never>;
    const holding = vi.fn();
    vi.spyOn(c.executor, method as "poll").mockImplementation(async (target, ...args) => {
      if (target.user === "alice-hpc") await (holding(), held);
      return real(target, ...args);
    });
    const passed = pass(c, 5 * MINUTE);
    await vi.waitFor(() => expect(holding).toHaveBeenCalled());

    await c.api("bob", "POST", "/api/jobs/2/cancel");
    await vi.waitFor(() => expect(c.login.killed).toEqual([dir("2-0", 2, "bob")]));
    expect(holding).toHaveBeenCalledTimes(1);
    // The head does not go down in the middle of it.
    let stopped = false;
    const stopping = c.slaim.monitor.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    go();
    await Promise.all([stopping, passed]);
  });

  it("make room for the next as soon as it is known that they are over, however long the answer took", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(2, { resources: { cores: 8, memoryMb: 1000 } }));
    c.enqueue(1, "cluster");
    await c.tick();
    c.executor.finish(dir("1-0"), 0);
    let go!: () => void;
    const held = new Promise<void>((resolve) => (go = resolve));
    const poll = c.executor.poll.bind(c.executor);
    const spy = vi.spyOn(c.executor, "poll").mockImplementation(async (...args) => (await held, poll(...args)));
    const passed = pass(c, MINUTE);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    await c.slaim.monitor.requestSchedule(); // so that the pass that this tick began with is over
    expect(await task(c, 2)).toMatchObject({ state: "pending" });
    go();
    await passed;
    expect(await task(c, 1)).toMatchObject({ state: "succeeded" });
    expect(await task(c, 2)).toMatchObject({ state: "running" });
  });

  it("stay as they are if a poll has no time for them, and come first in the next ones, so that each has its turn", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(5));
    c.enqueue(1, "cluster");
    await c.tick();
    const dirs = [1, 2, 3, 4, 5].map((id) => dir(`${id}-0`));
    c.executor.task(dirs[4]!)!.status = { state: "waiting", peakMemoryMb: null, reason: "Priority" };
    await pass(c, MINUTE);
    const poll = c.executor.poll.bind(c.executor);
    const asked: string[] = [];
    // It gets to two of them each time, but for the third time, when there is no answer at all.
    vi.spyOn(c.executor, "poll").mockImplementation(async (target, watch, kill) => {
      asked.push(watch.map((d) => dirs.indexOf(d) + 1).join(" "));
      if (asked.length === 3) throw new Error("ssh to login timed out");
      return { ...(await poll(target, watch.slice(0, 2), kill)), unreached: watch.slice(2) };
    });
    c.executor.finish(dirs[4]!, 0);
    await pass(c, MINUTE);
    expect(await task(c, 5)).toMatchObject({ state: "running", waitsInSlurm: true, slurmReason: "Priority" });
    for (let i = 0; i < 4; i++) await pass(c, MINUTE);
    expect(asked).toEqual(["1 2 3 4 5", "3 4 5 1 2", "5 1 2 3 4", "5 1 2 3 4", "2 3 4 1"]);
    expect(await task(c, 5)).toMatchObject({ state: "succeeded", attempt: 0 });
    expect(await machine(c)).toMatchObject({ status: "ready", error: null });
  });

  it("keep a kill of which nobody can be sure yet, and are not asked about any more often for it", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(2));
    c.enqueue(1, "cluster");
    await c.tick();
    const poll = c.executor.poll.bind(c.executor);
    const full = vi.spyOn(c.executor, "poll").mockImplementation(async (target, watch, kill) => ({ ...(await poll(target, watch, kill)), undelivered: kill }));
    await c.api("alice", "POST", "/api/tasks/1/cancel");
    await c.slaim.monitor.settled();
    expect(full).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) await pass(c, 10_000);
    expect(full).toHaveBeenCalledTimes(1);
    c.executor.finish(dir("2-0"), 0);
    await pass(c, 10_000);
    expect(full).toHaveBeenCalledTimes(2);
    expect(await task(c, 2)).toMatchObject({ state: "succeeded" });
    expect(c.slaim.store.pendingKills("cluster")).toEqual([dir("1-0")]);
    full.mockRestore();
    await pass(c, MINUTE);
    expect(c.slaim.store.pendingKills("cluster")).toEqual([]);
  });

  it("ask for three times as long as they are expected to take, for an hour at least and what the partition allows at most", async () => {
    const c = await withPartition({ maxMinutes: 600 }, { capCores: 100 });
    c.login.slurm.partitions.get("other")!.maxMinutes = null;
    await add(c, "endless", "other", { capCores: 100 });
    await c.addMachine("m1");
    await connect(c, "alice");
    const asked = async (id: number, attempt = 0) => {
      await c.slaim.dispatcher.settled();
      return c.executor.task(dir(`${id}-${attempt}`, id))!.spec.minutes;
    };
    const submit = async (machine: string, task: Record<string, unknown>) => {
      const { id } = (await c.api("alice", "POST", "/api/jobs", { ...job(0), tasks: [{ command: "./other", ...task }] })).body;
      c.enqueue(id, machine);
      return id; // each job has one task
    };
    // By what the owner says.
    for (const [machine, estimateMinutes, minutes] of [["cluster", 90.1, 271], ["cluster", 5, 60], ["cluster", 599, 600], ["endless", 599, 1797], ["endless", undefined, null]] as const) {
      expect(await asked(await submit(machine, { estimateMinutes }))).toBe(minutes);
    }
    const before = await submit("cluster", { command: "./sim 1" });
    expect(await asked(before)).toBe(600);
    // By how long the program took, on whatever machine.
    const learned = await submit("m1", { command: "./sim 2" });
    await c.slaim.dispatcher.settled();
    expect(c.executor.task(dir(`${learned}-0`, learned))!.spec).not.toHaveProperty("minutes");
    vi.setSystemTime(Date.now() + 40 * MINUTE);
    c.executor.finish(dir(`${learned}-0`, learned), 0);
    await c.tick();
    expect(await task(c, learned)).toMatchObject({ state: "succeeded" });
    expect(await asked(await submit("cluster", { command: "./sim 3" }))).toBe(120);

    // Its time was up: whatever was expected, it is not to happen again.
    const short = await submit("cluster", { estimateMinutes: 30 });
    expect(await asked(short)).toBe(90);
    await c.tick();
    c.executor.end(dir(`${short}-0`, short), "time_limit", 90 * MINUTE);
    await pass(c, MINUTE);
    c.enqueue(short, "cluster");
    expect(await asked(short, 1)).toBe(600);
  });

  it("ask for the time that the policy agent gave them, also for less than an hour, but for no more than the partition allows by then", async () => {
    const c = await withPartition({ maxMinutes: 600 });
    await connect(c, "alice");
    const { store, dispatcher } = c.slaim;
    await c.api("alice", "POST", "/api/jobs", job(2, { estimateMinutes: 100 }));
    const place = (askMinutes?: number) => store.enqueue({ machine: "cluster", jobId: 1, count: 1, askMinutes, fit: anySize });
    const asked = async (attempt: string) => {
      dispatcher.schedule();
      await dispatcher.settled();
      return c.executor.task(dir(attempt))!.spec.minutes;
    };
    place(25);
    expect(await asked("1-0")).toBe(25);
    expect(await task(c, 1)).toMatchObject({ state: "running", askMinutes: 25 });
    expect((await c.api("alice", "GET", "/api/tasks/1/history")).body.at(-1)).toMatchObject({ reason: "handed_to_slurm", askedMinutes: 25 });

    // What was decided goes with the task's place there. It also counts after its time was up.
    await c.tick();
    c.executor.end(dir("1-0"), "time_limit", 25 * MINUTE);
    await pass(c, MINUTE);
    expect(await task(c, 1)).toMatchObject({ state: "queued", askMinutes: null });
    place(90);
    store.dequeue({ machine: "cluster" });
    expect(await task(c, 1)).toMatchObject({ state: "queued", askMinutes: null });
    place(180);
    expect(await asked("1-1")).toBe(180);

    // A start that is not sent changes nothing of it; the partition may allow less by the next one.
    place(600);
    store.startTask(2, true);
    store.putBack({ id: 2, attempt: 0 });
    expect(await task(c, 2)).toMatchObject({ state: "pending", askMinutes: 600 });
    const { slurm } = store.getMachine("cluster")!;
    store.updateMachine("cluster", { slurm: { ...slurm!, size: { ...slurm!.size!, maxMinutes: 480 } } });
    expect(await asked("2-1")).toBe(480);
  });

  it("say why they wait in Slurm and when it expects to start them, only while they wait there", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "cluster");
    await c.tick();
    expect(await task(c, 1)).toMatchObject({ waitsInSlurm: true, slurmReason: null, slurmStartsAt: null });
    const says = (reason: string | null, startsAt: number | null, attempt = 0) =>
      (c.executor.task(dir(`1-${attempt}`))!.status = { state: "waiting", peakMemoryMb: null, reason, startsAt });
    const later = Date.now() + 90 * MINUTE;
    says("Priority", later);
    await pass(c, MINUTE);
    expect(await task(c, 1)).toMatchObject({ waitsInSlurm: true, slurmReason: "Priority", slurmStartsAt: later });
    says("Resources", null);
    await pass(c, MINUTE);
    expect(await task(c, 1)).toMatchObject({ waitsInSlurm: true, slurmReason: "Resources", slurmStartsAt: null });
    says("Resources", later);
    await pass(c, MINUTE);
    expect(await task(c, 1)).toMatchObject({ slurmReason: "Resources", slurmStartsAt: later });

    // Neither of one that goes back, nor of its next attempt before Slurm says so, nor of one that runs.
    c.slaim.store.dequeue({ machine: "cluster", waitingInSlurm: true });
    const none = { slurmReason: null, slurmStartsAt: null };
    expect(await task(c, 1)).toMatchObject({ state: "queued", ...none });
    c.enqueue(1, "cluster");
    await c.tick();
    expect(await task(c, 1)).toMatchObject({ waitsInSlurm: true, attempt: 1, ...none });
    says("Priority", later, 1);
    await pass(c, MINUTE);
    expect(await task(c, 1)).toMatchObject({ slurmReason: "Priority" });
    c.executor.run(dir("1-1"), "node7");
    await pass(c, MINUTE);
    expect(await task(c, 1)).toMatchObject({ state: "running", waitsInSlurm: false, ...none });
  });

  it("keep in their history when Slurm started them, how long they waited there, and how long that was expected to take", async () => {
    const now = Date.now();
    const c = await withPartition({ hourStartsAt: now + 30 * MINUTE, longestStartsAt: now + 360 * MINUTE });
    await connect(c, "alice");
    const tasks = [{ estimateMinutes: 5 }, { estimateMinutes: 400 }, {}, {}, {}, {}].map((t, i) => ({ command: `./sim ${i}`, ...t }));
    await c.api("alice", "POST", "/api/jobs", { ...job(0), tasks });
    c.enqueue(1, "cluster");
    await c.tick();
    const status = (id: number) => c.executor.task(dir(`${id}-0`))!.status;
    vi.setSystemTime(now + 21 * MINUTE);
    c.executor.run(dir("1-0"), "node7", 50_000);
    c.executor.run(dir("2-0"), "node7", 50_000);
    // These were over before anybody looked. Of the second Slurm has forgotten when it started it.
    for (const id of [3, 4]) c.executor.finish(dir(`${id}-0`), 0);
    Object.assign(status(3), { node: "node8", ranMs: MINUTE, startedAt: now + 5 * MINUTE });
    status(4).ranMs = MINUTE;
    // This one has started just now, so that its node does not show yet.
    Object.assign(status(6), { state: "running", ranMs: 0 });
    // By the clock of the cluster this one started before it was handed over.
    Object.assign(status(5), { state: "gone", ranMs: 22 * MINUTE, startedAt: now - 1000 });
    await c.tick();
    expect((await c.api("alice", "GET", "/api/tasks/6/history")).body.at(-1)).toMatchObject({ reason: "started", at: now + 21 * MINUTE, waitedMs: 21 * MINUTE, node: null });
    c.executor.run(dir("6-0"), "node9");
    await pass(c, MINUTE);

    const history = async (id: number) => (await c.api("alice", "GET", `/api/tasks/${id}/history`)).body.slice(2);
    const asked = (askedMinutes: number, minutes: number) => ({ state: "running", machine: "cluster", askedMinutes, expectedWaitMs: minutes * MINUTE });
    expect(await history(1)).toMatchObject([
      { reason: "handed_to_slurm", at: now, ...asked(60, 30), waitedMs: null, node: null },
      { reason: "started", at: now + 21 * MINUTE - 50_000, ...asked(60, 30), waitedMs: 21 * MINUTE - 50_000, node: "node7" },
    ]);
    expect((await task(c, 1)).startedAt).toBe(now + 21 * MINUTE - 50_000);
    // It asks for more than half of a day, so for the longest time rather than for an hour.
    expect((await history(2)).at(-1)).toMatchObject({ reason: "started", ...asked(1200, 360) });
    expect(await history(3)).toMatchObject([
      { reason: "handed_to_slurm", ...asked(1440, 360) }, { reason: "started", at: now + 5 * MINUTE, waitedMs: 5 * MINUTE, node: "node8" }, { reason: "exited", ranMs: MINUTE },
    ]);
    expect((await history(4)).map((e: any) => e.reason)).toEqual(["handed_to_slurm", "exited"]);
    expect(await history(5)).toMatchObject([{ reason: "handed_to_slurm" }, { reason: "started", at: now, waitedMs: 0 }, { reason: "process_gone" }]);
    expect(await history(6)).toMatchObject([{ reason: "handed_to_slurm", node: null }, { reason: "started", at: now + 21 * MINUTE, node: "node9" }]);
  });

  it("go back to the global queue, with the reason, when Slurm ends them at a limit or loses them", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(4));
    c.enqueue(1, "cluster");
    await c.tick();
    c.executor.end(dir("1-0"), "time_limit", 90 * MINUTE);
    c.executor.end(dir("2-0"), "memory_limit", MINUTE);
    c.executor.end(dir("3-0"));
    c.executor.finish(dir("4-0"), 3);
    await pass(c, MINUTE);
    for (const [id, reason] of [[1, "time_limit"], [2, "memory_limit"], [3, "process_gone"]] as const) {
      expect(await task(c, id)).toMatchObject({ state: "queued", machine: null, attempt: 1, node: null });
      expect((await reasons(c, id)).at(-1)).toBe(reason);
    }
    expect((await c.api("alice", "GET", "/api/tasks/1/history")).body.at(-1)).toMatchObject({ ranMs: 90 * MINUTE, bookedMemoryMb: 1000 });
    expect(await task(c, 4)).toMatchObject({ state: "failed", exitCode: 3 });
    expect(c.slaim.store.taskPeaks(1).stoppedForMemory).toBe(1);
    expect(c.slaim.store.waitingByKind(1)).toEqual([{ kind: null, tasks: 3, cameBack: { time_limit: 1, memory_limit: 1, process_gone: 1 }, memoryMb: null, withoutEstimate: 3, minutes: null }]);
    expect((await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions[0].works).toBe(true); // it is not the account's fault
  });

  it("are taken back from Slurm only if asked for, after the pending ones and the last handed over first", async () => {
    const c = await withPartition({}, { capCores: 4 });
    await connect(c, "alice");
    await connect(c, "bob");
    await c.api("alice", "POST", "/api/jobs", job(2)); // tasks 1 and 2
    await c.api("bob", "POST", "/api/jobs", job(4)); // 3 to 6
    c.enqueue(2, "cluster", 2);
    await pass(c, MINUTE);
    c.enqueue(1, "cluster");
    c.enqueue(2, "cluster");
    await c.slaim.dispatcher.settled();
    c.executor.run(dir("3-0", 2, "bob"), "node7");
    await pass(c, MINUTE);
    const where = async () => Promise.all([1, 2, 3, 4, 5, 6].map(async (id) => (await task(c, id)).state));
    expect(await where()).toEqual(["running", "running", "running", "running", "pending", "pending"]);

    const { store } = c.slaim;
    const machine = "cluster";
    expect(store.dequeue({ machine, count: 3, waitingInSlurm: true })).toEqual([{ machine, jobId: 2, tasks: 2 }, { machine, jobId: 1, tasks: 1 }]);
    expect(await where()).toEqual(["running", "queued", "running", "running", "queued", "queued"]);
    expect(await task(c, 2)).toMatchObject({ machine: null, attempt: 1, placedAt: null, waitsInSlurm: false });
    expect(await reasons(c, 2)).toEqual(["submitted", "enqueued", "handed_to_slurm", "dequeued"]);
    expect(store.dequeue({ machine })).toEqual([]);
    expect(store.dequeue({ jobId: 2, waitingInSlurm: true })).toEqual([{ machine, jobId: 2, tasks: 1 }]); // not the one that runs
    // Slurm has started this one, which slaim cannot know yet.
    c.executor.run(dir("1-0"), "node8");
    expect(store.dequeue({ machine, waitingInSlurm: true })).toEqual([{ machine, jobId: 1, tasks: 1 }]);
    expect(await where()).toEqual(["queued", "queued", "running", "queued", "queued", "queued"]);

    await pass(c, MINUTE);
    expect(c.login.killed.sort()).toEqual([dir("1-0"), dir("2-0"), dir("4-0", 2, "bob")]);
    expect(store.pendingKills("cluster")).toEqual([]);
    expect(await task(c, 1)).toMatchObject({ state: "queued", attempt: 1 });
    expect((await reasons(c, 1)).at(-1)).toBe("dequeued"); // not lost as well
  });

  it("are taken back only once Slurm has said that they wait, and not if it says so no more, though not yet what has become of them", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    const { store } = c.slaim;
    await c.api("alice", "POST", "/api/jobs", job(3));
    const back = () => store.dequeue({ machine: "cluster", waitingInSlurm: true });
    const start = c.executor.startTask.bind(c.executor);
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    vi.spyOn(c.executor, "startTask").mockImplementation(async (...args) => {
      const sent = await start(...args);
      await answered;
      return sent;
    });
    c.enqueue(1, "cluster");
    await c.slaim.monitor.requestTick();
    expect([back(), store.countMayHaveStarted({})]).toEqual([[], 3]); // they are being handed over
    answer();
    await c.slaim.dispatcher.settled();
    expect([back(), store.countMayHaveStarted({})]).toEqual([[], 3]);
    await c.tick();
    expect(store.countMayHaveStarted({})).toBe(0);

    // The job of the first is over, but its exit code does not show yet.
    const poll = c.executor.poll.bind(c.executor);
    const late = vi.spyOn(c.executor, "poll").mockImplementation(async (...args) => {
      const answer = await poll(...args);
      answer.tasks.delete(dir("1-0"));
      return answer;
    });
    c.executor.finish(dir("1-0"), 0);
    await pass(c, MINUTE);
    expect([back(), store.countMayHaveStarted({})]).toEqual([[{ machine: "cluster", jobId: 1, tasks: 2 }], 1]);
    late.mockRestore();
    await pass(c, MINUTE);
    expect(await task(c, 1)).toMatchObject({ state: "succeeded", attempt: 0 });

    // What was said of the others counts no more once they are handed over again.
    c.enqueue(1, "cluster");
    await c.slaim.dispatcher.settled();
    expect([back(), store.countMayHaveStarted({})]).toEqual([[], 2]);
  });

  it.each(["an outage", "a restart of the head"])("are not taken back after %s before Slurm was asked about them, as they may be over", async (what) => {
    let c = await withPartition();
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(2));
    c.enqueue(1, "cluster");
    await c.tick();
    await pass(c, MINUTE);
    if (what === "an outage") {
      c.login.reachable = false;
      for (let i = 0; i < 6; i++) await pass(c, MINUTE);
      expect(await machine(c)).toMatchObject({ status: "unreachable" });
      c.login.reachable = true;
    } else {
      await c.slaim.stop();
      vi.setSystemTime(Date.now() + 6 * MINUTE);
      c = { ...testCluster({ dataDir: c.dataDir, executor: c.executor }), login: c.login };
    }
    c.executor.finish(dir("1-0"), 0);
    // That the partition is ready and the account works is known first.
    await c.api("alice", "POST", `/api/slurm/${LOGIN}/check`);
    const { store } = c.slaim;
    expect(await machine(c)).toMatchObject({ status: "ready" });
    expect(store.hasSlurmAccess(store.getMachine("cluster")!, "alice")).toBe(true);
    const back = () => store.dequeue({ machine: "cluster", waitingInSlurm: true });
    expect([back(), store.countMayHaveStarted({})]).toEqual([[], 2]);
    await c.tick();
    expect([back(), store.countMayHaveStarted({})]).toEqual([[{ machine: "cluster", jobId: 1, tasks: 1 }], 0]);
    expect(await task(c, 1)).toMatchObject({ state: "succeeded", attempt: 0 });
  });

  it("start nowhere else before Slurm has been told to drop them, as it may have started them", async () => {
    const c = await withPartition();
    await c.addMachine("m1");
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(3));
    c.enqueue(1, "cluster", 2);
    await c.tick();
    await pass(c, MINUTE);
    // The login node has just answered, and does not any more. Slurm goes on.
    c.login.reachable = false;
    c.executor.run(dir("1-0"), "node7");
    expect(c.slaim.store.dequeue({ machine: "cluster", waitingInSlurm: true })).toEqual([{ machine: "cluster", jobId: 1, tasks: 2 }]);
    c.enqueue(1, "m1");
    const where = async () => Promise.all([1, 2, 3].map(async (id) => ((t) => [t.state, t.attempt])(await task(c, id))));
    for (let i = 0; i < 6; i++) {
      expect(await where()).toEqual([["pending", 1], ["pending", 1], ["running", 0]]);
      await pass(c, MINUTE);
    }
    expect(await machine(c)).toMatchObject({ status: "unreachable" });

    // Slurm answers, but one of the two it cannot drop yet.
    c.login.reachable = true;
    const poll = c.executor.poll.bind(c.executor);
    const full = vi.spyOn(c.executor, "poll").mockImplementation(async (target, watch, kill) => {
      const left = kill.filter((d) => d === dir("2-0"));
      return { ...(await poll(target, watch, kill.filter((d) => !left.includes(d)))), undelivered: left };
    });
    await pass(c, 5 * MINUTE);
    expect(c.login.killed).toEqual([dir("1-0")]);
    expect(await where()).toEqual([["running", 1], ["pending", 1], ["running", 0]]);
    full.mockRestore();
    await pass(c, MINUTE);
    expect(c.login.killed).toEqual([dir("1-0"), dir("2-0")]);
    expect(await where()).toEqual([["running", 1], ["running", 1], ["running", 0]]);
    await c.tick();
    expect((await task(c, 1)).machine).toBe("m1");
  });

  it("stay in Slurm if it cannot be asked about them, for one user as for all", async () => {
    const c = await withPartition();
    await c.addMachine("m1");
    const { store } = c.slaim;
    const back = () => store.dequeue({ machine: "cluster", waitingInSlurm: true }).map(({ jobId, tasks }) => [jobId, tasks]);
    for (const [i, user] of ["alice", "bob"].entries()) {
      await connect(c, user);
      await c.api(user, "POST", "/api/jobs", job(2));
      c.enqueue(i + 1, "cluster");
    }
    await c.tick();
    // Alice's account takes the key no more, which slaim does not know when the first of her tasks is taken back.
    c.login.slurm.keys.set("alice-hpc", []);
    expect(store.dequeue({ machine: "cluster", jobId: 1, count: 1, waitingInSlurm: true })).toHaveLength(1);
    c.enqueue(1, "m1");
    for (let i = 0; i < 6; i++) await pass(c, MINUTE);
    expect((await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions[0].works).toBe(false);
    expect(await machine(c)).toMatchObject({ status: "ready" });
    expect(back()).toEqual([[2, 2]]);
    expect([store.countMayHaveStarted({}), store.countMayHaveStarted({ machine: "cluster", jobId: 1 }), store.countMayHaveStarted({ jobId: 2 }), store.countMayHaveStarted({ machine: "m1" })]).toEqual([1, 1, 0, 0]);
    c.enqueue(2, "m1");
    await c.tick();
    const places = async () => Promise.all([1, 2, 3, 4].map(async (id) => ((t) => `${t.state} ${t.machine}`)(await task(c, id))));
    expect(await places()).toEqual(["running cluster", "pending m1", "running m1", "running m1"]);

    await connect(c, "alice");
    await c.tick();
    expect(await places()).toEqual(["running cluster", "running m1", "running m1", "running m1"]);
    expect(c.login.killed).toContain(dir("2-0"));
  });

  it("do not wait for ever for a cluster that is given up", async () => {
    for (const giveUp of [
      (c: TestCluster) => c.api("alice", "DELETE", `/api/slurm/${LOGIN}?force=true`),
      (c: TestCluster) => c.api("admin", "DELETE", "/api/admin/machines/cluster?force=true"),
    ]) {
      const c = await withPartition();
      await c.addMachine("m1");
      await connect(c, "alice");
      await c.api("alice", "POST", "/api/jobs", job(1));
      c.enqueue(1, "cluster");
      await c.tick();
      await pass(c, MINUTE);
      c.login.reachable = false;
      c.slaim.store.dequeue({ machine: "cluster", waitingInSlurm: true });
      c.enqueue(1, "m1");
      await pass(c, MINUTE);
      expect(await task(c, 1)).toMatchObject({ state: "pending" });
      await c.api("admin", "POST", "/api/admin/machines/cluster/drain");
      expect((await giveUp(c)).status).toBe(200);
      await c.tick();
      await c.tick();
      expect(await task(c, 1)).toMatchObject({ state: "running", machine: "m1", attempt: 1 });
    }
  });

  it("start elsewhere at once if Slurm refused them, also while their owner's account does not work", async () => {
    const c = await withPartition();
    await c.addMachine("m1");
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.login.slurm.keys.set("alice-hpc", []);
    c.enqueue(1, "cluster");
    await c.slaim.dispatcher.settled();
    expect((await reasons(c, 1)).at(-1)).toBe("start_failed");
    c.enqueue(1, "m1");
    expect(await task(c, 1)).toMatchObject({ state: "running", machine: "m1", attempt: 1 });
  });

  describe("whose input files are on the way", () => {
    /** They are, of the tasks of job 1, until `arrive`. */
    async function delivering(c: Slurm, tasks: number) {
      await connect(c, "alice");
      await c.api("alice", "POST", "/api/jobs", job(tasks, { hold: true, inputs: { data: "data" } }));
      await c.api("alice", "PUT", "/api/jobs/1/inputs/data", "much of it");
      await c.api("alice", "POST", "/api/jobs/1/start");
      let arrive!: () => void;
      const arrived = new Promise<void>((resolve) => (arrive = resolve));
      c.login.transfer = () => arrived;
      c.enqueue(1, "cluster");
      await vi.waitFor(() => expect(c.login.transfers).toBe(1));
      return () => (arrive(), c.slaim.dispatcher.settled());
    }

    it("wait in Slurm from when they are sent there, by what is expected then", async () => {
      const now = Date.now();
      const c = await withPartition({ longestStartsAt: now + 30 * MINUTE });
      const events: string[] = [];
      c.slaim.policy.emit = (e) => void events.push(e.type);
      const arrive = await delivering(c, 1);
      c.login.slurm.partitions.get("batch")!.longestStartsAt = now + 90 * MINUTE;
      vi.setSystemTime(now + 70 * MINUTE);
      await c.slaim.monitor.requestTick();
      await arrive();
      await pass(c, 20 * MINUTE);
      expect(events).not.toContain("job_waiting_long");
      c.executor.run(dir("1-0"), "node7", 21 * MINUTE); // by the next poll
      await pass(c, MINUTE);
      const [enqueued, handedOver, started] = (await c.api("alice", "GET", "/api/tasks/1/history")).body.slice(1);
      expect(enqueued).toMatchObject({ reason: "enqueued", at: now });
      expect(handedOver).toMatchObject({ reason: "handed_to_slurm", at: now + 70 * MINUTE, askedMinutes: 1440, expectedWaitMs: 20 * MINUTE });
      expect(started).toMatchObject({ reason: "started", at: now + 70 * MINUTE, waitedMs: 0, askedMinutes: 1440, expectedWaitMs: 20 * MINUTE });
    });

    it("were not handed over if they are not sent after all", async () => {
      const c = await withPartition();
      const arrive = await delivering(c, 2);
      await c.api("alice", "POST", "/api/tasks/1/cancel");
      await c.api("admin", "POST", "/api/admin/machines/cluster/drain");
      await arrive();
      expect(await reasons(c, 1)).toEqual(["submitted", "enqueued", "cancelled"]);
      expect(await reasons(c, 2)).toEqual(["submitted", "enqueued", "start_not_sent"]);
    });

    it("go back to their places in the queue if the head dies, also if the login node does not answer the next one", async () => {
      const c = await withPartition();
      await connect(c, "alice");
      await c.api("alice", "POST", "/api/jobs", job(3));
      const { store } = c.slaim;
      store.enqueue({ machine: "cluster", jobId: 1, count: 3, fit: anySize });
      for (const id of [1, 2]) store.startTask(id, true);
      store.recordHandOver(1, { askedMinutes: 60, expectedWaitMs: null });
      c.login.reachable = false;

      const { slaim } = testCluster({ dataDir: c.dataDir, executor: c.executor });
      slaim.start();
      expect([1, 2, 3].map((id) => slaim.store.getTask(id)!.state)).toEqual(["running", "pending", "pending"]);
      expect(slaim.store.queueOrder("cluster", 5).runs).toMatchObject([{ firstIndex: 1, lastIndex: 2 }]);
      expect(await reasons(c, 1)).toEqual(["submitted", "enqueued", "handed_to_slurm"]);
      expect(await reasons(c, 2)).toEqual(["submitted", "enqueued", "start_not_sent"]);
      await slaim.stop();
    });
  });

  it("make their job one that waits long if they wait long in Slurm, once in each such time", async () => {
    const c = await withPartition({}, {}, { monitor: { longWaitMinutes: 60 } });
    await connect(c, "alice");
    const events: unknown[] = [];
    c.slaim.policy.emit = (e) => void (e.type === "job_waiting_long" && events.push(e.jobId));
    for (let i = 0; i < 2; i++) await c.api("alice", "POST", "/api/jobs", job(2));
    c.enqueue(1, "cluster");
    c.enqueue(2, "cluster");
    await c.tick();
    // Of the first job one still waits, of the second none.
    for (const d of [dir("1-0"), dir("3-0", 2), dir("4-0", 2)]) c.executor.run(d, "node7");
    await pass(c, 59 * MINUTE);
    expect(events).toEqual([]);
    await pass(c, 2 * MINUTE);
    expect(events).toEqual([1]);
    await pass(c, 58 * MINUTE);
    expect(events).toEqual([1]);
    await pass(c, 3 * MINUTE);
    expect(events).toEqual([1, 1]);
    c.executor.run(dir("2-0"), "node7");
    await pass(c, MINUTE);
    await pass(c, 90 * MINUTE);
    expect(events).toEqual([1, 1]);
  });

  it("that cannot be started close the partition to their owner alone, until the account works again", async () => {
    const c = await withPartition({}, { capCores: 1 });
    await connect(c, "alice");
    await connect(c, "bob");
    await c.api("alice", "POST", "/api/jobs", job(2));
    await c.api("bob", "POST", "/api/jobs", job(1));
    c.login.slurm.refuses = "sbatch: error: Invalid account or account/partition combination specified";
    c.enqueue(1, "cluster");
    await c.slaim.dispatcher.settled();
    await c.slaim.monitor.settled();
    c.login.slurm.refuses = null;
    expect(await reasons(c, 1)).toEqual(["submitted", "enqueued", "handed_to_slurm", "start_failed"]);
    expect(await reasons(c, 2)).toEqual(["submitted", "enqueued", "access_lost"]);
    expect((await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions[0]).toMatchObject({ works: false, error: expect.stringContaining("starting task 1 failed: sbatch: error: Invalid account") });
    expect(await machine(c)).toMatchObject({ status: "ready", error: null, inSlurm: { accounts: { connected: 2, working: 1 } } });
    c.enqueue(2, "cluster");
    await c.slaim.dispatcher.settled();
    expect(await task(c, 3)).toMatchObject({ state: "running" });
    await c.tick();
    expect(c.login.killed).toEqual([]); // Slurm has nothing of it

    await pass(c, 5 * MINUTE);
    expect((await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions[0]).toMatchObject({ works: true, error: null });
  });

  it("whose node does not see their directory tell their owner so", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "cluster");
    await c.tick();
    c.executor.end(dir("1-0"), "directory_not_seen");
    await pass(c, MINUTE);
    expect((await reasons(c, 1)).at(-1)).toBe("start_failed");
    const access = async () => (await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions[0];
    expect(await access()).toMatchObject({ works: false, error: expect.stringMatching(/compute nodes do not see the work directory.*storage that they share with the login node/) });
    // No check can tell whether they see it now, so it takes the owner's word, also after a restart of the head.
    for (let i = 0; i < 3; i++) await pass(c, 5 * MINUTE);
    expect((await access()).works).toBe(false);
    await c.slaim.stop();
    const again = testCluster({ dataDir: c.dataDir, executor: c.executor });
    await pass(again, 5 * MINUTE);
    expect((await again.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions[0].works).toBe(false);
    expect((await again.api("alice", "POST", `/api/slurm/${LOGIN}/check`)).body.clusters[0].partitions[0]).toMatchObject({ works: true, error: null });
  });

  it("say so also after what was under way then: a start that fails, and a check that nobody asked for", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await add(c, "second", "other");
    const access = async () => (await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions as { error: string | null }[];
    const notSeen = expect.stringContaining("the compute nodes do not see the work directory");
    await c.api("alice", "POST", "/api/jobs", job(3));
    c.enqueue(1, "cluster", 1);
    await c.tick();
    let fail!: (e: Error) => void;
    vi.spyOn(c.executor, "startTask").mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    c.enqueue(1, "cluster", 1);
    c.executor.end(dir("1-0"), "directory_not_seen");
    vi.setSystemTime(Date.now() + MINUTE);
    await c.slaim.monitor.requestTick();
    expect((await access())[0]!.error).toEqual(notSeen);
    fail(new Error("sbatch: error: Requested node configuration is not available"));
    await c.slaim.dispatcher.settled();
    expect((await reasons(c, 2)).at(-1)).toBe("start_failed");
    expect((await access())[0]!.error).toEqual(notSeen);

    // One check is for all partitions of a cluster. The tasks on each are asked about meanwhile.
    await c.api("alice", "POST", `/api/slurm/${LOGIN}/check`);
    c.enqueue(1, "second", 1);
    await c.tick();
    c.login.reachable = false;
    for (let i = 0; i < 3; i++) await pass(c, MINUTE);
    await c.api("alice", "POST", `/api/slurm/${LOGIN}/check`);
    expect(await access()).toMatchObject([{ error: "cannot reach login" }, { error: "cannot reach login" }]);
    c.login.reachable = true;
    c.executor.end(c.slaim.store.runningTasks("second").map((t) => dir(`${t.id}-${t.attempt}`))[0]!, "directory_not_seen");
    const check = holdChecks(c, "batch");
    const passed = pass(c, 5 * MINUTE);
    await vi.waitFor(async () => expect((await access())[1]!.error).toEqual(notSeen));
    check.go();
    await passed;
    expect(await access()).toMatchObject([{ error: null }, { error: notSeen }]);
  });

  it("say so also after a check that their owner asked for before", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "cluster");
    await c.tick();
    const error = async () => (await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions[0].error;
    const { go, spy } = holdChecks(c, "batch");
    const asked = c.api("alice", "POST", `/api/slurm/${LOGIN}/check`);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    c.executor.end(dir("1-0"), "directory_not_seen");
    await pass(c, MINUTE);
    const notSeen = await error();
    expect(notSeen).toContain("the compute nodes do not see the work directory");
    go();
    expect((await asked).body.clusters[0].partitions[0].error).toBe(notSeen);
    await c.api("alice", "POST", `/api/slurm/${LOGIN}/check`);
    expect(await error()).toBeNull();
  });
});

describe("a cluster whose login node does not answer", () => {
  it("keeps its tasks, which count as running and are not run again, and is ready when it is back", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(10));
    c.enqueue(1, "cluster");
    await c.tick();
    c.executor.run(dir("1-0"), "node7", 1000);
    await pass(c, MINUTE);
    c.login.reachable = false;
    for (let i = 0; i < 8; i++) await pass(c, MINUTE);
    expect(await machine(c)).toMatchObject({ status: "unreachable", error: "none of the accounts that users have connected gets an answer from Slurm there" });
    expect((await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions[0]).toMatchObject({ works: false, error: "cannot reach login" });
    // Those not handed over yet can go elsewhere.
    expect((await c.api("alice", "GET", "/api/jobs/1")).body.taskCounts).toEqual({ running: 8, queued: 2 });

    c.executor.finish(dir("1-0"), 0);
    c.login.reachable = true;
    await pass(c, 5 * MINUTE);
    expect(await machine(c)).toMatchObject({ status: "ready", error: null });
    expect(await task(c, 1)).toMatchObject({ state: "succeeded", attempt: 0 });
    expect((await c.api("alice", "GET", "/api/jobs/1")).body.taskCounts).toEqual({ running: 7, succeeded: 1, queued: 2 });
    expect(c.login.killed).toEqual([]);
    expect((await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions[0].works).toBe(true);
  });

  it("keeps what waits in its queue of users who have nothing in Slurm, and the agent is told, as of any machine", async () => {
    const c = await withPartition({}, { capCores: 1 });
    await connect(c, "alice");
    await connect(c, "bob");
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.api("bob", "POST", "/api/jobs", job(1));
    c.enqueue(1, "cluster");
    c.enqueue(2, "cluster");
    await c.tick();
    const told = vi.spyOn(c.slaim.store, "addAgentEvent");
    c.login.reachable = false;
    for (let i = 0; i < 8; i++) await pass(c, MINUTE);
    expect(told.mock.calls.map(([event]) => event)).toContainEqual({ type: "machine_changed", machine: "cluster", status: "unreachable" });
    expect(await task(c, 2)).toMatchObject({ state: "pending", machine: "cluster" });
    c.executor.finish(dir("1-0"), 0);
    c.login.reachable = true;
    await pass(c, 5 * MINUTE);
    await c.tick();
    expect(await task(c, 2)).toMatchObject({ state: "running", attempt: 0 });
  });

  it("is asked what the partition is through any account, and every few minutes", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await connect(c, "bob");
    c.login.slurm.partitions.get("batch")!.freeCores = 1;
    await pass(c, 4 * MINUTE);
    expect((await machine(c)).slurm.size.freeCores).toBe(128);
    c.login.slurm.keys.delete("alice-hpc");
    await pass(c, MINUTE);
    expect((await machine(c)).slurm.size.freeCores).toBe(1);
    // An admin of the cluster has taken the partition away.
    c.login.slurm.partitions.delete("batch");
    await pass(c, 5 * MINUTE);
    expect(await machine(c)).toMatchObject({ status: "error", error: "Slurm has no partition batch there" });
    await c.api("bob", "DELETE", `/api/slurm/${LOGIN}`);
    await c.api("alice", "DELETE", `/api/slurm/${LOGIN}`);
    await c.tick();
    expect(await machine(c)).toMatchObject({ status: "unprobed", error: null });
  });

  it.each(["alice", "bob"])("is ready if anybody can use the partition, whatever is wrong for %s", async (user) => {
    const c = await withPartition();
    const probe = c.executor.probe.bind(c.executor);
    vi.spyOn(c.executor, "probe").mockImplementation(async (target) => {
      if (target.user === `${user}-hpc`) throw new PartitionError("the login node has no sinfo");
      return probe(target);
    });
    await connect(c, user);
    expect(await machine(c)).toMatchObject({ status: "unprobed", error: "the login node has no sinfo" });
    await connect(c, user === "alice" ? "bob" : "alice");
    expect(await machine(c)).toMatchObject({ status: "ready", error: null });
    await pass(c, 5 * MINUTE);
    expect(await machine(c)).toMatchObject({ status: "ready", error: null });
  });

  it("learns after a restart of the head what became of its tasks", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "cluster");
    await c.tick();
    await c.slaim.stop();
    c.executor.finish(dir("1-0"), 0);
    const again = testCluster({ dataDir: c.dataDir, executor: c.executor });
    await again.tick();
    expect(await task(again, 1)).toMatchObject({ state: "succeeded" });
  });
});

describe("the policy agent", () => {
  it("is told what Slurm says of a partition and who can use it, and can put nothing there that would never run", async () => {
    const entry = (jobId: number, more: Record<string, unknown> = {}) => ({ machine: "cluster", jobId, count: 9, ...more });
    const model = scripted(
      call(["enqueue", { entries: [entry(1, { memoryMb: 600_000 }), entry(1), entry(2)], reason: "its data is there" }]),
      say("Queued."),
      call(["query_job", { jobId: 1 }], ["query_task", { taskId: 1 }], ["query_machine", { machine: "cluster" }]),
      say("One waits in Slurm, one runs."),
    );
    const c = await withPartition(
      { freeCores: 40, hourStartsAt: Date.now() - MINUTE, longestStartsAt: Date.now() + 90.9 * MINUTE, largestNodes: [{ cores: 32, memoryMb: 512_000 }] }, {}, { agentModel: () => model },
    );
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(2, { resources: { cores: 1.5, memoryMb: 1000 } }));
    await c.api("bob", "POST", "/api/jobs", job(1));
    await turnAgent(c, true);
    await c.settle();
    const calls = (run: number) => c.slaim.store.getAgentRun(run)!.steps[0]!.toolCalls.map((x) => x.output as any);
    const shown = (run: number) => JSON.parse(c.slaim.store.getAgentRun(run)!.prompt.split("## Cluster state\n")[1]!).machines[0];
    const partition = shown(1);
    expect(partition).toMatchObject({
      name: "cluster", status: "ready", coresInUse: 0,
      slurm: {
        nodes: 4, freeCores: 40, expectedWaitMinutes: { askingForAnHour: 0, askingForTheLongest: 90 }, largestTask: [{ cores: 8, memoryMb: 512_000 }], maxMinutes: 1440, waitingInSlurm: 0, users: ["alice"],
      },
    });
    expect(partition).not.toHaveProperty("measuredLoad");
    expect(calls(1)[0].results).toMatchObject([
      { ok: false, error: expect.stringContaining("a task may have on cluster: 8 cores and 512000 MB of memory, and no GPUs") },
      { ok: true, tasks: 2 },
      { ok: false, error: expect.stringContaining("bob's tasks cannot run on cluster") },
    ]);

    c.executor.run(dir("2-0"), "node3");
    await pass(c, MINUTE);
    c.slaim.policy.emit({ type: "global_note_changed" });
    await c.settle();
    expect(shown(2)).toMatchObject({ runningTasks: 2, coresInUse: 4 }); // whole ones, as Slurm gives them
    const [ofJob, ofTask, ofMachine] = calls(2);
    expect(ofMachine).toMatchObject({ roomNow: { cores: 4 }, running: [{ jobId: 1, tasks: 2, cores: 4 }] });
    expect(ofJob).toMatchObject({ job: { waitingInSlurm: 1 }, tasks: [{ index: 0, waitsInSlurm: true }, { index: 1, runningForMs: 0 }] });
    expect(ofTask).toMatchObject({ taskId: 1, state: "running", waitsInSlurm: true });
  });

  it("cannot put tasks there that run for longer than Slurm lets them, by what their owner says", async () => {
    const entry = (jobId: number, machine = "cluster") => ({ machine, jobId, count: 100 });
    const model = scripted(
      call(["enqueue", { entries: [entry(1), entry(1, "second"), entry(2), entry(3), entry(4), entry(4, "m1")], reason: "they are free" }]),
      say("Queued."),
    );
    const c = await withPartition({ maxMinutes: 60 }, {}, { agentModel: () => model });
    c.login.slurm.partitions.get("other")!.maxMinutes = null;
    await add(c, "second", "other");
    await c.addMachine("m1");
    await connect(c, "alice");
    // The long one comes after more tasks than the agent is shown.
    const tasks = Array.from({ length: 62 }, (_, i) => ({ command: `./sim ${i}`, ...(i ? { estimateMinutes: i < 61 ? 60 : 61 } : {}) }));
    await c.api("alice", "POST", "/api/jobs", { ...job(0), tasks });
    await c.api("alice", "POST", "/api/jobs", job(1)); // nobody says how long it takes
    for (let i = 0; i < 2; i++) await c.api("alice", "POST", "/api/jobs", job(1, { estimateMinutes: 61 }));
    await turnAgent(c, true);
    await c.settle();
    const has = "a task may have on cluster: 8 cores and 128000 MB of memory, and no GPUs, for up to 60 minutes (estimateMinutes)";
    expect((c.slaim.store.getAgentRun(1)!.steps[0]!.toolCalls[0]!.output as any).results).toMatchObject([
      { ok: true, tasks: 61, tooLarge: 1, why: `1 of its queued tasks need more than ${has}: they stay queued` },
      { ok: true, machine: "second", tasks: 1 },
      { ok: true, tasks: 1 },
      { ok: false, error: `the queued tasks of job 3 need more than ${has}` },
      { ok: false, error: `the queued tasks of job 4 need more than ${has}` },
      { ok: true, machine: "m1", tasks: 1 },
    ]);
    expect(await task(c, 62)).toMatchObject({ idx: 61, machine: "second" });
  });

  it("decides for how long Slurm is asked, only where Slurm runs the tasks and within what it allows, and sees what it decided", async () => {
    const entry = (machine: string, askMinutes?: number, count = 1) => ({ machine, jobId: 1, count, askMinutes });
    const model = scripted(
      call(["enqueue", { entries: [entry("m1", 30), entry("cluster", 601), entry("cluster", 600, 2), entry("cluster", 45), entry("cluster"), entry("endless", 9000)], reason: "such tasks took up to 7 hours" }]),
      call(["query_machine", { machine: "cluster" }], ["query_job", { jobId: 1 }], ["query_task", { taskId: 1 }], ["query_task", { taskId: 4 }]),
      say("Queued."),
    );
    const c = await withPartition({ maxMinutes: 600 }, {}, { agentModel: () => model });
    c.login.slurm.partitions.get("other")!.maxMinutes = null;
    await add(c, "endless", "other");
    await c.addMachine("m1");
    await connect(c, "alice");
    await c.api("admin", "POST", "/api/admin/machines/cluster/drain"); // so that its queue stays as it is
    await c.api("alice", "POST", "/api/jobs", job(5));
    await turnAgent(c, true);
    await c.settle();
    const run = c.slaim.store.getAgentRun(1)!;
    const [placed, [ofMachine, ofJob, first, fourth]] = run.steps.map((s) => s.toolCalls.map((x) => x.output as any)) as [any[], any[]];
    expect(placed[0].results).toMatchObject([
      { ok: false, error: "m1 is not a partition of Slurm: a task may run there for as long as it takes, so leave askMinutes out" },
      { ok: false, error: "askMinutes is 601, but a task may run on cluster for 600 minutes at most" },
      { ok: true, machine: "cluster", tasks: 2, askMinutes: 600 },
      { ok: true, machine: "cluster", tasks: 1, askMinutes: 45 },
      { ok: true, machine: "cluster", tasks: 1 },
      { ok: true, machine: "endless", tasks: 1, askMinutes: 9000 },
    ]);
    expect(run.changes.map((x) => (x.detail as any).askMinutes)).toEqual([600, 45, undefined, 9000]);
    expect(ofMachine.queue.map((r: any) => [r.firstIndex, r.lastIndex, r.askMinutes])).toEqual([[0, 1, 600], [2, 2, 45], [3, 3, undefined]]);
    expect(ofMachine.queue[2]).not.toHaveProperty("askMinutes");
    expect(ofJob.tasks.map((t: any) => t.askMinutes)).toEqual([600, 600, 45, undefined, 9000]);
    expect(first).toMatchObject({ askMinutes: 600 });
    expect(fourth).not.toHaveProperty("askMinutes");
    expect(c.executor.task(dir("5-0"))!.spec.minutes).toBe(9000);
  });

  it("sees how long a job's tasks took on each machine, and how many ran out of time there", async () => {
    const c = await withPartition({}, {}, { agentModel: () => scripted(call(["query_job", { jobId: 1 }]), say("Looked.")) });
    const { store } = c.slaim;
    for (let i = 0; i < 2; i++) store.createJob(newJob(14));
    const tasks = store.listTasks({ jobId: 1, limit: 14, order: "index" });
    const start = (i: number, machine: string, minutes: number) => {
      startOn(store, tasks[i]!, machine);
      store.confirmTaskStart(tasks[i]!.id, Date.now() - minutes * MINUTE);
      return store.getTask(tasks[i]!.id)!;
    };
    const timeUp = (i: number, machine: string) => store.loseTask(start(i, machine, 60), "time_limit", { kill: false });
    // Ten on the cluster took 1 to 10 minutes, one elsewhere 30. One failed, of which nothing is to be learned.
    for (const [i, minutes] of [7, 2, 9, 4, 1, 10, 3, 8, 5, 6].entries()) store.finishTask(start(i, "cluster", minutes).id, 0);
    store.finishTask(start(10, "m1", 30).id, 0);
    store.finishTask(start(11, "m1", 500).id, 1);
    for (const machine of ["cluster", "cluster", "second"]) timeUp(12, machine);

    await turnAgent(c, true);
    c.slaim.policy.emit({ type: "global_note_changed" });
    await c.settle();
    const run = store.getAgentRun(1)!;
    expect((run.steps[0]!.toolCalls[0]!.output as any).durationsByMachine).toEqual([
      { machine: "cluster", succeeded: 10, medianMinutes: 5.5, p90Minutes: 9, longestMinutes: 10, ranOutOfTime: 2 },
      { machine: "second", succeeded: 0, ranOutOfTime: 1 },
      { machine: "m1", succeeded: 1, medianMinutes: 30, p90Minutes: 30, longestMinutes: 30 },
    ]);
    expect(store.taskDurationsByMachine(1, 2).map((d) => d.machine)).toEqual(["cluster", "second"]);
    // In the state it is a count, and nothing for a job without any.
    const { activeJobs } = JSON.parse(run.prompt.split("## Cluster state\n")[1]!);
    expect(activeJobs.map((j: any) => [j.id, j.ranOutOfTime]).sort()).toEqual([[1, 3], [2, undefined]]);
  });

  it("is told why tasks wait in Slurm and when it expects to start them, wherever it looks at them", async () => {
    const model = scripted(call(["query_job", { jobId: 1 }], ["query_task", { taskId: 1 }], ["query_machine", { machine: "cluster" }]), say("They wait."));
    const c = await withPartition({}, {}, { agentModel: () => model });
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(5));
    c.enqueue(1, "cluster");
    await c.tick();
    const waits = (id: number, reason: string | null, minutes: number | null) =>
      (c.executor.task(dir(`${id}-0`))!.status = { state: "waiting", peakMemoryMb: null, reason, startsAt: minutes === null ? null : Date.now() + (minutes + 1) * MINUTE });
    waits(1, "Priority", 90);
    waits(2, "Priority", 60);
    waits(3, "Resources", null);
    waits(4, null, null);
    c.executor.run(dir("5-0"), "node3");
    await pass(c, MINUTE);
    await turnAgent(c, true);
    await c.settle();
    const [ofJob, ofTask, ofMachine] = c.slaim.store.getAgentRun(1)!.steps[0]!.toolCalls.map((x) => x.output as any);
    const said = (t: any) => [t.waitsInSlurm, t.slurmReason, t.expectedWaitMinutes];
    expect(ofJob.tasks.map(said)).toEqual([[true, "Priority", 90], [true, "Priority", 60], [true, "Resources", undefined], [true, undefined, undefined], [undefined, undefined, undefined]]);
    expect(said(ofTask)).toEqual([true, "Priority", 90]);
    expect(ofMachine.running).toMatchObject([{
      jobId: 1, tasks: 5, waitingInSlurm: [{ slurmReason: "Priority", tasks: 2, expectedWaitMinutes: 60 }, { slurmReason: "Resources", tasks: 1 }, { tasks: 1 }],
    }]);
  });

  it("sees with each partition how long the latest tasks waited there and were expected to, those that went together as one", async () => {
    const c = await withPartition({}, { capCores: 400 });
    await connect(c, "alice");
    const size = c.login.slurm.partitions.get("batch")!;
    const starts = () => snapshot(c.slaim.store, (x) => x).machines[0]!.slurm!.latestStarts;
    expect(snapshot(c.slaim.store, (x) => x).machines[0]!.slurm).not.toHaveProperty("latestStarts");
    let last = 0;
    // It begins with the five minutes that count as one time. Each task is begun with, and sent, a moment after the one before.
    vi.setSystemTime(Math.ceil(Date.now() / (5 * MINUTE)) * 5 * MINUTE);
    const [begin, send] = [c.slaim.store.startTask.bind(c.slaim.store), c.executor.startTask.bind(c.executor)];
    const moment = () => vi.setSystemTime(Date.now() + 100);
    vi.spyOn(c.slaim.store, "startTask").mockImplementation((...args) => (moment(), begin(...args)));
    vi.spyOn(c.executor, "startTask").mockImplementation((...args) => (moment(), send(...args)));
    /** A job of so many tasks is handed over, and Slurm starts them after so many minutes. */
    const go = async (minutes: number[], more = {}) => {
      const { id } = (await c.api("alice", "POST", "/api/jobs", job(minutes.length, more))).body;
      c.enqueue(id, "cluster");
      await c.tick();
      const first = last + 1;
      last += minutes.length;
      for (let i = 1; i <= Math.max(...minutes); i++) {
        for (const [k, m] of minutes.entries()) if (m === i) c.executor.run(dir(`${first + k}-0`, id), "node7");
        await pass(c, MINUTE);
      }
      return id;
    };
    const first = await go([2, 2, 2, 20], { resources: { cores: 2.5, memoryMb: 100 }, estimateMinutes: 30 });
    size.hourStartsAt = Date.now() + 95 * MINUTE;
    await pass(c, 5 * MINUTE); // it is probed again
    const second = await go([1, 1], { estimateMinutes: 30 });
    expect(starts()).toMatchObject([
      { jobId: second, tasks: 2, cores: 1, askedMinutes: 90, waitedMinutes: 1, expectedWaitMinutes: 90 },
      { jobId: first, tasks: 1, cores: 2.5, askedMinutes: 90, waitedMinutes: 20 },
      { jobId: first, tasks: 3, cores: 2.5, askedMinutes: 90, waitedMinutes: 2 },
    ]);
    expect(starts()![1]).not.toHaveProperty("expectedWaitMinutes"); // Slurm had not said
    expect(starts()![0]!.at).toBe(new Date().toISOString());

    // Handed over one after the other, and started together.
    const { id } = (await c.api("alice", "POST", "/api/jobs", job(2))).body;
    for (let i = 0; i < 2; i++) {
      c.enqueue(id, "cluster", 1);
      await pass(c, 10 * MINUTE);
    }
    for (const t of [last + 1, last + 2]) c.executor.run(dir(`${t}-0`, id), "node7");
    await pass(c, MINUTE);
    expect(starts()!.slice(0, 2).map((s) => [s.jobId, s.tasks, s.waitedMinutes]).sort()).toEqual([[id, 1, 11], [id, 1, 21]]);
    last += 2;

    for (let i = 0; i < 7; i++) await go([1]);
    expect(starts()).toHaveLength(10);
    expect(starts()!.at(-1)).toMatchObject({ jobId: second });
    // After a week they tell nothing any more, nor to another partition of that name.
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * MINUTE);
    expect(starts()).toBeUndefined();
    await go([1]);
    expect(starts()).toHaveLength(1);
    vi.setSystemTime(Date.now() + 1000);
    for (const t of c.slaim.store.runningTasks("cluster")) c.slaim.store.finishTask(t.id, 0);
    await c.api("admin", "POST", "/api/admin/machines/cluster/drain");
    expect((await c.api("admin", "DELETE", "/api/admin/machines/cluster")).status).toBe(200);
    await add(c, "cluster", "batch");
    expect(starts()).toBeUndefined();
  });

  it("sees of tasks that went together what the one that waited the shortest was expected to wait, also if that is not known", async () => {
    const c = await withPartition();
    await connect(c, "alice");
    const { store } = c.slaim;
    vi.setSystemTime(Math.ceil(Date.now() / (5 * MINUTE)) * 5 * MINUTE);
    for (const [jobId, second] of [[1, 30 * MINUTE], [2, null]] as const) {
      await c.api("alice", "POST", "/api/jobs", job(2));
      store.enqueue({ machine: "cluster", jobId, count: 2, fit: admits(store.getMachine("cluster")!, store.getParams()) });
      const ids = store.listTasks({ jobId, limit: 2 }).map((t) => t.id);
      for (const [i, expectedWaitMs] of [10 * MINUTE, second].entries()) {
        store.startTask(ids[i]!, true);
        store.recordHandOver(ids[i]!, { askedMinutes: 60, expectedWaitMs });
        vi.setSystemTime(Date.now() + 1000);
      }
      const at = Date.now();
      for (const [i, id] of ids.entries()) store.recordSlurmStart(id, at + 500 * i);
      expect(store.slurmStarts("cluster", 0, 10).find((s) => s.jobId === jobId)).toMatchObject({ at: at + 500, tasks: 2, waitedMs: 1500, expectedWaitMs: second });
    }
  });

  it("can take back what waits in Slurm, which is told of it at once", async () => {
    const back = (more: object) => call(["dequeue", { machine: "cluster", reason: "m1 is free", ...more }]);
    const model = scripted(back({}), back({ waitingInSlurm: true }), back({ waitingInSlurm: true }), say("Taken back."));
    const c = await withPartition({}, {}, { agentModel: () => model });
    await connect(c, "alice");
    await c.api("alice", "POST", "/api/jobs", job(2));
    c.enqueue(1, "cluster");
    await c.tick();
    await pass(c, MINUTE);
    await turnAgent(c, true);
    await c.settle();
    const run = c.slaim.store.getAgentRun(1)!;
    expect(run.steps.slice(0, 3).map((s) => s.toolCalls[0]!.output)).toEqual([
      { ok: false, error: "no pending tasks in cluster's queue" },
      { ok: true, changes: [{ machine: "cluster", jobId: 1, tasks: 2 }] },
      { ok: false, error: "no pending tasks in cluster's queue, and none in Slurm that can be taken back now" },
    ]);
    expect((await c.api("alice", "GET", "/api/tasks/1/history")).body.at(-1)).toMatchObject({ reason: "dequeued", state: "queued", machine: "cluster", runId: 1, agentReason: "m1 is free" });
    await c.slaim.monitor.settled();
    expect(c.login.killed.sort()).toEqual([dir("1-0"), dir("2-0")]);
  });

  it("is told what stays in Slurm as nobody can ask there, and what waits until it is out", async () => {
    const back = (machine: string) => call(["dequeue", { machine, reason: "m1 is free", waitingInSlurm: true }]);
    const place = call(["enqueue", { entries: [{ machine: "m1", jobId: 1, count: 1 }], reason: "m1 is free" }]);
    const model = scripted(back("cluster"), place, call(["query_machine", { machine: "m1" }]), call(["query_task", { taskId: 1 }]), back("cluster"), say("Taken back."));
    const c = await withPartition({}, {}, { agentModel: () => model });
    await c.addMachine("m1");
    for (const [i, user] of ["alice", "bob"].entries()) {
      await connect(c, user);
      await c.api(user, "POST", "/api/jobs", job(1));
      c.enqueue(i + 1, "cluster");
    }
    await c.tick();
    c.login.slurm.keys.set("bob-hpc", []);
    for (let i = 0; i < 6; i++) await pass(c, MINUTE);
    c.login.reachable = false;
    await turnAgent(c, true);
    await c.settle();
    const stayInSlurm = { tasks: 1, why: expect.stringContaining("they may have started") };
    const [first, , onM1, first1, again] = c.slaim.store.getAgentRun(1)!.steps.map((s) => s.toolCalls[0]?.output as any);
    expect(first).toEqual({ ok: true, changes: [{ machine: "cluster", jobId: 1, tasks: 1 }], stayInSlurm });
    expect(onM1).toMatchObject({ queuedTasks: 1, notYetOutOfSlurm: [{ jobId: 1, taskId: 1, partition: "cluster" }] });
    expect(first1).toMatchObject({ state: "pending", machine: "m1", notYetOutOfSlurm: "cluster" });
    expect(again).toEqual({ ok: false, error: "no pending tasks in cluster's queue, and none in Slurm that can be taken back now", stayInSlurm });
  });

  it("is told when an account begins to work, if its user has tasks that wait for a machine", async () => {
    const c = await withPartition();
    await add(c, "second", "other");
    const told = vi.spyOn(c.slaim.store, "addAgentEvent");
    const events = () => told.mock.calls.map(([event]) => event).filter((e) => e.type === "account_works" || e.type === "machine_changed");
    await c.api("bob", "POST", "/api/jobs", job(1));
    await c.api("carol", "POST", "/api/jobs", job(1, { hold: true }));
    // The first account that works makes the partitions ready, of which the agent is told anyway.
    await connect(c, "bob");
    expect(events()).toEqual(["cluster", "second"].map((machine) => ({ type: "machine_changed", machine, status: "ready" })));
    await c.api("alice", "POST", "/api/jobs", job(1));
    for (const user of ["alice", "carol", "dave"]) await connect(c, user);
    const alices = ["cluster", "second"].map((machine) => ({ type: "account_works", user: "alice", machine }));
    expect(events().slice(2)).toEqual(alices);
    // It works still, which is nothing new; and one of them takes nothing now.
    await c.api("alice", "POST", `/api/slurm/${LOGIN}/check`);
    await c.api("admin", "POST", "/api/admin/machines/second/drain", {});
    c.login.reachable = false;
    await c.api("alice", "POST", `/api/slurm/${LOGIN}/check`);
    c.login.reachable = true;
    await pass(c, 5 * MINUTE);
    expect(events().filter((e) => e.type === "account_works")).toEqual([...alices, alices[0]]);
  });
});
