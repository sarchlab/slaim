import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as scripts from "./scripts.ts";
import * as slurm from "./slurm.ts";
import { SshFailed, addressKey, type CachedFile, type Executor, type OutputFile, type PollResult, type ProbeResult, type Target, type TaskSpec } from "./types.ts";

export interface SshOptions {
  /** Private key of the head. */
  keyPath: string;
  /** Holds the host keys of machines that joined with the join command, one file per address; made when needed. */
  hostKeysDir: string;
  /** Extra arguments for every ssh invocation; asked each time, so a change applies to the next command. */
  extraArgs?: () => string[];
  /** Kills a command that takes longer, and the transfer of an input file that moves nothing for as long. */
  timeoutMs?: number;
  /** How long a job of Slurm may be over before it is given up for having left no exit code, which shared storage may show late. */
  slurmGraceSeconds?: number;
}

/**
 * Sessions per host. sshd accepts 10 per connection by default (MaxSessions);
 * stay below. File transfers, either way, can last long, so they have a limit of
 * their own and can never hold up the short control commands (poll, probe, start).
 */
const MAX_SESSIONS = { control: 4, stream: 3 };
type SessionKind = keyof typeof MAX_SESSIONS;

/** `newHostKey`: a file with the only host key to accept on a connection made for this command alone. */
type Connection = Target & { newHostKey?: string };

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
   */
  private socket(target: Connection, known: Buffer | undefined): string | null {
    if (target.newHostKey) return "none";
    const keys = [...(known ? [known] : []), ...(target.keyPath ? [readFileSync(target.keyPath)] : [])];
    if (keys.length === 0) return null;
    const hash = createHash("sha256");
    for (const key of keys) hash.update(key);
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
    return ["-F", "/dev/null", "-i", target.keyPath, "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "PreferredAuthentications=publickey"];
  }

  /**
   * The command line that runs `command` on the target, by default a POSIX
   * shell that reads its script from stdin. sshd gives it to the account's
   * login shell.
   */
  protected argv(target: Connection, sshArgs: string[] = [], command = "sh"): string[] {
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
      command,
    ];
  }

  private get timeoutMs(): number {
    return this.options.timeoutMs ?? 60_000;
  }

  /** Waits for a free session of this kind on the host; the result gives it back. */
  private async acquire(target: Connection, kind: SessionKind): Promise<() => void> {
    const key = `${kind} ${target.user}@${target.host}:${target.port} ${target.keyPath}`;
    let s = this.sessions.get(key);
    if (!s) this.sessions.set(key, (s = { active: 0, waiting: [] }));
    const slot = s;
    if (slot.active >= MAX_SESSIONS[kind]) await new Promise<void>((resolve) => slot.waiting.push(resolve));
    else slot.active++;
    return () => {
      const next = slot.waiting.shift();
      if (next) next();
      else slot.active--;
    };
  }

  private spawnCommand(target: Connection, remoteCommand?: string, signal?: AbortSignal): ChildProcess {
    const [command, ...args] = this.argv(target, [], remoteCommand);
    if (!target.newHostKey) { // else nothing is left open
      const close = this.argv(target, ["-O", "exit"]);
      this.closing.set(close.join(" "), close);
    }
    const child = spawn(command!, args, { stdio: ["pipe", "pipe", "pipe"], signal });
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
      return await new Promise((resolve, reject) => {
        const child = this.spawnShell(target, script);
        let stdout = "";
        let stderr = "";
        child.stdout!.on("data", (d) => (stdout += d));
        child.stderr!.on("data", (d) => (stderr += d));
        const timer = setTimeout(() => child.kill("SIGKILL"), this.timeoutMs);
        child.on("error", reject);
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === null) reject(new Error(`ssh to ${target.host} timed out`));
          else resolve({ code, stdout, stderr });
        });
      });
    } finally {
      release();
    }
  }

  private ok(target: Target, r: ScriptResult): string {
    // 255: that of ssh itself.
    if (r.code !== 0) throw new (r.code === 255 ? SshFailed : Error)(`command on ${target.host} failed (exit ${r.code}): ${r.stderr.trim()}`);
    return r.stdout;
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
    const release = await this.acquire(target, "stream");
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
    child.on("error", (e) => out.destroy(e));
    // `close` comes after the exit and after stdout has been read to its end.
    child.on("close", (code) => {
      release();
      if (code === 0) out.end();
      else out.destroy(new Error(`stream from ${target.host} broke off (exit ${code}): ${stderr.trim()}`));
    });
    out.on("close", () => child.kill()); // the reader went away
    return out;
  }

  /** Whether the task directory, or a file in it, exists. */
  private async exists(target: Target, runDir: string, path?: string): Promise<boolean> {
    const r = await this.run(target, scripts.existsScript(target.workDir, runDir, path));
    if (r.code !== 0 && r.code !== scripts.NOT_FOUND) throw new Error(`reading from ${target.host} failed: ${r.stderr.trim()}`);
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

  async startTask(target: Target, spec: TaskSpec, stillWanted = () => true): Promise<boolean> {
    const script = target.slurm ? slurm.startScript(target.workDir, target.slurm, spec) : scripts.startScript(target.workDir, spec);
    const r = await this.run(target, script, stillWanted);
    if (r === null) return false;
    this.ok(target, r);
    return true;
  }

  async missingInputs(target: Target, files: CachedFile[], signal: AbortSignal): Promise<string[]> {
    const r = await this.run(target, scripts.missingInputsScript(target.workDir, files), () => !signal.aborted);
    if (r === null) throw signal.reason;
    return this.ok(target, r).split("\n").filter(Boolean);
  }

  async putInput(target: Target, file: CachedFile, content: Readable, signal: AbortSignal): Promise<void> {
    const release = await this.acquire(target, "stream");
    let watch: NodeJS.Timeout | undefined;
    try {
      signal.throwIfAborted();
      const child = this.spawnCommand(target, `sh -c ${scripts.sq(scripts.putInputScript(target.workDir, file))}`, signal);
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
    if (target.slurm) return slurm.parsePoll(await this.runOk(target, slurm.pollScript(target.workDir, target.slurm, watch, kill)), this.options.slurmGraceSeconds ?? 120);
    return scripts.parsePoll(await this.runOk(target, scripts.pollScript(target.workDir, watch, kill)));
  }

  async listFiles(target: Target, runDir: string): Promise<OutputFile[] | null> {
    const r = await this.run(target, scripts.listScript(target.workDir, runDir));
    if (r.code === scripts.NOT_FOUND) return null;
    if (r.code !== 0) throw new Error(`listing files on ${target.host} failed: ${r.stderr.trim()}`);
    return scripts.parseList(r.stdout);
  }

  async readFile(target: Target, runDir: string, path: string): Promise<Readable | null> {
    if (!(await this.exists(target, runDir, path))) return null;
    return this.stream(target, scripts.catScript(target.workDir, runDir, path));
  }

  async archive(target: Target, runDir: string): Promise<Readable | null> {
    if (!(await this.exists(target, runDir))) return null;
    return this.stream(target, scripts.archiveScript(target.workDir, runDir));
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
