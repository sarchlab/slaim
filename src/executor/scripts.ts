import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import { NOTHING_KEPT, transferScope, type Target, type CachedFile, type KeptOutput, type OutputFile, type PollResult, type ProbeResult, type TaskSpec, type TaskStatus } from "./types.ts";

/**
 * The POSIX sh scripts that slaim runs on workers, and parsers for their
 * output. Workers have nothing installed, so everything here must work with
 * the tools of a stock Linux or macOS.
 *
 * Layout on a worker: a task attempt has the directory
 * `$HOME/<workDir>/users/<user>/jobs/<jobId>/<taskId>-<attempt>-<runTag>/` (the
 * part after the work directory is the attempt's `runDir`). In it:
 *   stdout, stderr    the task's output; the task's working directory is here
 *   .slaim/pid        the wrapper's pid
 *   .slaim/pgid       the process group of the wrapper and the task
 *   .slaim/ident      the wrapper's start time, to tell it from a later process with its pid
 *   .slaim/exit_code  written when the task ends
 *   .slaim/peak_kb    peak memory of the process group, sampled by the wrapper
 *
 * `$HOME/<workDir>/cache/` holds the input files that the head has sent, each
 * under the SHA-256 of its content. Tasks get copies.
 *
 * On a partition of a Slurm cluster the work directory may be an absolute path:
 * then all this is there, and not in the home.
 */

export const sq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export const taskRoot = (workDir: string) => (posix.isAbsolute(workDir) ? sq(workDir) : `"$HOME"/${sq(workDir)}`);
/** Partitions of a cluster share only within the same authorized storage context, even if two users connect as the same SSH account. */
export const cacheScope = (target: Target): string | undefined =>
  target.transfer ? createHash("sha256").update(transferScope(target)).digest("hex") : undefined;

const cacheDir = (workDir: string, scope?: string) => `${taskRoot(workDir)}/cache${scope ? `/${scope}` : ""}`;

/** One line so this also works in the script whose stdin is the uploaded file. */
const verify = 'verify() { if command -v sha256sum >/dev/null; then digest=$(sha256sum < "$1") || return 1; else digest=$(shasum -a 256 < "$1") || return 1; fi; [ "${digest%% *}" = "$2" ]; }';

/**
 * The verified file keeps its size, inode and modification time across the
 * rename. GNU stat and macOS stat both include fractions of a second here.
 */
const stamp = 'stamp() { TZ=UTC0 stat -c "%s %i %y" "$1" 2>/dev/null || stat -f "%z %i %.9Fm" "$1"; }';

export function heredoc(path: string, content: string): string {
  const delimiter = `SLAIM_${randomBytes(8).toString("hex")}`;
  return `cat > ${path} <<'${delimiter}'\n${content}\n${delimiter}\n`;
}

/**
 * Shell functions shared by the scripts.
 *
 * `ident PID` prints something that identifies a process beyond its pid, so
 * that a recycled pid is not mistaken for it: its start time (in clock ticks
 * since boot from /proc on Linux, as a date from ps elsewhere). It prints
 * nothing if there is no such process.
 *
 * `owns DIR` is true while the wrapper that was started for the task attempt
 * in DIR is alive, is the same process as at launch and still leads the
 * recorded process group. It sets `g` to that group.
 */
const FUNCTIONS = `
ident() {
  if [ -r "/proc/$1/stat" ]; then
    awk '{ print $22 }' "/proc/$1/stat" 2>/dev/null
  else
    ps -o lstart= -p "$1" 2>/dev/null
  fi
}
owns() {
  pid=$(cat "$1/.slaim/pid" 2>/dev/null)
  id=$(cat "$1/.slaim/ident" 2>/dev/null)
  g=$(cat "$1/.slaim/pgid" 2>/dev/null)
  [ -n "$pid" ] && [ -n "$id" ] && [ -n "$g" ] &&
    [ "$(ident "$pid")" = "$id" ] &&
    [ "$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')" = "$g" ]
}
`.trim();

