import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer, text } from "node:stream/consumers";
import { expect, it, vi } from "vitest";
import { addressKey, transferScope, type Target } from "../src/executor/types.ts";
import { job, newJob, startOn, tempDir, testCluster } from "./helpers.ts";
import { LocalExecutor } from "./local-executor.ts";

const endpoint = { host: "data", port: 2022 };
const definition = {
  name: "hpc", host: "login", port: 2222, jumpHost: "via@gate", workDir: "/scratch/{user}/jobs", transfer: endpoint, transferLimit: 2,
};
const clusters = "/api/admin/clusters";

it("uses a single account for two environments called batch, but not for another cluster at the same address", async () => {
  const c = testCluster();
  const login = c.executor.addCluster("login", { batch: {} });
  const create = (options = {}) => c.api("admin", "POST", clusters, { ...definition, ...options });
  expect((await c.api("alice", "POST", clusters, definition)).status).toBe(403);
  for (const bad of [{ name: "login:22" }, { transferLimit: 0 }, { transfer: { host: "-x" } }, { transfer: { ...endpoint, port: 65536 } }, { workDir: "/scratch" }]) {
    expect((await create(bad)).status).toBe(400);
  }
  expect((await create()).status).toBe(201);
  expect((await create()).status).toBe(409);
  expect((await create({ name: "isolated" })).status).toBe(201);
  const add = (name: string, cluster: string, extra = {}) => c.api("admin", "POST", "/api/admin/machines", {
    name, capCores: 2, labels: [name], slurm: { cluster, partition: "batch", setup: `module load ${name}` }, ...extra,
  });
  expect((await add("bad", "hpc", { host: "override" })).status).toBe(400);
  expect((await add("bad", "unknown")).status).toBe(404);
  for (const name of ["a", "b", "c"]) {
    const cluster = name === "c" ? "isolated" : "hpc";
    expect(await add(name, cluster)).toMatchObject({ status: 201, body: { name, cluster, host: "login", port: 2222, labels: [name] } });
  }
  login.slurm.keys.set("ada", [join(c.dataDir, "user_keys", "alice", "id_ed25519")]);
  const access = await c.api("alice", "PUT", "/api/slurm/hpc", { username: "ada" });
  expect(access.body.clusters).toMatchObject([
    { address: "hpc", login: "login:2222", transfer: "data:2022", username: "ada", partitions: [{ machine: "a", works: true }, { machine: "b", works: true }] },
    { address: "isolated", username: null, partitions: [{ machine: "c", works: false }] },
  ]);
  const starts = vi.spyOn(c.executor, "startTask");
  for (const name of ["a", "b"]) {
    const submitted = await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(submitted.body.id, name);
  }
  await c.tick();
  const targets = starts.mock.calls.map(([t]) => t);
  expect(targets.map((t) => t.slurm?.setup).sort()).toEqual(["module load a", "module load b"]);
  expect(new Set(targets.map(transferScope)).size).toBe(1);
  for (const t of targets) expect(t).toMatchObject({
    user: "ada", host: "login", port: 2222, workDir: "/scratch/ada/jobs", jumpHost: { host: "gate", user: "via" },
    transfer: { ...endpoint, cluster: "hpc", owner: "alice", limit: 2 },
  });
  const store = c.slaim.store;
  const m = store.getMachine("a")!;
  const before = store.slurmAccess(m);
  const checks = vi.spyOn(c.executor, "checkTransfer");
  const resize = vi.spyOn(c.executor, "setTransferLimit");
  const put = (change: object) => c.api("admin", "PUT", `${clusters}/hpc/transfers`, change);
  expect((await put({ transferLimit: 5, transfer: endpoint })).status).toBe(200);
  expect(resize).toHaveBeenCalledWith("hpc", 5, store.getCluster("hpc")!.registration);
  expect(store.slurmAccess(m)).toEqual(before);
  expect(store.transferVerified("alice", "hpc")).toBe(true);
  expect(checks).not.toHaveBeenCalled();
  expect((await put({ transfer: null })).status).toBe(409);
  expect(resize).toHaveBeenCalledTimes(1);
});

