import { FREE_DISK, LEFT_BEHIND, fields, heredoc, mb, missing, missingTools, number, pollLines, prepare, sq, taskRoot } from "./scripts.ts";
import { PartitionError, type GoneReason, type PollResult, type ProbeResult, type SlurmTarget, type TaskSpec, type TaskStatus } from "./types.ts";

/**
 * The scripts with which slaim runs tasks on a partition of a Slurm cluster,
 * and parsers for their output. They run on the login node, under the account
 * of the user whose tasks they are about. The tasks run on compute nodes,
 * where slaim cannot look: it goes by what Slurm says, and by the files in the
 * attempt's directory, which must be on storage that all nodes share.
 *
 * That directory is as on other workers (see scripts.ts), but without `pid`
 * and `ident`, and has besides:
 *   .slaim/batch.sh  what Slurm runs on the compute node
 *   .slaim/node      the name of that node, written there first of all
 *   .slaim/killed    made when the attempt is not to run any more
 *   .slaim/ended     made when a poll first found the job over, but no exit code
 *
 * An attempt's job is found again by its name, `<workDir>/<runDir>`, so that
 * no job number has to be kept, and one whose submission broke off is found too.
 */

/**
 * Runs in the script's own shell, whose environment it is to change; it can
 * neither read the rest of the script, which comes on stdin, nor add to the output.
 */
const setUp = ({ setup }: SlurmTarget) => (setup === null ? "" : `{ :; ${setup}\n} < /dev/null > /dev/null 2>&1`);

/** An `sbatch` command as far as every job has it. The admin's arguments come last, so that they win. */
function sbatch({ partition, account, maxMinutes, sbatchArgs }: SlurmTarget, { cores, memoryMb }: Pick<TaskSpec, "cores" | "memoryMb">): string {
  return [
    "sbatch",
    `--partition=${sq(partition)}`,
    account !== null && `--account=${sq(account)}`,
    // Without it a partition may give a job less than the longest time. 0 asks for no limit.
    maxMinutes !== undefined && `--time=${maxMinutes ?? 0}`,
    "--nodes=1 --ntasks=1",
    cores !== undefined && `--cpus-per-task=${Math.ceil(cores)}`,
    memoryMb !== undefined && `--mem=${Math.ceil(memoryMb)}M`,
    // Where a lost task runs next is for the policy agent to say.
    "--no-requeue --output=/dev/null",
    sbatchArgs,
  ].filter(Boolean).join(" ");
}

/**
 * What Slurm runs on the compute node, given the attempt's directory. A node
 * that does not see it can write nothing there: a job that failed without
 * having left a node's name failed for that.
 */
const BATCH = `
#!/bin/sh
cd "$1" || exit 1
[ ! -e .slaim/killed ] || exit 0
echo "\${SLURMD_NODENAME:-$(hostname)}" > .slaim/node
ps -o pgid= -p $$ | tr -d ' ' > .slaim/pgid
exec /bin/sh .slaim/wrapper.sh
`.trim();

export const startScript = (workDir: string, slurm: SlurmTarget, spec: TaskSpec): string =>
  [
    setUp(slurm),
    "set -eu",
    // For its owner only: it holds the job's token, and strangers may have accounts there.
    `mkdir -p -m 700 ${taskRoot(workDir)}/${sq(spec.runDir)}/.slaim`,
    prepare(workDir, spec),
    heredoc(".slaim/batch.sh", BATCH),
    // The head may have given this start up in the meantime, and killed what there was of it.
    "[ ! -e .slaim/killed ] || exit 0",
    `${sbatch(slurm, spec)} --job-name=${sq(`${workDir}/${spec.runDir}`)} .slaim/batch.sh "$PWD" > /dev/null`,
  ].join("\n");

/** Fails, with what Slurm says, if it would not take a small task. */
export const checkScript = (workDir: string, slurm: SlurmTarget): string =>
  [setUp(slurm), `mkdir -p ${taskRoot(workDir)} || exit 1`, `${sbatch(slurm, { cores: 1, memoryMb: 100 })} --test-only --wrap=true`].join("\n");

/** States of a job that is over. One that is not known here counts as that of a live job: what still runs must not be run again. */
const OVER = ["BOOT_FAIL", "CANCELLED", "COMPLETED", "DEADLINE", "FAILED", "LAUNCH_FAILED", "NODE_FAIL", "OUT_OF_MEMORY", "PREEMPTED", "RECONFIG_FAIL", "REVOKED", "TIMEOUT"];
/** States of a job that has yet to start. */
const WAITING = ["PENDING", "CONFIGURING", "REQUEUED", "REQUEUE_FED", "REQUEUE_HOLD", "RESV_DEL_HOLD", "SPECIAL_EXIT"];