/**
 * Runs the task, samples the memory of its process group and records the
 * exit code. Memory is the sum over the group's processes of VmHWM where
 * /proc has it (Linux) and of RSS from ps elsewhere (macOS); the peak over
 * all samples is kept. Sampling starts every second and backs off to five.
 *
 * The task's environment is applied only to the task: the wrapper keeps the
 * worker's own, so that a task with, say, a restricted PATH cannot break the
 * bookkeeping.
 *
 * On SIGTERM (a kill by slaim, or a shutdown) the wrapper records no exit
 * code, since the task did not end by itself, and stays until nothing else
 * is left in its process group. A later SIGKILL finds the group through the
 * wrapper, so staying is what gets a descendant that ignores SIGTERM killed
 * even when the command's own shell is already gone.
 */
const WRAPPER = `
terminated=
trap 'terminated=1' TERM
(
  . ./.slaim/env.sh
  exec /bin/sh ./.slaim/command.sh
) > stdout 2> stderr &
child=$!
pgid=$(cat .slaim/pgid)
sample() {
  total=0
  for p in $(ps -A -o pgid=,pid= | awk -v g="$pgid" '$1 == g { print $2 }'); do
    kb=$(awk '/^VmHWM:/ { print $2 }' "/proc/$p/status" 2>/dev/null)
    [ -n "$kb" ] || kb=$(ps -o rss= -p "$p" 2>/dev/null | tr -d ' ')
    total=$((total + \${kb:-0}))
  done
  if [ "$total" -gt "$(cat .slaim/peak_kb 2>/dev/null || echo 0)" ]; then
    echo "$total" > .slaim/peak_kb.tmp && mv .slaim/peak_kb.tmp .slaim/peak_kb
  fi
}
(
  n=0
  while kill -0 "$child" 2>/dev/null; do
    sample
    n=$((n + 1))
    if [ "$n" -le 5 ]; then sleep 1; else sleep 5; fi
  done
) &
wait "$child"
code=$?
# A trapped signal interrupts wait; go on waiting until the task has ended.
while kill -0 "$child" 2>/dev/null; do
  wait "$child"
  code=$?
done
if [ -n "$terminated" ]; then
  # Is anything in the group besides this shell and its own helpers (the ps
  # and awk below, at most two levels down)?
  others() {
    ps -A -o pgid=,pid=,ppid= | awk -v g="$pgid" -v me="$$" '
      $1 == g { parent[$2] = $3 }
      END {
        for (p in parent) if (p != me && parent[p] != me && parent[parent[p]] != me) found = 1
        exit found ? 0 : 1
      }'
  }
  while others; do sleep 1; done
  exit 0
fi
echo "$code" > .slaim/exit_code.tmp && mv .slaim/exit_code.tmp .slaim/exit_code
`.trim();

/** Makes a task attempt's directory with all that the wrapper needs in it, and goes there. */
export function prepare(workDir: string, spec: TaskSpec, scope?: string): string {
  const env = Object.entries(spec.env)
    .map(([k, v]) => `export ${k}=${sq(v)}`)
    .join("\n");
  return [
    `d=${taskRoot(workDir)}/${sq(spec.runDir)}`,
    `mkdir -p "$d/.slaim"`,
    `cd "$d"`,
    // Before anything runs: if a copy fails, so does the start.
    ...(spec.inputs ?? []).flatMap(({ name, hash }) => [
      `mkdir -p ${sq(`./${posix.dirname(name)}`)}`,
      `cp ${cacheDir(workDir, scope)}/${hash} ${sq(`./${name}`)}`,
    ]),
    heredoc(".slaim/env.sh", env),
    heredoc(".slaim/command.sh", spec.command),
    heredoc(".slaim/wrapper.sh", WRAPPER),
  ].join("\n");
}

/**
 * Starts a task so that it outlives the SSH session. sshd gives every session
 * its own process group, which the task inherits; that group is what a kill
 * signals later. (There is no `setsid` command on macOS.)
 */