it("tries a refused key on the transfer host only once across the cluster", async () => {
  const c = testCluster();
  c.executor.addCluster("login", { batch: {} });
  await c.api("admin", "POST", clusters, definition);
  for (const name of ["a", "b"]) {
    await c.api("admin", "POST", "/api/admin/machines", { name, capCores: 2, slurm: { cluster: "hpc", partition: "batch" } });
  }
  const checks = vi.spyOn(c.executor, "checkTransfer").mockRejectedValue(new Error("ada@data: Permission denied (publickey)."));
  await c.api("alice", "PUT", "/api/slurm/hpc", { username: "ada" });
  expect(checks).toHaveBeenCalledTimes(1);
  await c.api("admin", "PUT", `${clusters}/hpc/transfers`, { transferLimit: 1 });
  expect(checks).toHaveBeenCalledTimes(1);
});

it("inherits a migrated transfer route for legacy additions and closes access on a failed route change", async () => {
  const c = testCluster();
  const login = c.executor.addCluster("login", { batch: {} });
  c.slaim.store.addCluster({ ...definition, name: "login:2222", jumpHost: null });
  login.slurm.keys.set("ada", [join(c.dataDir, "user_keys", "alice", "id_ed25519")]);
  const add = (extra = {}) => c.api("admin", "POST", "/api/admin/machines", { name: "a", host: "login", port: 2222, slurm: { partition: "batch" }, capCores: 2, ...extra });
  expect((await add({ workDir: "other" })).status).toBe(409);
  expect((await add()).body).toMatchObject({ cluster: "login:2222", workDir: definition.workDir });
  const checks = vi.spyOn(c.executor, "checkTransfer");
  await c.api("alice", "PUT", "/api/slurm/login:2222", { username: "ada" });
  expect(checks.mock.calls[0]![0].transfer).toMatchObject(endpoint);
  await c.api("admin", "PUT", `${clusters}/login:2222/transfers`, { transferLimit: 1 });
  expect(checks).toHaveBeenCalledTimes(1);
  expect(c.slaim.store.getCluster("login:2222")).toMatchObject({ transfer: endpoint, transferLimit: 1 });
  const store = c.slaim.store;
  store.createJob(newJob(1));
  startOn(store, store.getTask(1)!, "a");
  store.finishTask(1, 0);
  checks.mockRejectedValueOnce(new Error("unshared directory"));
  expect((await c.api("admin", "PUT", `${clusters}/login:2222/transfers`, { transfer: { host: "broken" } })).status).toBe(200);
  expect(checks.mock.calls.at(-1)![0].transfer).toMatchObject({ host: "broken", port: null });
  expect((await c.api("alice", "GET", "/api/slurm")).body.clusters[0].partitions[0]).toMatchObject({ works: false, error: "unshared directory" });
  const files = vi.spyOn(c.executor, "listFiles");
  expect(await c.api("alice", "GET", "/api/tasks/1/files")).toMatchObject({ status: 503, body: { error: expect.stringMatching(/not verified/) } });
  expect(files).not.toHaveBeenCalled();
  await c.api("admin", "PUT", `${clusters}/login:2222/transfers`, { transfer: null });
  expect(checks.mock.calls.at(-1)![0].transfer).toMatchObject({ host: "login", port: 2222 });
});

async function completedTask() {
  const c = testCluster();
  const login = c.executor.addCluster("login", { batch: {} });
  login.slurm.keys.set("ada", [join(c.dataDir, "user_keys", "alice", "id_ed25519")]);
  await c.api("admin", "POST", clusters, definition);
  await c.api("admin", "POST", "/api/admin/machines", { name: "a", capCores: 2, slurm: { cluster: "hpc", partition: "batch" } });
  const store = c.slaim.store;
  store.createJob(newJob(1));
  startOn(store, store.getTask(1)!, "a");
  store.finishTask(1, 0);
  const reads = vi.spyOn(c.executor, "readFile").mockImplementation(async () => Readable.from([Buffer.from("done")]));
  const connect = (username = "ada") => c.api("alice", "PUT", "/api/slurm/hpc", { username });
  const check = () => c.api("alice", "POST", "/api/slurm/hpc/check");
  const result = () => c.api("alice", "GET", "/api/tasks/1/files/result");
  return { ...c, login, store, reads, connect, check, result };
}