/**
 * Asks once for all jobs of the account, those that were over some minutes ago
 * among them. If Slurm does not answer, the script fails: that must not pass
 * for no jobs.
 *
 * A kill leaves a mark in the attempt's directory before it goes to Slurm: a
 * submission that is still on its way finds it when it gets there.
 *
 * It prints, for each task, what `statusOf` goes by.
 */
export function pollScript(workDir: string, slurm: SlurmTarget, watch: string[], kill: string[]): string {
  return `
${setUp(slurm)}
${LEFT_BEHIND}
mkdir -p ${taskRoot(workDir)} && cd ${taskRoot(workDir)} || exit 1
me=$(id -un)
jobs=$(squeue --noheader --states=all --user="$me" --format='%j|%T|%M') || exit 1
nl='
'
jobs="$nl$jobs$nl"
root=${sq(workDir)}
# The state of the attempt's job, and for how long it has run.
look() {
  name="$nl$root/$1|"
  case "$jobs" in
    *"$name"*) ran=\${jobs#*"$name"}; ran=\${ran%%"$nl"*}; state=\${ran%%"|"*}; ran=\${ran#*"|"} ;;
    *) state=- ran=- ;;
  esac
}
over() {
  case "$state" in -|${OVER.join("|")}) true ;; *) false ;; esac
}
for t in ${kill.map(sq).join(" ")}; do
  mkdir -p "$t/.slaim" && touch "$t/.slaim/killed"
  look "$t"
  over || scancel --user="$me" --name="$root/$t" || exit 1
done
for t in ${watch.map(sq).join(" ")}; do
  s="$t/.slaim" code= node= pk= age=
  look "$t"
  if [ -f "$s/exit_code" ]; then code=$(cat "$s/exit_code"); fi
  if [ -f "$s/node" ]; then node=$(cat "$s/node"); fi
  pk=$(peak "$t")
  if [ -z "$code" ] && over; then
    # Where not even this file can be, there is no exit code to come.
    if [ -e "$s/ended" ] || touch "$s/ended" 2>/dev/null; then
      age=$(($(date +%s) - $(date -r "$s/ended" +%s)))
    else
      age=forever
    fi
  fi
  echo "task $t $state $ran \${code:--} \${node:--} \${pk:--} \${age:--}"
  if [ -n "$code" ]; then stderr "$t"; fi
done
echo done
`.trim();
}

/** A time as Slurm writes it, `[days-][[hours:]minutes:]seconds`; null for anything else, e.g. no limit. */
function seconds(time: string): number | null {
  const [, days, hours, minutes, s] = /^(?:(\d+)-)?(?:(\d+):)??(?:(\d+):)?(\d+)$/.exec(time) ?? [];
  return s === undefined ? null : ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes ?? 0)) * 60 + Number(s);
}

/**
 * What has become of a task attempt; null as long as that cannot be said.
 *
 * Shared storage may show a file only some time after another node has
 * written it. So a job that is over and has no exit code is not given up
 * before `graceSeconds` have passed since a poll first found it so.
 */
function statusOf([, state = "-", ran = "-", code = "-", node = "-", peak, age = "-"]: string[], stderrTail: string | null, graceSeconds: number): TaskStatus | null {
  const ranSeconds = seconds(ran);
  const neverRan = ranSeconds === 0 && node === "-";
  const what = { peakMemoryMb: mb(peak), node: node === "-" ? null : node, ranMs: ranSeconds === null || neverRan ? null : ranSeconds * 1000 };
  const exitCode = code === "-" ? null : Number(code);
  const gone = (why?: GoneReason): TaskStatus => ({ state: "gone", why, ...what });
  if (exitCode === 0) return { state: "exited", exitCode, stderrTail, ...what };
  if (state === "TIMEOUT") return gone("time_limit");
  if (state === "OUT_OF_MEMORY") return gone("memory_limit");
  // A task whose process Slurm has killed often lives long enough to record an exit code: it counts only once Slurm has said how the job ended.
  if (WAITING.includes(state)) return { state: "waiting", ...what };
  if (state !== "-" && !OVER.includes(state)) return { state: "running", memoryMb: null, ...what };
  const endedByItself = state === "COMPLETED" || state === "FAILED";
  if (state !== "-" && !endedByItself) return gone();
  if (exitCode !== null) return { state: "exited", exitCode, stderrTail, ...what };
  if (age !== "forever" && Number(age) < graceSeconds) return null;
  return gone(endedByItself && node === "-" ? "directory_not_seen" : undefined);
}