export function startScript(workDir: string, spec: TaskSpec): string {
  return [
    "set -eu",
    FUNCTIONS,
    prepare(workDir, spec),
    `ps -o pgid= -p $$ | tr -d ' ' > .slaim/pgid`,
    `nohup /bin/sh .slaim/wrapper.sh > /dev/null 2>&1 < /dev/null &`,
    `echo $! > .slaim/pid`,
    `ident $! > .slaim/ident || true`,
  ].join("\n");
}

/**
 * Prints the hashes of the files that are not in the cache, one per line, and
 * marks the others as used before confirming them. A shared cache uses
 * access time for expiry so we can compare modification time against the
 * verified upload without hashing large inputs on every task start.
 */
export const missingInputsScript = (workDir: string, files: CachedFile[], scope?: string) => `
mkdir -p ${cacheDir(workDir, scope)} && cd ${cacheDir(workDir, scope)} || exit 1
${scope ? stamp : ""}
has() {
  ${scope ? `[ -f "$1" ] && [ ! -L "$1" ] && [ -f "$1.verified" ] && [ ! -L "$1.verified" ] || return 1
  touch -ac "$1" "$1.verified" || return 1
  IFS= read -r saved < "$1.verified" || return 1
  current=$(stamp "$1") && [ "$current" = "$saved" ] && [ "\${current%% *}" = "$2" ]` :
  `touch -c "$1"
  [ -f "$1" ] && [ "$(wc -c < "$1" | tr -d ' ')" = "$2" ]`}
}
${files.map(({ hash, size }) => `has ${hash} ${size} || echo ${hash}`).join("\n")}
`.trim();

/** An input file that no start has used for this many days is deleted from a cache when another one is added. */
export const CACHE_DAYS = 14;

/** A pattern for `find`: this many hex digits. */
const hex = (digits: number) => "[0-9a-f]".repeat(digits);

/**
 * Puts what comes on stdin in the cache. Unlike the other scripts it must be
 * given to the shell as an argument: a shell that reads its script from stdin
 * may read some of the data with it. As the login shell of the account, which
 * may be any, takes that argument apart first, it is all on one line.
 *
 * It arrives under a name of its own and is moved into place only if it is
 * complete: when the connection breaks, the data merely ends. What such a
 * transfer leaves, if it could not even clean up, goes with the old files.
 */
export function putInputScript(workDir: string, { hash, size }: CachedFile, scope?: string): string {
  const part = `${hash}.${randomBytes(8).toString("hex")}.part`;
  const [anyFile, anyPart] = [`./${hex(64)}`, `./${hex(64)}.${hex(16)}.part`];
  const names = scope ? [anyFile, anyPart, `${anyFile}.verified`, `${anyPart}.verified`] : [anyFile, anyPart];
  return [
    "set -eu",
    `mkdir -p ${cacheDir(workDir, scope)}`,
    `cd ${cacheDir(workDir, scope)}`,
    `trap "rm -f ${part}${scope ? ` ${part}.verified` : ""}" EXIT`,
    // PIPE: once the connection is broken nobody reads stderr either, and saying there what is wrong would
    // end the shell on the spot, without the trap above.
    `trap "exit 1" HUP INT TERM PIPE`,
    `cat > ${part}`,
    `if [ $(wc -c < ${part}) -ne ${size} ]; then echo "only part of the file arrived" >&2; exit 1; fi`,
    ...(scope ? [verify, `verify ${part} ${hash} || { echo "wrong SHA-256 for input" >&2; exit 1; }`] : []),
    // Uploads say nothing of modes, and a program must be executable.
    `chmod 755 ${part}`,
    // Stamp the private temporary file. Overlapping writers can leave a
    // mismatched pair, which safely misses on the next lookup.
    ...(scope ? [stamp, `stamp ${part} > ${part}.verified`] : []),
    `mv -f ${part} ${hash}`,
    ...(scope ? [`mv -f ${part}.verified ${hash}.verified`] : []),
    // Only what slaim itself has put there, by its names: the directory may have been there before, and hold other files.
    `find . -type f ${scope ? "-atime" : "-mtime"} +${CACHE_DAYS} "(" ${names.map((pattern) => `-path "${pattern}"`).join(" -o ")} ")" -exec rm -f {} + || true`,
  ].join("; ");
}

