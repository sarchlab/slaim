import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readBatch, type ResultFile, type ResultRequest } from "./results.ts";
import * as scripts from "./scripts.ts";
import { transferCheck } from "./transfers.ts";
import * as slurm from "./slurm.ts";
import { LoginUnavailable, addressKey, isRefused, transferTarget, type CachedFile, type Executor, type Login, type OutputFile, type PollResult, type ProbeResult, type Target, type TaskSpec } from "./types.ts";

export interface SshOptions {
  /** Private key of the head. */
  keyPath: string;
  /** Holds the host keys of machines that joined with the join command, one file per address; made when needed. */
  hostKeysDir: string;
  /** Extra arguments for every ssh invocation; asked each time, so a change applies to the next command. */
  extraArgs?: () => string[];
  /** Deadline for commands and maximum idle time for uploads and shared-cluster downloads. */
  timeoutMs?: number;
  /** How long a job of Slurm may be over before it is given up for having left no exit code, which shared storage may show late. */
  slurmGraceSeconds?: number;
}

/**
 * Sessions per host. sshd accepts 10 per connection by default (MaxSessions);
 * stay below. Streams use separate sessions from short commands. On clusters,
 * only long-lived streams count towards the shared transfer limit.
 */
const MAX_SESSIONS = { control: 4, stream: 3 };
type SessionKind = keyof typeof MAX_SESSIONS;

/** One live budget per cluster registration. Resizing never cancels a stream
 * that already owns a slot. Removing a registration rejects its waiters. */
class StreamBudget {
  readonly registration?: string;
  private limit: number | null;
  private running = 0;
  private waiting: (() => void)[] = [];

  constructor(limit: number, registration?: string) {
    this.limit = limit;
    this.registration = registration;
  }

  resize(limit: number | null): void {
    this.limit = limit;
    while (this.waiting.length && (limit === null || this.running < limit)) {
      if (limit !== null) this.running++;
      this.waiting.shift()!();
    }
  }

  async acquire(): Promise<() => void> {
    if (this.limit === null) throw new Error("Slurm cluster removed");
    if (this.running >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.running++;
    if (this.limit === null) throw new Error("Slurm cluster removed");
    return () => {
      this.running--;
      this.resize(this.limit);
    };
  }
}

/** `newHostKey`: a file with the only host key to accept on a connection made for this command alone. */
type Connection = Login & Pick<Target, "keyPath" | "jumpHost"> & { newHostKey?: string };

/** ssh failed, not what it was to run: that may have been done all the same, or be done yet. */
class NoAnswer extends Error {}

/** A script about the cache of input files, which on a Slurm cluster is among what others are to be kept from. */
const inCache = ({ slurm: partition, workDir }: Target, script: string) => (partition ? `${slurm.ownDirectories(workDir, partition)} || exit 1; ${script}` : script);
/** A script that reads what a task has left. */
const reading = ({ slurm: partition, workDir }: Target, script: string) => (partition ? slurm.beforeReading(workDir, partition) : "") + script;

interface ScriptResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs sh scripts on workers through the system `ssh` binary, so the head's
 * ~/.ssh/config and Tailscale host names work. Connections are multiplexed
 * with ControlMaster: after the first command, a command costs one channel
 * rather than one handshake.
 */
export class SshExecutor implements Executor {
  /** ControlMaster sockets. Socket paths are limited to about 100 characters, so the directory is short and fixed. */
  private controlDir = `/tmp/slaim-ssh-${userInfo().uid}`;
  /** The commands that close the connections which may be open, each once, by its text. */
  private closing = new Map<string, string[]>();
  private transfers = new Map<string, StreamBudget>();
  private sessions = new Map<string, { active: number; waiting: (() => void)[] }>();

  private options: SshOptions;

  constructor(options: SshOptions) {
    this.options = options;
    mkdirSync(this.controlDir, { recursive: true, mode: 0o700 });
  }

  private hostKeyFile = (address: Pick<Target, "host" | "port">): string => join(this.options.hostKeysDir, addressKey(address));