export function parsePoll(output: string, graceSeconds: number): PollResult {
  const { tasks: lines, stderr } = pollLines(output);
  const statuses = lines.flatMap((line) => {
    const status = statusOf(line, stderr.get(line[0]!) ?? null, graceSeconds);
    return status ? [[line[0]!, status] as const] : [];
  });
  return { tasks: new Map(statuses), load1: null, freeMemoryMb: null, freeDiskMb: null };
}

const REQUIRED_TOOLS = ["sinfo", "scontrol", "sbatch", "squeue", "scancel", "awk", "df", "find", "tar", "tail", "od"];

/** Prints how many nodes there are of each size and state, and what one of them is; no more than the missing tools if there are any. */
export function probeScript(workDir: string, slurm: SlurmTarget): string {
  const nodes = `sinfo --noheader --Node --partition=${sq(slurm.partition)}`;
  return `
${setUp(slurm)}
mkdir -p ${taskRoot(workDir)} || exit 1
${missing(REQUIRED_TOOLS)}
[ -z "$missing" ] || exit 0
nodes=$(${nodes} --format='%c %m %t %l') || exit 1
echo "$nodes" | sort | uniq -c | awk '{ print "nodes " $0 }'
# One that answers, if any does: of the others Slurm may not know this.
one=$(${nodes} --responding --format=%N | head -n 1)
[ -n "$one" ] || one=$(${nodes} --format=%N | head -n 1)
[ -z "$one" ] || scontrol show node "$one" | tr ' ' '\\n' | awk -F= '$1 == "Arch" { print "arch " $2 } $1 == "OS" { print "os " $2 }'
${FREE_DISK}
`.trim();
}

const OSES: Record<string, string> = { Linux: "linux" };
const ARCHES: Record<string, string> = { amd64: "x86_64", aarch64: "arm64" };

export function parseProbe(output: string, partition: string): ProbeResult {
  const f = fields(output);
  if (missingTools(f).length > 0) throw new PartitionError(`the login node has no ${missingTools(f).join(", ")}; the setup line is to make Slurm's commands available`);
  const groups = output.split("\n").flatMap((line) => {
    const [kind, n, cores, memoryMb, state, limit] = line.trim().split(/\s+/);
    return kind === "nodes" && limit !== undefined ? [{ n: Number(n), cores: Number(cores), memoryMb: Number(memoryMb), state: state!, limit }] : [];
  });
  if (groups.length === 0) throw new PartitionError(`Slurm has no partition ${partition} there, or it has no nodes`);
  const os = f.get("os");
  const arch = f.get("arch");
  if (!os || !arch) throw new PartitionError(`Slurm does not say what OS and architecture the nodes of partition ${partition} have`);
  const sum = (of: (g: (typeof groups)[number]) => number) => groups.reduce((n, g) => n + of(g), 0);
  const limit = seconds(groups[0]!.limit);
  return {
    os: OSES[os] ?? os,
    arch: ARCHES[arch] ?? arch,
    cores: sum((g) => g.n * g.cores),
    memoryMb: sum((g) => g.n * g.memoryMb),
    freeDiskMb: number(f, "freedisk_kb") / 1024,
    load1: null,
    freeMemoryMb: null,
    gpus: 0,
    missingTools: [],
    partition: {
      nodes: sum((g) => g.n),
      // `idle~`: switched off until somebody needs it.
      idleNodes: sum((g) => (["idle", "idle~"].includes(g.state) ? g.n : 0)),
      largestNodes: largest(groups),
      maxMinutes: limit === null ? null : Math.floor(limit / 60),
    },
  };
}

/** Those sizes that no other one surpasses or equals in both cores and memory, the most cores first. */
function largest(sizes: { cores: number; memoryMb: number }[]): { cores: number; memoryMb: number }[] {
  const found: { cores: number; memoryMb: number }[] = [];
  for (const { cores, memoryMb } of [...sizes].sort((a, b) => b.cores - a.cores || b.memoryMb - a.memoryMb)) {
    if (found.every((f) => memoryMb > f.memoryMb)) found.push({ cores, memoryMb });
  }
  return found;
}