/** Prints how much is free where a directory is, which is given as the shell is to read it. */
export const freeDisk = (dir: string) => `echo "freedisk_kb $(df -Pk ${dir} | awk 'NR == 2 { print $4 }')"`;

const METRICS = `
if [ -r /proc/loadavg ]; then
  echo "load1 $(cut -d' ' -f1 /proc/loadavg)"
  echo "freemem_kb $(awk '/^MemAvailable:/ { print $2 }' /proc/meminfo)"
else
  echo "load1 $(sysctl -n vm.loadavg | awk '{ print $2 }')"
  vm_stat | awk -v size="$(sysctl -n hw.pagesize)" '
    /^Pages (free|inactive|speculative|purgeable)/ { n += $NF }
    END { printf "freemem_kb %d\\n", n * size / 1024 }'
fi
${freeDisk('"$HOME"')}
`.trim();

/**
 * How many bytes of an exited task's output the poll brings back: of one that
 * succeeded the end of its stderr. Of one that failed the start of its stderr,
 * where the cause often is, and the end, or all of it if it is no longer than
 * both, and the end of its stdout, where some programs write their errors.
 */
export const STDERR_TAIL_BYTES = 500;
export const FAILED = { stderrHead: 1024, stderrTail: 3072, stdoutTail: 1024 };
/** So much of its stderr is brought back whole. */
export const STDERR_WHOLE = FAILED.stderrHead + FAILED.stderrTail;

/**
 * What the task attempt in DIR has left: `peak DIR` prints its peak memory,
 * `output DIR EXIT_CODE` lines for the poll with what is kept of its output, as
 * hex, so that any bytes fit on one line: `stderr DIR HEX`, and if it failed
 * `stderr DIR HEX SIZE`, `stdout DIR HEX SIZE`, and `head DIR HEX` with the
 * start of a long stderr. Both read regular files only: the task can reach
 * .slaim, and may have made any of them a FIFO or a link, and reading that could
 * block the poll of all the others.
 */
export const LEFT_BEHIND = `
plain() { [ -f "$1" ] && [ ! -L "$1" ]; }
peak() {
  if plain "$1/.slaim/peak_kb"; then cat "$1/.slaim/peak_kb" 2>/dev/null; fi
}
hex() { od -An -v -tx1 | tr -d ' \\n'; }
output() {
  if plain "$1/stderr"; then
    size= last=${STDERR_TAIL_BYTES}
    if [ "$2" != 0 ]; then
      size=$(wc -c 2>/dev/null < "$1/stderr") last=${STDERR_WHOLE}
      if [ \${size:-0} -gt $last ]; then
        last=${FAILED.stderrTail}
        echo "head $1 $(head -c ${FAILED.stderrHead} "$1/stderr" 2>/dev/null | hex)"
      fi
    fi
    # Without quotes, as some systems' wc puts spaces before the number.
    echo "stderr $1 $(tail -c $last "$1/stderr" 2>/dev/null | hex)" $size
  fi
  if [ "$2" != 0 ] && plain "$1/stdout"; then
    size=$(wc -c 2>/dev/null < "$1/stdout")
    echo "stdout $1 $(tail -c ${FAILED.stdoutTail} "$1/stdout" 2>/dev/null | hex)" $size
  fi
}
`.trim();

/**
 * Kills are sent to a task's process group, and only while `owns` holds: a
 * record left from before a reboot, whose pid and group now belong to
 * something else, is skipped. SIGTERM first; SIGKILL five seconds later if
 * the wrapper is still there, i.e. the task ignored SIGTERM.
 *
 * What the running tasks use now is the sum of the RSS of their process
 * groups, from one look at all processes: `used` holds ` <group>:<KB> …`.
 */