it("keeps a verified file route through sbatch rejection, poll failure and a login outage", async () => {
  const c = await completedTask();
  c.login.slurm.refuses = "sbatch: expired allocation";
  expect((await c.connect()).body.clusters[0].partitions[0]).toMatchObject({ works: false, error: c.login.slurm.refuses });
  expect(await c.result()).toMatchObject({ status: 200, body: "done" });
  c.store.setSlurmAccess(c.store.getMachine("a")!, "alice", "poll failed");
  expect(await c.result()).toMatchObject({ status: 200, body: "done" });
  c.login.reachable = false;
  expect((await c.check()).body.clusters[0].partitions[0].works).toBe(false);
  expect(await c.result()).toMatchObject({ status: 200, body: "done" });
  // An actual endpoint change must invalidate the proof even while the login node is down.
  await c.api("admin", "PUT", `${clusters}/hpc/transfers`, { transfer: { host: "new" } });
  expect((await c.result()).status).toBe(503);
  expect(c.reads).toHaveBeenCalledTimes(3);
});

it("rejects an obsolete success after a failed recheck and revokes a proof on account replacement", async () => {
  const c = await completedTask();
  await c.connect();
  expect((await c.result()).status).toBe(200);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const checks = vi.spyOn(c.executor, "checkTransfer").mockReturnValueOnce(held).mockRejectedValueOnce(new Error("different directory"));
  const stale = c.check();
  await vi.waitFor(() => expect(checks).toHaveBeenCalledTimes(1));
  await c.check();
  expect((await c.result()).status).toBe(503);
  release();
  await stale;
  expect((await c.result()).status).toBe(503);
  expect(c.store.hasSlurmAccess(c.store.getMachine("a")!, "alice")).toBe(false);
  await c.check();
  expect((await c.result()).status).toBe(200);
  c.login.reachable = false;
  await c.connect("different-user");
  expect((await c.result()).status).toBe(503);
  expect(c.reads).toHaveBeenCalledTimes(2);
});

/** Run both endpoints locally and record which side actually received each command. */
class HostPair extends LocalExecutor {
  commands: string[] = [];
  transferHome = this.home;
  protected override argv(t: Target, args: string[] = [], command = "sh"): string[] {
    if (!args.length) this.commands.push(addressKey(t));
    const argv = super.argv(t, args, command);
    return argv.map((a) => a.startsWith("HOME=") && t.host === "data" ? `HOME=${this.transferHome}` : a);
  }
}
const target: Target = {
  user: "ada", host: "login", port: 2222, workDir: "slaim",
  slurm: { partition: "batch", account: null, setup: "sbatch() { :; }", sbatchArgs: null },
  transfer: { ...endpoint, cluster: "hpc", owner: "alice", limit: 1 },
};

it.each([endpoint, { host: "login", port: 2222 }])("stages and downloads through $host:$port only", async (place) => {
  const e = new HostPair();
  const t = { ...target, transfer: { ...target.transfer!, ...place } };
  await e.checkTransfer(t);
  expect(readdirSync(e.dir("cache"))).toEqual([]);
  expect(readdirSync(e.dir("users"))).toEqual([]);
  expect(e.commands[0]).toBe("login:2222");
  e.commands = [];
  const f = { hash: createHash("sha256").update("hi").digest("hex"), size: 2 };
  const signal = new AbortController().signal;
  expect(await e.missingInputs(t, [f], signal)).toEqual([f.hash]);
  await e.putInput(t, f, Readable.from(["hi"]), signal);
  expect(await e.missingInputs(t, [f], signal)).toEqual([]);
  const dir = "users/alice/task";
  mkdirSync(e.dir(dir), { recursive: true });
  writeFileSync(e.dir(`${dir}/result`), "ok");
  expect(await e.listFiles(t, dir)).toEqual([{ path: "result", size: 2 }]);
  expect(await text((await e.readFile(t, dir, "result"))!)).toBe("ok");
  expect((await buffer((await e.archive(t, dir))!)).length).toBeGreaterThan(0);
  expect(new Set(e.commands)).toEqual(new Set([addressKey(place)]));
  e.commands = [];
  await e.startTask(t, { runDir: "users/alice/start", command: "true", env: {} });
  expect(e.commands).toEqual(["login:2222"]);
});

it("rejects a different home and never retries an inaccessible transfer on the login host", async () => {
  const e = new HostPair();
  e.transferHome = tempDir();
  mkdirSync(join(e.transferHome, "slaim", "users"), { recursive: true });
  await expect(e.checkTransfer(target)).rejects.toThrow(/data:2022.*shared directory.*cannot see files/);
  expect(e.commands.filter((at) => at === "data:2022")).toHaveLength(1);
  expect(readdirSync(e.dir("users"))).toEqual([]);
  e.transferHome = join(tempDir(), "inaccessible");
  await expect(e.checkTransfer(target)).rejects.toThrow(/data:2022.*shared directory/);
  e.commands = [];
  expect(await e.readFile(target, "task", "output")).toBeNull();
  expect(e.commands).toEqual(["data:2022"]);
});

