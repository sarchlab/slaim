import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSlaim, type Slaim } from "../../src/app.ts";
import { parseConfig } from "../../src/config.ts";
import { admits, runDir } from "../../src/db.ts";
import { SshExecutor } from "../../src/executor/ssh.ts";
import { ensureHeadKey } from "../../src/keys.ts";

/**
 * End-to-end tests against a real Slurm, in containers (see slurm/): users
 * alice and bob have accounts on its login node, and connect them to slaim.
 * The policy agent is off: the tests put the tasks in the partitions' queues,
 * and one that goes back to the global queue stays there to be looked at.
 */

const IMAGE = "slaim-test-slurm";
const hasDocker = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

const run = promisify(execFile);
const docker = async (...args: string[]) => (await run("docker", args)).stdout.trim();

describe.skipIf(!hasDocker)("partitions of a Slurm cluster", () => {
  const dataDir = mkdtempSync("/tmp/slaim-it-");
  const network = `slaim-slurm-${process.pid}`;
  /**
   * The hosts of slurm.conf: `head`, where users log in and jobs run, and
   * `apart`, a node with home directories of its own. From `apart` one gets to
   * `head` by that name, which nobody knows outside of the containers' network.
   */
  const containers = new Map<string, string>();
  const tokens = new Map<string, string>();
  let slaim: Slaim;
  let address: string;
  /** Of `apart`. */
  let gate: string;

  async function api(user: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    if (!tokens.has(user)) {
      const res = await slaim.app.request("/api/auth/dev-login", { method: "POST", body: JSON.stringify({ login: user }) });
      tokens.set(user, ((await res.json()) as { token: string }).token);
    }
    const res = await slaim.app.request(path, {
      method,
      headers: { authorization: `Bearer ${tokens.get(user)}` },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return { status: res.status, body: text };
    }
  }

  /** Run a script as root, on the login node or on the other host. */
  const onHead = (script: string) => docker("exec", containers.get("head")!, "sh", "-c", script);
  const onApart = (script: string) => docker("exec", containers.get("apart")!, "sh", "-c", script);
  /** Of an address `host:port`. */
  const place = (address: string) => ({ host: address.split(":")[0]!, port: Number(address.split(":")[1]) });

  /** Adds a partition as a machine. The setup line is as noisy as those of real sites are, and would eat what comes on stdin. */
  async function addPartition(name: string, partition: string, setup = "echo welcome; cat", at = address, jumpHost?: string) {
    const res = await api("admin", "POST", "/api/admin/machines", { name, ...place(at), capCores: 64, slurm: { partition, setup, jumpHost } });
    expect(res.status).toBe(201);
    return res.body;
  }

  /** What `user` is told of an account: whether it works on a partition, or why not. */
  const access = async (user: string, machine = "batch") =>
    (await api(user, "GET", "/api/slurm")).body.clusters.flatMap((c: any) => c.partitions).find((p: any) => p.machine === machine);
  const connect = async (user: string, username: string, at = address) => (await api(user, "PUT", `/api/slurm/${at}`, { username })).body;
  /** Puts the key that slaim shows a user into an account on the cluster. */
  async function installKey(user: string, username: string) {
    const { publicKey } = (await api(user, "GET", "/api/slurm")).body;
    const ssh = `/home/${username}/.ssh`;
    await onHead(`mkdir -p -m 700 ${ssh} && echo '${publicKey}' >> ${ssh}/authorized_keys && chown -R ${username}: ${ssh}`);
  }

  /** As shared storage often has it: what is made in the directory is open to others, whatever the umask. */
  const openWhatIsMadeIn = (dir: string) => `setfacl -d -m u::rwx,g::rwx,o::rwx ${dir}`;

  /** Submits a job of one task, puts it in the partition's queue, and returns the task's id. */
  async function start(user: string, machine: string, command: string, extra: Record<string, unknown> = {}): Promise<number> {
    const res = await api(user, "POST", "/api/jobs", { resources: { cores: 1, memoryMb: 100 }, tasks: [{ command }], ...extra });
    expect(res.status).toBe(201);
    return enqueue(res.body.id, machine);
  }
  function enqueue(jobId: number, machine: string): number {
    expect(slaim.store.enqueue({ machine, jobId, count: 1, fit: admits(slaim.store.getMachine(machine)!, slaim.store.getParams()) })).toBe(1);
    slaim.dispatcher.schedule();
    return slaim.store.listTasks({ jobId, limit: 1 })[0]!.id;
  }
  const waitFor = (taskId: number, done: (task: any) => boolean) =>
    vi.waitFor(async () => {
      const task = (await api("admin", "GET", `/api/tasks/${taskId}`)).body;
      if (!done(task)) throw new Error(`task ${taskId} is stuck: ${JSON.stringify(task)}`);
      return task;
    }, { timeout: 60_000, interval: 200 });
  const runs = (t: any) => t.state === "running" && !t.waitsInSlurm;
  const finished = (t: any) => ["succeeded", "failed"].includes(t.state);
  const sentBack = (t: any) => t.state === "queued";
  const lastReason = async (taskId: number) => (await api("admin", "GET", `/api/tasks/${taskId}/history`)).body.at(-1).reason;
  /** Of the task's present attempt, under the work directory. */
  const runDirOf = (taskId: number) => {
    const task = slaim.store.getTask(taskId)!;
    return runDir(slaim.store.getJob(task.jobId)!, task);
  };
  const stdout = async (taskId: number) => (await api("admin", "GET", `/api/tasks/${taskId}/files/stdout`)).body;

  beforeAll(async () => {
    await docker("build", "-q", "-t", IMAGE, join(import.meta.dirname, "slurm"));
    await docker("network", "create", network);
    for (const host of ["head", "apart"]) {
      containers.set(host, await docker("run", "-d", "--rm", "--network", network, "--hostname", host, "--network-alias", host, ...(host === "head" ? ["--network-alias", "transfer"] : []), "-p", "127.0.0.1::22", IMAGE));
    }
    [address, gate] = await Promise.all(["head", "apart"].map(async (host) => (await docker("port", containers.get(host)!, "22")).split("\n")[0]!)) as [string, string];
    await vi.waitFor(async () => expect(await onHead("sinfo --noheader --format=%T | sort -u")).toBe("idle"), { timeout: 60_000, interval: 500 });

    const { keyPath, publicKey } = ensureHeadKey(dataDir);
    const executor = new SshExecutor({ keyPath, hostKeysDir: join(dataDir, "host_keys"), slurmGraceSeconds: 2 });
    // As the first connection would find it, which would leave it in the known hosts of whoever runs the tests.
    const hostKey = (await onHead("cut -d ' ' -f 1,2 /etc/ssh/ssh_host_ed25519_key.pub")).trim(); // of the image, so of both
    for (const at of [address, gate, "head:22", "transfer:22"]) executor.trustHostKey(place(at), hostKey);
    slaim = createSlaim(parseConfig({ auth: { admins: ["admin"], devMode: true } }), { dataDir, executor, headPublicKey: publicKey });
    slaim.settings.update("monitor", { pollIntervalSeconds: 0.5, slurmPollSeconds: 1, unreachableAfterPolls: 2, reprobeMinutes: 0.05 }, "admin");
    for (const user of ["alice", "bob"]) slaim.store.upsertUser(user, false);
    slaim.start();
    await addPartition("batch", "batch");
  });

  afterAll(async () => {
    await slaim?.stop();
    for (const c of containers.values()) spawnSync("docker", ["rm", "-f", c], { stdio: "ignore" });
    spawnSync("docker", ["network", "rm", network], { stdio: "ignore" });
  });

  it("lets a user connect their account by putting slaim's key for them into it, and runs a job there as that account", async () => {
    // The head's own key opens the account, and is not offered.
    await onHead(`install -d -m 700 -o alice -g alice /home/alice/.ssh && echo '${ensureHeadKey(dataDir).publicKey}' > /home/alice/.ssh/authorized_keys && chown alice: /home/alice/.ssh/authorized_keys`);
    await onHead(openWhatIsMadeIn("/home/alice"));
    const { publicKey } = await connect("alice", "alice");
    expect(publicKey).toMatch(/^ssh-ed25519 \S+ slaim:alice$/);
    expect(await access("alice")).toMatchObject({ works: false, error: expect.stringContaining("Permission denied") });
    await installKey("alice", "alice");
    await api("alice", "POST", `/api/slurm/${address}/check`);
    expect(await access("alice")).toMatchObject({ works: true, error: null });
    const machine = (await api("alice", "GET", "/api/machines")).body[0];
    expect(machine).toMatchObject({
      name: "batch", status: "ready", error: null, sshUser: null, os: "linux", cores: 4, memoryMb: 4000, load1: null, freeMemoryMb: null,
      slurm: { size: { nodes: 1, freeCores: 4, largestNodes: [{ cores: 4, memoryMb: 4000 }], maxMinutes: 1440 } },
    });
    expect(["x86_64", "arm64"]).toContain(machine.arch);

    const job = await api("alice", "POST", "/api/jobs", {
      hold: true, resources: { cores: 1, memoryMb: 100 },
      tasks: [{ command: 'echo "$GREETING from $(whoami) on $(hostname)"; ./shout < in.txt > out.txt; sleep 3', env: { GREETING: "it's \"hello\"" }, inputs: { "in.txt": "data/{os}.txt", shout: "shout" } }],
    });
    for (const [path, content] of [["data/linux.txt", "hello slaim\n"], ["shout", "#!/bin/sh\ntr a-z A-Z\n"]]) {
      expect((await api("alice", "PUT", `/api/jobs/${job.body.id}/inputs/${path}`, content)).status).toBe(201);
    }
    await api("alice", "POST", `/api/jobs/${job.body.id}/start`);
    const taskId = enqueue(job.body.id, "batch");
    const done = await waitFor(taskId, finished);
    expect(done).toMatchObject({ state: "succeeded", exitCode: 0, attempt: 0, machine: "batch", node: "head" });
    // As Slurm counts it, not as the polls saw it.
    expect(done.finishedAt - done.startedAt).toBeGreaterThanOrEqual(2000);
    expect(done.finishedAt - done.startedAt).toBeLessThan(10_000);
    expect(await stdout(taskId)).toBe("it's \"hello\" from alice on head\n");
    expect((await api("alice", "GET", `/api/tasks/${taskId}/files/out.txt`)).body).toBe("HELLO SLAIM\n");
    expect(await onHead(`stat -c %U /home/alice/slaim/users/alice/jobs/${job.body.id}/*/out.txt`)).toBe("alice");
  });

  it("gives nothing to a user who claims another's account, also while its owner is connected", async () => {
    await connect("bob", "alice");
    for (let i = 0; i < 2; i++) {
      await api("alice", "POST", `/api/slurm/${address}/check`); // her connection is open
      expect(await access("alice")).toMatchObject({ works: true, error: null });
      await api("bob", "POST", `/api/slurm/${address}/check`);
      expect(await access("bob")).toMatchObject({ works: false, error: expect.stringContaining("Permission denied") });
    }
  });

  it("runs each user's tasks under their own account, which keeps their files to themselves", async () => {
    await onHead(`install -d -m 755 -o bob -g bob /home/bob/slaim && ${openWhatIsMadeIn("/home/bob/slaim")}`); // is there already, and open
    await connect("bob", "bob");
    await installKey("bob", "bob");
    await api("bob", "POST", `/api/slurm/${address}/check`);
    expect(await access("bob")).toMatchObject({ works: true, error: null });
    const [alices, bobs] = await Promise.all([
      start("alice", "batch", "whoami; ls /home/bob/slaim; ls /home/bob/slaim/cache; ls /home/bob/slaim/users"),
      start("bob", "batch", "whoami; ls /home/alice/slaim"),
    ]);
    const denied = (path: string) => `ls: cannot open directory '${path}': Permission denied\n`;
    for (const [taskId, said, stderrTail] of [
      [alices, "alice\ncache\nusers\n", denied("/home/bob/slaim/cache") + denied("/home/bob/slaim/users")],
      [bobs, "bob\n", denied("/home/alice/slaim")],
    ] as const) {
      expect(await waitFor(taskId, finished)).toMatchObject({ state: "failed", stderrTail, stderrBytes: stderrTail.length, stdoutTail: said, stdoutBytes: said.length });
      expect(await stdout(taskId)).toBe(said);
    }
  });

  it("keeps others out also on the way to a work directory that is not in the home itself", async () => {
    const nested = { name: "nested", ...place(address), capCores: 1, workDir: "work/of/slaim", slurm: { partition: "batch" } };
    expect((await api("admin", "POST", "/api/admin/machines", nested)).status).toBe(201);
    await api("alice", "POST", `/api/slurm/${address}/check`);
    expect(await access("alice", "nested")).toMatchObject({ works: true });
    expect(await onHead("cd /home/alice && stat -c '%a %n' work work/of work/of/slaim")).toBe("700 work\n700 work/of\n700 work/of/slaim");
  });

  it("keeps everything in a work directory outside of the homes, below a directory that is each account's own", async () => {
    // Where both may make directories, alice has made that of bob, and may leave it open to him. (Not where everybody may: there Linux itself follows no link of hers.)
    await onHead("mkdir -m 1755 /scratch && setfacl -m u:alice:rwx,u:bob:rwx /scratch && install -d -m 777 -o alice -g alice /scratch/bob");
    const outside = { name: "scratch", ...place(address), capCores: 4, workDir: "/scratch/{user}/slaim", slurm: { partition: "batch" } };
    expect((await api("admin", "POST", "/api/admin/machines", outside)).body).toMatchObject({ status: "ready", workDir: "/scratch/{user}/slaim" });
    expect(await access("alice", "scratch")).toMatchObject({ works: true, error: null });
    const theirs = { works: false, error: expect.stringContaining("/scratch/bob must be a directory that belongs to this account, as Slaim keeps its files in /scratch/bob/slaim: it is somebody else's") };
    expect(await access("bob", "scratch")).toMatchObject(theirs);
    // Nor a link of hers to a directory that is his. One that root made is the way the cluster has it.
    await onHead("rmdir /scratch/bob && install -d -m 700 -o bob -g bob /volume/bob && ln -s /volume/bob /scratch/bob && chown -h alice /scratch/bob");
    await api("bob", "POST", `/api/slurm/${address}/check`);
    expect(await access("bob", "scratch")).toMatchObject(theirs);
    expect(await onHead("ls -A /volume/bob")).toBe("");
    await onHead("chown -h root /scratch/bob");
    await api("bob", "POST", `/api/slurm/${address}/check`);
    expect(await access("bob", "scratch")).toMatchObject({ works: true, error: null });

    for (const user of ["alice", "bob"]) {
      const { body: job } = await api(user, "POST", "/api/jobs", {
        hold: true, resources: { cores: 1, memoryMb: 100 }, tasks: [{ command: "pwd; cat in.txt > out.txt; sleep 325", inputs: { "in.txt": "in.txt" } }],
      });
      await api(user, "PUT", `/api/jobs/${job.id}/inputs/in.txt`, `for ${user}\n`);
      await api(user, "POST", `/api/jobs/${job.id}/start`);
      const taskId = enqueue(job.id, "scratch");
      await waitFor(taskId, runs);
      const dir = `/scratch/${user}/slaim/${runDirOf(taskId)}`;
      expect(await onHead("squeue --noheader --format='%u %j'")).toBe(`${user} ${dir}`);
      await vi.waitFor(async () => expect(await stdout(taskId)).toBe(`${dir}\n`), 10_000);
      expect((await api(user, "GET", `/api/tasks/${taskId}/files`)).body.map((f: any) => f.path)).toEqual(["in.txt", "out.txt", "stderr", "stdout"]);
      expect((await api(user, "GET", `/api/tasks/${taskId}/files/out.txt`)).body).toBe(`for ${user}\n`);
      expect(await onHead(`stat -c '%U %a' /scratch/${user}/ /scratch/${user}/slaim; ls -d /home/${user}/slaim/users/${user}/jobs/${job.id} 2>&1 || true`)).toMatch(new RegExp(`^${user} 700\n${user} 700\nls: cannot access`));
      await api(user, "POST", `/api/jobs/${job.id}/cancel`);
      await vi.waitFor(async () => expect(await onHead("squeue --noheader; pgrep -f 'sleep 32[5]' || true")).toBe(""), { timeout: 20_000, interval: 500 });
    }
  });

  it("cancels a task that runs, and one that waits in Slurm", async () => {
    const running = await start("alice", "batch", "sleep 321");
    await waitFor(running, runs);
    // Somebody uses the cluster without slaim.
    await onHead("sbatch --cpus-per-task=3 --mem=100M --job-name=other --output=/dev/null --wrap='sleep 600'");
    const waiting = await start("bob", "batch", "sleep 322", { resources: { cores: 2, memoryMb: 100 } });
    await waitFor(waiting, (t) => t.waitsInSlurm);
    await vi.waitFor(async () => expect(await onHead("squeue --noheader --format='%u %T' | sort")).toBe("alice RUNNING\nbob PENDING\nroot RUNNING"), 10_000);
    for (const [user, taskId] of [["bob", waiting], ["alice", running]] as const) {
      const { jobId } = (await api(user, "GET", `/api/tasks/${taskId}`)).body;
      expect((await api(user, "POST", `/api/jobs/${jobId}/cancel`)).status).toBe(200);
    }
    await vi.waitFor(async () => expect(await onHead("squeue --noheader --format=%u; pgrep -f 'sleep 32[12]' || true")).toBe("root"), { timeout: 20_000, interval: 500 });
    await onHead("scancel --name=other");
    expect((await api("alice", "GET", `/api/tasks/${running}`)).body.state).toBe("cancelled");
    expect(slaim.store.pendingKills("batch")).toEqual([]);
  });

  /** Bob uses the cluster without slaim, for so many minutes. */
  const other = (cores: number, minutes: number, partition = "batch") =>
    onHead(`cd / && su bob -c "sbatch --partition=${partition} --cpus-per-task=${cores} --mem=100M --time=${minutes} --job-name=other --output=/dev/null --wrap='sleep 600'"`);
  const noOther = async () => {
    await onHead("scancel --name=other");
    await vi.waitFor(async () => expect(await onHead("squeue --noheader --name=other; sinfo --noheader --partition=batch --format=%t")).toBe("idle"), { timeout: 20_000, interval: 500 });
  };

  it("tells how many cores are free, and when Slurm would start a new task, in whatever zone the cluster is", async () => {
    const probed = async (machine: string) => {
      const { status, slurm: { size: { freeCores, hourStartsAt, longestStartsAt } } } = (await api("admin", "POST", `/api/admin/machines/${machine}/probe`)).body;
      expect(status).toBe("ready");
      return { freeCores, minutes: [hourStartsAt, longestStartsAt].map((at) => Math.round(Math.max(0, at - Date.now()) / 60_000)) };
    };
    await addPartition("whole", "whole", "export TZ=XYZ-9");
    expect([await probed("batch"), await probed("whole")]).toEqual([{ freeCores: 4, minutes: [0, 0] }, { freeCores: 4, minutes: [0, 0] }]);
    // First a part of the node is in use, and then all of it.
    await other(3, 20);
    await vi.waitFor(async () => expect(await onHead("sinfo --noheader --partition=batch --format='%t %C'")).toBe("mix 3/1/0/4"), 10_000);
    expect(await probed("batch")).toEqual({ freeCores: 1, minutes: [0, 0] });
    expect(await probed("whole")).toEqual({ freeCores: 0, minutes: [20, 20] });
    await other(1, 10);
    await vi.waitFor(async () => expect(await onHead("sinfo --noheader --partition=batch --format='%t %C'")).toBe("alloc 4/0/0/4"), 10_000);
    expect(await probed("batch")).toEqual({ freeCores: 0, minutes: [10, 10] });
    await noOther();
    // Of a node that is one user's, the rest is for nobody else.
    await addPartition("personal", "personal");
    expect(await probed("personal")).toEqual({ freeCores: 4, minutes: [0, 0] });
    await other(1, 30, "personal");
    await vi.waitFor(async () => expect(await onHead("sinfo --noheader --partition=personal --format='%t %C'")).toBe("mix 1/3/0/4"), 10_000);
    expect(await probed("personal")).toEqual({ freeCores: 0, minutes: [30, 30] });
    await noOther();
  });

  it("takes back a task that waits in Slurm, which has nothing of it afterwards", async () => {
    await other(4, 20);
    const taskId = await start("alice", "batch", "echo ran >> ~/taken");
    const slurms = () => onHead("squeue --noheader --user=alice --format=%T");
    await vi.waitFor(async () => expect(await slurms()).toBe("PENDING"), 10_000);
    const waiting = await waitFor(taskId, (t) => t.slurmReason === "Resources" && t.slurmStartsAt !== null);
    expect(waiting).toMatchObject({ state: "running", waitsInSlurm: true });
    expect(Math.abs(waiting.slurmStartsAt - Date.now() - 20 * 60_000)).toBeLessThan(120_000);
    // What Slurm said last counts for two seconds here, which a busy computer may need for the next answer.
    await vi.waitFor(() => expect(slaim.store.dequeue({ machine: "batch", waitingInSlurm: true })).toMatchObject([{ tasks: 1 }]), 10_000);
    await vi.waitFor(async () => expect(await slurms()).toBe(""), { timeout: 20_000, interval: 200 });
    await noOther();
    await vi.waitFor(() => expect(slaim.store.pendingKills("batch")).toEqual([]), 10_000);
    expect((await api("alice", "GET", `/api/tasks/${taskId}`)).body).toMatchObject({ state: "queued", attempt: 1 });
    expect(await onHead("ls /home/alice/taken 2>&1 || true")).toContain("No such file");
  });

  it("finds a task in a hidden partition, whatever the account has Slurm's commands show, and runs it once", async () => {
    await onHead("echo 'export SQUEUE_PARTITION=batch SQUEUE_ACCOUNT=other SCANCEL_PARTITION=batch SCANCEL_STATE=PENDING SINFO_ALL=1 SBATCH_ARRAY_INX=1-2' >> /home/alice/.profile");
    expect(await addPartition("hidden", "hidden", ". ~/.profile")).toMatchObject({ status: "ready" });
    const taskId = await start("alice", "hidden", "echo ran >> ~/hidden; sleep 323");
    await waitFor(taskId, runs);
    // For longer than it takes to give up a job that Slurm does not have.
    await new Promise((resolve) => setTimeout(resolve, 6000));
    const { jobId, ...task } = (await api("alice", "GET", `/api/tasks/${taskId}`)).body;
    expect(task).toMatchObject({ state: "running", waitsInSlurm: false, attempt: 0, node: "head" });
    expect(await onHead("cat /home/alice/hidden; squeue --all --noheader --format='%u %P %T'")).toBe("ran\nalice hidden RUNNING");
    await api("alice", "POST", `/api/jobs/${jobId}/cancel`);
    await vi.waitFor(async () => expect(await onHead("squeue --all --noheader; pgrep -f 'sleep 32[3]' || true")).toBe(""), { timeout: 20_000, interval: 500 });
  });

  it("asks for no more time than a task may need, which Slurm lets it have", async () => {
    const tasks = [await start("alice", "batch", "sleep 324"), await start("alice", "batch", "sleep 324", { estimateMinutes: 70 })];
    for (const id of tasks) await waitFor(id, (t) => runs(t) && t.node !== null);
    expect(await onHead("squeue --noheader --format=%l --sort=i")).toBe("1-00:00:00\n3:30:00");
    const [handedOver, started] = (await api("alice", "GET", `/api/tasks/${tasks[1]}/history`)).body.slice(-2);
    expect(handedOver).toMatchObject({ reason: "handed_to_slurm", askedMinutes: 210, node: null });
    expect(started).toMatchObject({ reason: "started", askedMinutes: 210, node: "head", waitedMs: started.at - handedOver.at });
    expect(started.waitedMs).toBeLessThan(30_000);
    for (const id of tasks) await api("alice", "POST", `/api/jobs/${(await api("alice", "GET", `/api/tasks/${id}`)).body.jobId}/cancel`);
    await vi.waitFor(async () => expect(await onHead("squeue --noheader")).toBe(""), { timeout: 20_000, interval: 500 });
  });

  it("sends a task back that Slurm ended at a limit, and says which", async () => {
    // This Slurm cannot measure memory, so its `squeue` is made to say that every job used too much.
    await onHead("mkdir /opt/memory && printf '%s\\n' '#!/bin/sh' '/usr/bin/squeue \"$@\" | sed \"s/|COMPLETED|/|OUT_OF_MEMORY|/\"' > /opt/memory/squeue && chmod +x /opt/memory/squeue");
    expect(await addPartition("memory", "batch", "PATH=/opt/memory:$PATH")).toMatchObject({ status: "ready" });
    const [slow, large] = [await start("alice", "batch", "sleep 300"), await start("bob", "memory", "sleep 1; exit 137")];
    await waitFor(slow, runs);
    // Slurm looks at the time every half a minute, and at its shortest gives a minute.
    await onHead(`scontrol update JobName=slaim/${runDirOf(slow)} EndTime=now+1`);
    await waitFor(large, sentBack);
    expect(await lastReason(large)).toBe("memory_limit");
    await waitFor(slow, sentBack);
    expect(await lastReason(slow)).toBe("time_limit");
    expect(await access("alice")).toMatchObject({ works: true, error: null });
  });

  it("does not run a task again whose cluster could not be reached for a while", async () => {
    const taskId = await start("alice", "batch", "echo ran >> ~/runs; sleep 5; echo done");
    await waitFor(taskId, runs);
    await onHead("pkill '^sshd'");
    const status = async () => (await api("alice", "GET", "/api/machines")).body.find((m: any) => m.name === "batch").status;
    await vi.waitFor(async () => expect(await status()).toBe("unreachable"), { timeout: 30_000, interval: 200 });
    await vi.waitFor(async () => expect(await onHead("squeue --noheader")).toBe(""), { timeout: 30_000, interval: 500 });
    expect((await api("alice", "GET", `/api/tasks/${taskId}`)).body).toMatchObject({ state: "running", attempt: 0 });

    await onHead("/usr/sbin/sshd");
    expect(await waitFor(taskId, finished)).toMatchObject({ state: "succeeded", attempt: 0 });
    await vi.waitFor(async () => expect(await status()).toBe("ready"), 10_000);
    expect(await onHead("cat /home/alice/runs")).toBe("ran");
  });

  it("runs a task once if the connection breaks when Slurm has just taken it", async () => {
    // Which happens to the first task here. slaim checks an account with `sbatch` as well.
    const breaks = 'sbatch() { command sbatch "$@" || return; case "$*" in *--test-only*) ;; *) [ -e ~/broke ] || { touch ~/broke; pkill -9 -u alice sshd; } ;; esac; }';
    expect(await addPartition("shaky", "batch", breaks)).toMatchObject({ status: "ready" });
    const taskId = await start("alice", "shaky", "echo ran >> ~/once; sleep 3");
    expect(await waitFor(taskId, finished)).toMatchObject({ state: "succeeded", attempt: 0, machine: "shaky", node: "head" });
    expect(await onHead("ls /home/alice/broke; cat /home/alice/once")).toBe("/home/alice/broke\nran");
    expect(await access("alice", "shaky")).toMatchObject({ works: true, error: null });
  });

  it("tells the user if the compute nodes do not see the work directory", async () => {
    expect(await addPartition("elsewhere", "elsewhere")).toMatchObject({ status: "ready", slurm: { size: { maxMinutes: null } } });
    const taskId = await start("alice", "elsewhere", "true");
    await waitFor(taskId, sentBack);
    expect(await lastReason(taskId)).toBe("start_failed");
    expect(await access("alice", "elsewhere")).toMatchObject({ works: false, error: expect.stringContaining("the compute nodes do not see the work directory") });
    expect(await access("alice")).toMatchObject({ works: true, error: null });
  });

  it("runs nothing that a compute node has in the place of the work directory, made by somebody else", async () => {
    // As if each node had a disk of its own there.
    const own = { name: "own-disk", ...place(address), capCores: 4, workDir: "/tmp/{user}/slaim", slurm: { partition: "elsewhere" } };
    expect((await api("admin", "POST", "/api/admin/machines", own)).body).toMatchObject({ status: "ready" });
    const { body: job } = await api("alice", "POST", "/api/jobs", { hold: true, resources: { cores: 1, memoryMb: 100 }, tasks: [{ command: "true" }] });
    const taskId = slaim.store.listTasks({ jobId: job.id, limit: 1 })[0]!.id;
    // In bob's directory, a link to one of alice's that he may write in. Nobody can know its name before, but here it is given.
    vi.spyOn(slaim.store, "newRunTag").mockReturnValueOnce("3f9a2c1b5d7e8064");
    const dir = `/tmp/alice/slaim/users/alice/jobs/${job.id}`;
    await onApart(`install -d -m 777 -o alice /tmp/open && su bob -c "umask 0; mkdir -p ${dir} /tmp/open/.slaim && ln -s /tmp/open ${dir}/${taskId}-0-3f9a2c1b5d7e8064 && echo 'id -un > /tmp/taken' > /tmp/open/.slaim/wrapper.sh"`);
    await api("alice", "POST", `/api/jobs/${job.id}/start`);
    enqueue(job.id, "own-disk");
    await waitFor(taskId, sentBack);
    expect(await lastReason(taskId)).toBe("start_failed");
    expect(await access("alice", "own-disk")).toMatchObject({ works: false, error: expect.stringContaining("the compute nodes do not see the work directory, /tmp/{user}/slaim") });
    expect(await onApart("ls /tmp/taken 2>&1 || true; ls /tmp/open/.slaim")).toMatch(/No such file or directory\nwrapper\.sh$/);
  });

  it("reaches a login node through a jump host, where the head logs in, and the user only behind it", async () => {
    await addPartition("behind", "batch", undefined, "head:22", `gate@${gate}`);
    // alice's key opens the account on the jump host, and is not offered there.
    const { publicKey } = (await api("alice", "GET", "/api/slurm")).body;
    const authorize = (key: string) => onApart(`install -d -m 700 -o gate -g gate /home/gate/.ssh && echo '${key}' > /home/gate/.ssh/authorized_keys && chown gate: /home/gate/.ssh/authorized_keys`);
    await authorize(publicKey);
    await connect("alice", "alice", "head:22");
    expect(await access("alice", "behind")).toMatchObject({
      works: false, error: expect.stringMatching(/^the head does not get through the jump host 127\.0\.0\.1 to head, .* gate@127\.0\.0\.1: Permission denied \(/),
    });

    await authorize(ensureHeadKey(dataDir).publicKey);
    await api("alice", "POST", "/api/slurm/head:22/check");
    expect(await access("alice", "behind")).toMatchObject({ works: true, error: null });
    // The head's key opens this account too, and is not offered there either.
    await connect("bob", "alice", "head:22");
    expect(await access("bob", "behind")).toMatchObject({ works: false, error: expect.stringMatching(/^command on head failed .* alice@head: Permission denied \(/) });

    const taskId = await start("alice", "behind", 'echo "$(whoami) at $(hostname)"');
    expect(await waitFor(taskId, finished)).toMatchObject({ state: "succeeded", machine: "behind" });
    expect(await stdout(taskId)).toBe("alice at head\n");
  });

  it("runs on a named cluster and returns a staged file through its second SSH address", async () => {
    // The two addresses lead through the jump host to the same filesystem.
    const cluster = { name: "shared", host: "head", jumpHost: `gate@${gate}`, transfer: { host: "transfer" }, transferLimit: 1 };
    expect((await api("admin", "POST", "/api/admin/clusters", cluster)).status).toBe(201);
    const machine = { name: "shared-batch", capCores: 4, slurm: { cluster: "shared", partition: "batch" } };
    expect((await api("admin", "POST", "/api/admin/machines", machine)).status).toBe(201);
    await connect("alice", "alice", "shared");
    expect(await access("alice", machine.name)).toMatchObject({ works: true, error: null });
    const { body: job } = await api("alice", "POST", "/api/jobs", {
      hold: true, resources: { cores: 1, memoryMb: 100 }, tasks: [{ command: "cat in > out", inputs: { in: "content" } }],
    });
    expect((await api("alice", "PUT", `/api/jobs/${job.id}/inputs/content`, "shared storage")).status).toBe(201);
    await api("alice", "POST", `/api/jobs/${job.id}/start`);
    const id = enqueue(job.id, machine.name);
    expect(await waitFor(id, finished)).toMatchObject({ state: "succeeded", machine: machine.name });
    expect(await api("alice", "GET", `/api/tasks/${id}/files/out`)).toMatchObject({ status: 200, body: "shared storage" });
  });
});