  /** Writes a host key to a file that is not in use for any address yet. */
  private newHostKeyFile(hostKey: string): string {
    mkdirSync(this.options.hostKeysDir, { recursive: true, mode: 0o700 });
    const file = join(this.options.hostKeysDir, `new-${randomUUID()}`);
    // For any host name: a file is used for one address only, which ~/.ssh/config may give another name.
    writeFileSync(file, `* ${hostKey}\n`);
    return file;
  }

  readResults(target: Target, files: ResultRequest[], signal: AbortSignal): Promise<ResultFile[]> {
    return readBatch(target.workDir, files, signal, (script) => this.stream(target, reading(target, script)));
  }

  trustHostKey(address: Pick<Target, "host" | "port">, hostKey: string): void {
    renameSync(this.newHostKeyFile(hostKey), this.hostKeyFile(address));
  }

  /**
   * For a target with a host key on record: that key, and the options with
   * which ssh accepts it alone. Null for a target without one.
   */
  private pin(target: Connection): { checks: string[]; known: Buffer } | null {
    const file = target.newHostKey ?? this.hostKeyFile(target);
    let known;
    try {
      known = readFileSync(file);
    } catch (e) {
      // Any other failure is one of the command: a key that cannot be read must not count as none.
      if (target.newHostKey || (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return null;
    }
    return {
      checks: [
        "-o", "StrictHostKeyChecking=yes",
        "-o", "HostKeyAlgorithms=ssh-ed25519",
        "-o", `UserKnownHostsFile="${file.replaceAll("%", "%%")}"`,
        "-o", "GlobalKnownHostsFile=/dev/null",
        "-o", "UpdateHostKeys=no", // else ssh before 8.5 may write further keys into the file
        "-o", "VerifyHostKeyDNS=no",
        // Not KnownHostsCommand: ssh before 8.5 does not know it, and refuses to run.
      ],
      known,
    };
  }

  /**
   * The socket of the connection to share, if it is not the usual one, whose
   * name tells the host, the port and the account (`%C`). An open connection
   * was not checked against another host key, and not opened with another key:
   * only commands with the same ones may share it. Else a user who names
   * somebody else's account would get in without their own key ever being tried.
   * And from another jump host the same address may lead to another machine.
   */
  private socket(target: Connection, known: Buffer | undefined): string | null {
    if (target.newHostKey) return "none";
    const keys = [...(known ? [known] : []), ...(target.keyPath ? [readFileSync(target.keyPath)] : [])];
    if (keys.length === 0) return null;
    const hash = createHash("sha256");
    for (const key of keys) hash.update(key);
    if (target.jumpHost) hash.update(`${target.jumpHost.user}@${addressKey(target.jumpHost)}`);
    return `${this.controlDir}/%C-${hash.digest("hex").slice(0, 12)}`;
  }

  /**
   * The options with which ssh logs in. Into a user's own account it may offer
   * nothing but their key: that the key opens the account is what tells that it
   * is theirs. The head account's ~/.ssh/config and the admins' extra arguments
   * may name other keys, so neither is used then.
   */
  private identity(target: Connection): string[] {
    if (target.keyPath === undefined) return ["-i", this.options.keyPath, ...(this.options.extraArgs?.() ?? [])];
    return [
      "-F", "/dev/null", "-i", target.keyPath, "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "PreferredAuthentications=publickey",
      ...(target.jumpHost ? ["-o", `ProxyCommand=${this.through(target.jumpHost)}`] : []),
    ];
  }

  /**
   * The command with which ssh gets through a jump host: another ssh, which
   * logs in there as on any machine that the head reaches with its own key, and
   * passes on what the first one says to the machine behind. So neither of the
   * two hosts is offered the key that is for the other. ssh's own `-J` would log
   * in to the jump host without the head's key, and without looking at the host key on record.
   */
  private through(jumpHost: Login): string {
    // A shell reads it, after ssh has put in the address for %h and %p, and one % for two.
    const [ssh, ...args] = this.argv(jumpHost, [], null).map((arg) => scripts.sq(arg).replaceAll("%", "%%"));
    return [ssh, "-W", "'[%h]:%p'", ...args].join(" ");
  }

  /**
   * The command line that runs `command` on the target, by default a POSIX
   * shell that reads its script from stdin; null for none. sshd gives it to the
   * account's login shell.
   */
  protected argv(target: Connection, sshArgs: string[] = [], command: string | null = "sh"): string[] {
    const pin = this.pin(target);
    const socket = this.socket(target, pin?.known);
    return [
      "ssh",
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=10",
      // A connection that died silently is given up after 15 s (three
      // unanswered messages by default), long before a slow command is.
      "-o", "ServerAliveInterval=5",
      "-o", "ControlMaster=auto",
      "-o", `ControlPath=${this.controlDir}/%C`,
      "-o", "ControlPersist=120",
      ...(pin?.checks ?? ["-o", "StrictHostKeyChecking=accept-new"]),
      ...(target.port ? ["-p", String(target.port)] : []),
      ...this.identity(target),
      // Of an option given with -o the first counts, so the checks stand before the admins' arguments. Of -S the last does.
      ...(socket ? ["-S", socket] : []),
      ...sshArgs,
      "-l", target.user,
      target.host,
      ...(command === null ? [] : [command]),
    ];
  }

  private get timeoutMs(): number {
    return this.options.timeoutMs ?? 60_000;
  }

  /** Waits for a free session of this kind on the host; the result gives it back. */
  private async acquire(target: Connection, kind: SessionKind): Promise<() => void> {
    const key = `${kind} ${target.user}@${target.host}:${target.port} ${target.keyPath}`;
    return this.slot(key, MAX_SESSIONS[kind]);
  }

  private async slot(key: string, limit: number): Promise<() => void> {
    let s = this.sessions.get(key);
    if (!s) this.sessions.set(key, (s = { active: 0, waiting: [] }));
    const slot = s;
    if (slot.active >= limit) await new Promise<void>((resolve) => slot.waiting.push(resolve));
    else slot.active++;
    return () => {
      const next = slot.waiting.shift();
      if (next) next();
      else if (--slot.active === 0) this.sessions.delete(key);
    };
  }

  setTransferLimit(cluster: string, limit: number | null, registration?: string): void {
    const budget = this.transfers.get(cluster);
    if (limit === null) {
      if (budget && budget.registration === registration) {
        budget.resize(null);
        this.transfers.delete(cluster);
      }
    } else if (budget && budget.registration === registration) {
      budget.resize(limit);
    } else {
      budget?.resize(null);
      this.transfers.set(cluster, new StreamBudget(limit, registration));
    }
  }

  private budget(t: NonNullable<Target["transfer"]>): StreamBudget {
    // The head registers its persisted clusters explicitly. An executor used
    // on its own can initialize an unnamed registration from the first target.
    if (!t.registration && !this.transfers.has(t.cluster)) this.setTransferLimit(t.cluster, t.limit);
    const budget = this.transfers.get(t.cluster);
    if (!budget || budget.registration !== t.registration) throw new Error("Slurm cluster removed or replaced");
    return budget;
  }

  private async acquireStream(target: Target): Promise<() => void> {
    // A user already at their SSH limit must not reserve a cluster-wide slot.
    const releaseSession = await this.acquire(target, "stream");
    if (!target.transfer) return releaseSession;
    try {
      const releaseCluster = await this.budget(target.transfer).acquire();
      return () => {
        releaseCluster();
        releaseSession();
      };
    } catch (e) {
      releaseSession();
      throw e;
    }
  }

  private spawnCommand(target: Connection, remoteCommand?: string, signal?: AbortSignal): ChildProcess {
    const [command, ...args] = this.argv(target, [], remoteCommand);
    if (!target.newHostKey) { // else nothing is left open
      for (const opened of target.jumpHost ? [target, target.jumpHost] : [target]) {
        const close = this.argv(opened, ["-O", "exit"]);
        this.closing.set(close.join(" "), close);
      }
    }
    // ssh runs the command that goes through a jump host in this shell. That of the head's account may be one that lets nobody in.
    const env = target.jumpHost ? { ...process.env, SHELL: "/bin/sh" } : process.env;
    const child = spawn(command!, args, { stdio: ["pipe", "pipe", "pipe"], signal, env });
    child.stdin!.on("error", () => {}); // the exit status reports a dead connection
    return child;
  }

  private spawnShell(target: Connection, script: string): ChildProcess {
    const child = this.spawnCommand(target);
    child.stdin!.end(script + "\n");
    return child;
  }

  /**
   * Runs a script to completion; resolves with its exit status and output.
   * `stillWanted` is asked once a session is free: if it says no, nothing
   * runs and the result is null.
   */
  private async run(target: Connection, script: string): Promise<ScriptResult>;
  private async run(target: Connection, script: string, stillWanted: () => boolean): Promise<ScriptResult | null>;
  private async run(target: Connection, script: string, stillWanted = () => true): Promise<ScriptResult | null> {
    const release = await this.acquire(target, "control");
    try {
      if (!stillWanted()) return null;
      return await this.outcome(target, this.spawnShell(target, script));
    } finally {
      release();
    }
  }

  private async fileCommand(target: Target, script: string, signal?: AbortSignal): Promise<ScriptResult> {
    target = transferTarget(target);
    const release = await this.acquire(target, "control");
    try {
      if (target.transfer?.registration) this.budget(target.transfer);
      signal?.throwIfAborted();
      return await this.outcome(target, this.spawnShell(target, script));
    } finally {
      release();
    }
  }

  private outcome(target: Login, child: ChildProcess): Promise<ScriptResult> {
    return new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (d) => (stdout += d));
      child.stderr!.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => child.kill("SIGKILL"), this.timeoutMs);
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === null) reject(new NoAnswer(`ssh to ${target.host} timed out`));
        else resolve({ code, stdout, stderr });
      });
    });
  }

  private async ok(target: Connection, r: ScriptResult): Promise<string> {
    if (r.code === 0) return r.stdout;
    const said = `${r.code === slurm.SETUP_FAILED ? "the setup line failed; it must end with status 0\n" : ""}${r.stderr}`.trim();
    const answered = r.code !== slurm.NO_ANSWER || isRefused(target, said);
    if (!answered && target.jumpHost) await this.requireWay(target, target.jumpHost);
    throw new (answered ? Error : NoAnswer)(`command on ${target.host} failed (exit ${r.code}): ${said}`);
  }

  /**
   * Throws if there is no way through the jump host now, saying why: whoever
   * looks after the account behind it would search for the fault there. ssh
   * does not tell, as it drops what the command says that leads there. So this
   * goes to the machine's port once more, by the same way alone, and no further.
   */
  private async requireWay(target: Login, jumpHost: Login): Promise<void> {
    const [command, ...args] = this.argv(jumpHost, ["-W", `[${target.host}]:${target.port ?? 22}`], null);
    const { code, stderr } = await this.outcome(jumpHost, spawn(command!, args, { stdio: ["ignore", "pipe", "pipe"] }));
    if (code !== 0) throw new NoAnswer(`the head does not get through the jump host ${jumpHost.host} to ${target.host}, which is no fault of the account there: ${stderr.trim()}`);
  }

  private async runOk(target: Connection, script: string): Promise<string> {
    return this.ok(target, await this.run(target, script));
  }

  /**
   * Streams a script's stdout. The returned stream ends normally only when
   * the script has delivered all its output and exited with 0; a failing
   * script or a dropped connection makes it fail, so that a truncated file
   * cannot pass for a complete one.
   */
  protected async stream(target: Target, script: string): Promise<Readable> {
    target = transferTarget(target);
    const release = await this.acquireStream(target);
    let child: ChildProcess;
    try {
      child = this.spawnShell(target, script);
    } catch (e) {
      release(); // no process, so no `close` below
      throw e;
    }
    const out = new PassThrough();
    let stderr = "";
    child.stderr!.on("data", (d) => (stderr += d));
    child.stdout!.pipe(out, { end: false });
    // Watch the source of the pipe. A data listener on the returned stream
    // would put it into flowing mode and discard bytes before a reader arrives.
    let buffered = 0;
    const watch = target.transfer && setTimeout(() => {
      // A slow reader may still be draining the previous chunk while the
      // pipe is paused. Give it another interval as long as it made progress.
      if (out.readableLength < buffered) {
        buffered = out.readableLength;
        watch?.refresh();
        return;
      }
      out.destroy(new Error(`stream from ${target.host} failed: no progress for ${this.timeoutMs / 1000} s`));
      child.kill("SIGKILL");
      child.stderr!.destroy();
    }, this.timeoutMs);
    if (watch) child.stdout!.on("data", () => {
      buffered = out.readableLength;
      watch.refresh();
    });
    child.on("error", (e) => out.destroy(e));
    // `close` comes after the exit and after stdout has been read to its end.
    child.on("close", (code) => {
      clearTimeout(watch);
      release();
      if (code === 0) out.end();
      else out.destroy(new Error(`stream from ${target.host} broke off (exit ${code}): ${stderr.trim()}`));
    });
    out.on("close", () => {
      clearTimeout(watch);
      // Unread, back-pressured stdout can hold the child's close event (and
      // the shared cluster slot) even after ssh has been killed.
      child.stdout!.destroy();
      child.kill();
    });
    return out;
  }

  /** Whether the task directory, or a file in it, exists. */
  private async exists(target: Target, runDir: string, path?: string): Promise<boolean> {
    const r = await this.fileCommand(target, reading(target, scripts.existsScript(target.workDir, runDir, path)));
    if (r.code !== 0 && r.code !== scripts.NOT_FOUND) throw new Error(`reading from ${transferTarget(target).host} failed: ${r.stderr.trim()}`);
    return r.code === 0;
  }

  async probe(target: Target, hostKey?: string): Promise<ProbeResult> {
    const { workDir, slurm: partition } = target;
    if (partition) return slurm.parseProbe(await this.runOk(target, slurm.probeScript(workDir, partition)), partition.partition);
    const newHostKey = hostKey && this.newHostKeyFile(hostKey);
    try {
      return scripts.parseProbe(await this.runOk({ ...target, newHostKey }, scripts.probeScript(target.workDir)));
    } finally {
      if (newHostKey) rmSync(newHostKey);
    }
  }

  async checkAccess(target: Target): Promise<void> {
    await this.runOk(target, slurm.checkScript(target.workDir, target.slurm!));
  }

  async checkTransfer(target: Target): Promise<void> {
    const endpoint = transferTarget(target);
    const check = transferCheck(target);
    const onLogin = (cmd: string) => this.runOk(target, cmd).catch((e) => {
      if (e instanceof NoAnswer) throw new LoginUnavailable(e.message);
      throw e;
    });
    const onTransfer = async (cmd: string) => this.ok(endpoint, await this.fileCommand(target, cmd));
    try {
      await onLogin(check.write);
      try {
        await onTransfer(check.respond);
        // A failed upload cleans up within its own SSH session. Do not retry
        // a rejected key to remove a file that was never written.
        try {
          await onLogin(check.verify);
        } finally {
          await onTransfer(check.clearReply);
        }
      } finally {
        await onLogin(check.clearRequest).catch(() => {});
      }
    } catch (e) {
      if (e instanceof LoginUnavailable) throw e;
      throw new Error(`File transfer check failed at ${addressKey(endpoint)}. Check SSH access, tools and shared directory ${target.workDir} on both hosts. ${(e as Error).message}`);
    }
  }

  async startTask(target: Target, spec: TaskSpec, stillWanted = () => true): Promise<boolean> {
    const script = target.slurm ? slurm.startScript(target.workDir, target.slurm, spec, scripts.cacheScope(target)) : scripts.startScript(target.workDir, spec);
    try {
      const r = await this.run(target, script, stillWanted);
      if (r === null) return false;
      await this.ok(target, r);
    } catch (e) {
      if (!target.slurm || !(e instanceof NoAnswer)) throw e;
      console.error(`${target.host}: whether Slurm has ${spec.runDir} is for the polls to find out: ${e.message}`);
    }
    return true;
  }

  async missingInputs(target: Target, files: CachedFile[], signal: AbortSignal): Promise<string[]> {
    const r = await this.fileCommand(target, inCache(target, scripts.missingInputsScript(target.workDir, files, scripts.cacheScope(target))), signal);
    return (await this.ok(transferTarget(target), r)).split("\n").filter(Boolean);
  }

  async putInput(target: Target, file: CachedFile, content: Readable, signal: AbortSignal): Promise<void> {
    target = transferTarget(target);
    const release = await this.acquireStream(target);
    let watch: NodeJS.Timeout | undefined;
    try {
      signal.throwIfAborted();
      const child = this.spawnCommand(target, `sh -c ${scripts.sq(inCache(target, scripts.putInputScript(target.workDir, file, scripts.cacheScope(target))))}`, signal);
      let stderr = "";
      child.stdout!.resume();
      child.stderr!.on("data", (d) => (stderr += d));
      // However long it takes, a transfer goes on while it moves. But one that hangs while the connection lives, e.g.
      // as the machine's disk does, would never end, and every start that needs the file would wait with it. Seen from
      // here, what ssh has taken in has moved: that can be 2 MB more than has arrived, which then has this time to.
      let movedAt = performance.now();
      const noting = async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          yield chunk;
          movedAt = performance.now(); // the next is asked for once this one has left for ssh
        }
      };
      const stalled = new Promise<never>((_, reject) => {
        watch = setInterval(() => {
          if (performance.now() - movedAt < this.timeoutMs) return;
          // Without waiting for `close`: what hangs may hold the pipes for longer than ssh lives.
          reject(new Error(`sending an input file to ${target.host} failed: no progress for ${this.timeoutMs / 1000} s`));
          child.kill("SIGKILL");
          child.stdin!.destroy();
        }, this.timeoutMs / 10);
      });
      const ended = Promise.all([
        new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve)),
        // If the content cannot be read or sent to its end, the script finds it too short, or is gone.
        pipeline(content, noting, child.stdin!).catch(() => {}),
      ]);
      const [code] = await Promise.race([ended, stalled]);
      if (code !== 0) throw new Error(`sending an input file to ${target.host} failed (exit ${code}): ${stderr.trim()}`);
    } finally {
      clearInterval(watch);
      release();
    }
  }

  async poll(target: Target, watch: string[], kill: string[]): Promise<PollResult> {
    if (target.slurm) {
      // Half of the time that it has in all: the rest is for the login, the last look at some files, and the answer.
      const script = slurm.pollScript(target.workDir, target.slurm, watch, kill, this.options.slurmGraceSeconds ?? 120, Math.round(this.timeoutMs / 2000));
      return slurm.parsePoll(await this.runOk(target, script), watch, kill);
    }
    return scripts.parsePoll(await this.runOk(target, scripts.pollScript(target.workDir, watch, kill)));
  }

  async listFiles(target: Target, runDir: string): Promise<OutputFile[] | null> {
    const r = await this.fileCommand(target, reading(target, scripts.listScript(target.workDir, runDir)));
    if (r.code === scripts.NOT_FOUND) return null;
    if (r.code !== 0) throw new Error(`listing files on ${transferTarget(target).host} failed: ${r.stderr.trim()}`);
    return scripts.parseList(r.stdout);
  }

  async readFile(target: Target, runDir: string, path: string): Promise<Readable | null> {
    if (!(await this.exists(target, runDir, path))) return null;
    return this.stream(target, reading(target, scripts.catScript(target.workDir, runDir, path)));
  }

  async archive(target: Target, runDir: string): Promise<Readable | null> {
    if (!(await this.exists(target, runDir))) return null;
    return this.stream(target, reading(target, scripts.archiveScript(target.workDir, runDir)));
  }

  /** Closes the ControlMaster connections. */
  async close(): Promise<void> {
    await Promise.all(
      [...this.closing.values()].map(
        ([command, ...args]) =>
          new Promise<void>((resolve) => {
            spawn(command!, args, { stdio: "ignore" }).on("close", () => resolve()).on("error", () => resolve());
          }),
      ),
    );
  }
}