it("bounds transfers across accounts and partitions without blocking another cluster", async () => {
  const e = new HostPair();
  const blocked = await e.streamOf(target, "exec head -c 8000000 /dev/zero");
  const second = e.streamOf({ ...target, user: "other", slurm: { ...target.slurm!, partition: "long" } }, "echo second");
  const independent = await e.streamOf({ ...target, transfer: { ...target.transfer!, cluster: "other", host: "elsewhere" } }, "echo next");
  expect(await text(independent)).toBe("next\n");
  expect(e.commands).toEqual(["data:2022", "elsewhere:2022"]);
  blocked.destroy();
  expect(await text(await second)).toBe("second\n");
});

it("frees a stalled reader's only transfer slot for a different user's input staging", async () => {
  const e = new HostPair({ timeoutMs: 500 });
  const blocked = await e.streamOf(target, "exec head -c 8000000 /dev/zero");
  const failed = new Promise<Error>((resolve) => blocked.once("error", resolve));
  const other = { ...target, user: "other", transfer: { ...target.transfer!, owner: "bob" } };
  const f = { hash: createHash("sha256").update("ok").digest("hex"), size: 2 };
  const staging = e.putInput(other, f, Readable.from(["ok"]), new AbortController().signal);
  expect(await failed).toMatchObject({ message: expect.stringContaining("no progress") });
  await staging;
  expect(e.commands).toEqual(["data:2022", "data:2022"]);
});

it("keeps streaming while data moves even past the idle timeout", async () => {
  const e = new HostPair({ timeoutMs: 1000 });
  const active = await e.streamOf(target, "for i in 1 2 3 4; do printf %s $i; sleep 0.4; done");
  expect(await text(active)).toBe("1234");
});

it("changes only the limit while a submission check is pending or a cancellation is outstanding", async () => {
  const c = await completedTask();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  const checks = vi.spyOn(c.executor, "checkAccess").mockReturnValueOnce(pending);
  const connecting = c.connect();
  await vi.waitFor(() => expect(checks).toHaveBeenCalledTimes(1));
  const put = (change: object) => c.api("admin", "PUT", `${clusters}/hpc/transfers`, change);
  expect((await put({ transferLimit: 7 })).status).toBe(200);
  release();
  await connecting;
  expect(c.store.hasSlurmAccess(c.store.getMachine("a")!, "alice")).toBe(true);
  const starting = vi.spyOn(c.slaim.dispatcher, "startingOn").mockReturnValue(1);
  expect((await put({ transferLimit: 6 })).status).toBe(200);
  expect((await put({ transfer: null })).status).toBe(409);
  starting.mockRestore();
  c.store.addKill("a", "users/alice/jobs/1/1-0");
  expect((await put({ transferLimit: 5 })).status).toBe(200);
  expect((await put({ transfer: null })).status).toBe(409);
  expect(checks).toHaveBeenCalledTimes(1);
});

const hold = (e: HostPair, user: string, limit = 1) =>
  e.streamOf({ ...target, user, transfer: { ...target.transfer!, owner: user, limit } }, "exec head -c 8000000 /dev/zero");

it("resizes a live stream queue in both directions and ignores stale targets after the queue drains", async () => {
  const e = new HostPair();
  const first = await hold(e, "a");
  const second = hold(e, "b");
  const third = hold(e, "c");
  const fourth = hold(e, "d");
  // A short cache lookup uses the transfer host even with the only stream slot busy.
  expect(await e.missingInputs(target, [], new AbortController().signal)).toEqual([]);
  expect(e.commands).toEqual(["data:2022", "data:2022"]);
  e.setTransferLimit("hpc", 3);
  const running = await Promise.all([second, third]);
  expect(e.commands).toHaveLength(4);
  e.setTransferLimit("hpc", 1);
  for (const stream of running) {
    expect((await buffer(stream)).length).toBe(8000000);
    expect(e.commands).toHaveLength(4);
  }
  await buffer(first);
  expect((await buffer(await fourth)).length).toBe(8000000);
  expect(e.commands).toHaveLength(5);
  const old = await hold(e, "a", 3);
  const queued = hold(e, "b", 3);
  await e.missingInputs(target, [], new AbortController().signal);
  expect(e.commands).toHaveLength(7);
  old.destroy();
  (await queued).destroy();
});