export function pollScript(workDir: string, watch: string[], kill: string[]): string {
  return `
${FUNCTIONS}
${LEFT_BEHIND}
mkdir -p ${taskRoot(workDir)} && cd ${taskRoot(workDir)} || exit 1
for t in ${kill.map(sq).join(" ")}; do
  if owns "$t"; then
    kill -s TERM -- "-$g" 2>/dev/null
    (sleep 5; owns "$t" && kill -s KILL -- "-$g" 2>/dev/null) > /dev/null 2>&1 &
  fi
done
used=" $(ps -A -o pgid=,rss= | awk '{ kb[$1] += $2 } END { for (g in kb) printf "%s:%d ", g, kb[g] }')"
for t in ${watch.map(sq).join(" ")}; do
  s="$t/.slaim"
  now=-
  if [ -f "$s/exit_code" ]; then
    st="exited $(cat "$s/exit_code")"
  elif owns "$t"; then
    st="running -"
    case "$used" in *" $g:"*) now=\${used#*" $g:"}; now=\${now%% *} ;; esac
  elif [ -f "$s/exit_code" ]; then
    st="exited $(cat "$s/exit_code")"
  else
    st="gone -"
  fi
  pk=$(peak "$t")
  echo "task $t $st \${pk:--} $now"
  case "$st" in exited*) output "$t" "\${st#exited }" ;; esac
done
${METRICS}
echo done
`.trim();
}

/** The lines of a script's output as values by their first word. */
export function fields(output: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of output.split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0) map.set(line.slice(0, space), line.slice(space + 1).trim());
  }
  return map;
}

export function number(map: Map<string, string>, key: string): number {
  const n = Number(map.get(key));
  if (map.get(key) === undefined || map.get(key) === "" || !Number.isFinite(n)) {
    throw new Error(`worker reported no valid ${key}`);
  }
  return n;
}

/** Kilobytes as a poll prints them, in MB; null for `-`. */
export const mb = (kb: string | undefined): number | null => (kb === undefined || kb === "-" ? null : Number(kb) / 1024);

/** What a poll prints of tasks: the fields after `task` of each, and what there is of the output of one, by run directory. */
export function pollLines(output: string): { tasks: string[][]; kept: (dir: string) => KeptOutput } {
  const lines = output.trim().split("\n");
  if (lines.at(-1) !== "done") throw new Error("incomplete poll output");
  const tasks: string[][] = [];
  const kept = new Map<string, KeptOutput>();
  const of = (dir: string) => kept.get(dir) ?? NOTHING_KEPT;
  for (const line of lines) {
    const [kind, ...rest] = line.split(" ");
    const [dir, hex, size] = rest;
    if (!dir) continue;
    // Cut at an arbitrary byte, so the first or last character may be broken: it decodes as a replacement character.
    const text = () => Buffer.from(hex ?? "", "hex").toString("utf8") || null;
    const bytes = size ? Number(size) : null;
    if (kind === "task") tasks.push(rest);
    else if (kind === "head") kept.set(dir, { ...of(dir), stderrHead: text() });
    else if (kind === "stderr") kept.set(dir, { ...of(dir), stderrTail: text(), stderrBytes: bytes });
    else if (kind === "stdout") kept.set(dir, { ...of(dir), stdoutTail: text(), stdoutBytes: bytes });
  }
  return { tasks, kept: of };
}

export function parsePoll(output: string): PollResult {
  const { tasks: lines, kept } = pollLines(output);
  const tasks = new Map<string, TaskStatus>();
  for (const [dir, state, code, peak, now] of lines) {
    const peakMemoryMb = mb(peak);
    if (state === "exited") tasks.set(dir!, { state, exitCode: Number(code), peakMemoryMb, ...kept(dir!) });
    else if (state === "running") tasks.set(dir!, { state, peakMemoryMb, memoryMb: mb(now) });
    else if (state === "gone") tasks.set(dir!, { state, peakMemoryMb });
  }
  const f = fields(output);
  return {
    tasks,
    load1: number(f, "load1"),
    freeMemoryMb: number(f, "freemem_kb") / 1024,
    freeDiskMb: number(f, "freedisk_kb") / 1024,
  };
}