it("does not reserve cluster slots while a user waits for one of their own SSH sessions", async () => {
  const e = new HostPair();
  const three = await Promise.all([hold(e, "a", 4), hold(e, "a", 4), hold(e, "a", 4)]);
  const fourth = hold(e, "a", 4);
  const other = await hold(e, "b", 4);
  expect(e.commands).toHaveLength(4);
  for (const s of three) s.destroy();
  other.destroy();
  (await fourth).destroy();
});

it("removes only an empty cluster and leaves no account, proof or late response for a new registration", async () => {
  const c = await completedTask();
  await c.connect();
  const original = c.store.getCluster("hpc")!;
  const path = `${clusters}/hpc`;
  const guard = `?registration=${original.registration}`;
  const history = c.store.taskHistory(1);
  expect((await c.api("alice", "DELETE", path)).status).toBe(403);
  expect((await c.api("admin", "DELETE", path + "?force=true")).status).toBe(409);
  expect(c.store.transferVerified("alice", "hpc")).toBe(true);
  expect((await c.result()).status).toBe(200);

  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const checks = vi.spyOn(c.executor, "checkTransfer").mockReturnValueOnce(held);
  const pending = c.check();
  await vi.waitFor(() => expect(checks).toHaveBeenCalledTimes(1));
  await c.api("admin", "POST", "/api/admin/machines/a/drain", { draining: true });
  expect((await c.api("admin", "DELETE", "/api/admin/machines/a")).status).toBe(200);
  const resize = vi.spyOn(c.executor, "setTransferLimit");
  expect((await c.api("admin", "DELETE", path + guard)).status).toBe(200);
  expect(resize).toHaveBeenCalledWith("hpc", null, original.registration);
  expect(c.store.listAudit(1)[0]).toMatchObject({ user: "admin", key: "clusters.hpc", newValue: "(removed)" });
  expect(c.store.taskHistory(1)).toEqual(history);
  expect(c.store.getSlurmAccount("alice", "hpc")).toBeUndefined();
  expect(c.store.transferVerified("alice", "hpc")).toBe(false);
  expect((await c.api("admin", "DELETE", path)).status).toBe(404);

  const replacement = (await c.api("admin", "POST", clusters, definition)).body;
  expect(replacement.registration).not.toBe(original.registration);
  expect((await c.api("admin", "DELETE", path + guard)).status).toBe(409);
  expect((await c.api("admin", "PUT", path + "/transfers" + guard, { transferLimit: 10 })).status).toBe(409);
  const machine = { name: "a", capCores: 2, slurm: { cluster: "hpc", partition: "batch" } };
  expect((await c.api("admin", "POST", "/api/admin/machines" + guard, machine)).status).toBe(409);
  expect((await c.api("admin", "POST", "/api/admin/machines", machine)).status).toBe(201);
  expect((await c.api("alice", "PUT", "/api/slurm/hpc" + guard, { username: "ada" })).status).toBe(409);
  checks.mockRejectedValueOnce(new Error("unshared directory"));
  await c.connect();
  release();
  await pending;
  expect(c.store.transferVerified("alice", "hpc")).toBe(false);
  expect(c.store.hasSlurmAccess(c.store.getMachine("a")!, "alice")).toBe(false);
});

it("rejects queued streams and old targets without taking slots from a replacement cluster", async () => {
  const e = new HostPair();
  const at = (registration: string) => ({ ...target, transfer: { ...target.transfer!, registration } });
  e.setTransferLimit("hpc", 1, "first");
  const active = await e.streamOf(at("first"), "exec head -c 8000000 /dev/zero");
  const waiting = expect(e.streamOf(at("first"), "echo old")).rejects.toThrow(/removed/);
  await e.missingInputs(at("first"), [], new AbortController().signal);
  e.setTransferLimit("hpc", null, "first");
  e.setTransferLimit("hpc", 2, "second");
  await waiting;
  expect(transferScope(at("first"))).not.toBe(transferScope(at("second")));
  await expect(e.streamOf(at("first"), "echo old")).rejects.toThrow(/removed/);
  expect(await text(await e.streamOf(at("second"), "echo new"))).toBe("new\n");
  active.destroy();
});