const REQUIRED_TOOLS = ["curl", "ps", "awk", "nohup", "df", "find", "tar", "head", "tail", "wc", "od"];

/** Prints which of the tools are not there; leaves them in `missing`. */
export const missing = (tools: string[]) => `
missing=
for tool in ${tools.join(" ")}; do
  command -v "$tool" > /dev/null 2>&1 || missing="$missing $tool"
done
echo "missing $missing"
`.trim();

/** The other end of that. */
export const missingTools = (f: Map<string, string>) => (f.get("missing") ?? "").split(" ").filter(Boolean);

export function probeScript(workDir: string): string {
  return `
mkdir -p ${taskRoot(workDir)} || exit 1
case "$(uname -s)" in Linux) os=linux ;; Darwin) os=macos ;; *) os=$(uname -s) ;; esac
case "$(uname -m)" in x86_64|amd64) arch=x86_64 ;; aarch64|arm64) arch=arm64 ;; *) arch=$(uname -m) ;; esac
echo "os $os"
echo "arch $arch"
echo "cores $(getconf _NPROCESSORS_ONLN)"
if [ "$os" = macos ]; then
  echo "memory_kb $(($(sysctl -n hw.memsize) / 1024))"
else
  echo "memory_kb $(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)"
fi
${METRICS}
if command -v nvidia-smi > /dev/null 2>&1; then
  gpus=$(nvidia-smi --query-gpu=index --format=csv,noheader 2>/dev/null | grep -c .)
elif command -v rocm-smi > /dev/null 2>&1; then
  gpus=$(rocm-smi --showid 2>/dev/null | sed -n 's/^GPU\\[\\([0-9]*\\)\\].*/\\1/p' | sort -u | grep -c .)
elif [ "$os" = macos ]; then
  gpus=$(system_profiler SPDisplaysDataType 2>/dev/null | grep -c 'Chipset Model')
else
  gpus=0
fi
echo "gpus $gpus"
${missing(REQUIRED_TOOLS)}
`.trim();
}

export function parseProbe(output: string): ProbeResult {
  const f = fields(output + "\n");
  const os = f.get("os");
  const arch = f.get("arch");
  if (!os || !arch) throw new Error("worker reported no OS or architecture");
  return {
    os,
    arch,
    cores: number(f, "cores"),
    memoryMb: number(f, "memory_kb") / 1024,
    freeDiskMb: number(f, "freedisk_kb") / 1024,
    load1: number(f, "load1"),
    freeMemoryMb: number(f, "freemem_kb") / 1024,
    gpus: number(f, "gpus"),
    missingTools: missingTools(f),
  };
}

/** Exit status of the file scripts when the directory or file does not exist. */
export const NOT_FOUND = 44;

export function listScript(workDir: string, runDir: string): string {
  return `
cd ${taskRoot(workDir)}/${sq(runDir)} 2>/dev/null || exit ${NOT_FOUND}
find . -path ./.slaim -prune -o -type f -print | while IFS= read -r f; do
  echo "$(wc -c < "$f" | tr -d ' ') \${f#./}"
done
`.trim();
}

export function parseList(output: string): OutputFile[] {
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(" ");
      return { path: line.slice(space + 1), size: Number(line.slice(0, space)) };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Succeeds if the task's directory exists, or with `path` if that file exists in it. */
export const existsScript = (workDir: string, runDir: string, path?: string) =>
  path === undefined
    ? `[ -d ${taskRoot(workDir)}/${sq(runDir)} ] || exit ${NOT_FOUND}`
    : `[ -f ${taskRoot(workDir)}/${sq(runDir)}/${sq(path)} ] || exit ${NOT_FOUND}`;

export const catScript = (workDir: string, runDir: string, path: string) =>
  `exec cat ${taskRoot(workDir)}/${sq(runDir)}/${sq(path)}`;

export const archiveScript = (workDir: string, runDir: string) =>
  `cd ${taskRoot(workDir)}/${sq(runDir)} && exec tar -czf - --exclude ./.slaim .`;
