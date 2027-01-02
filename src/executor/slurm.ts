import { randomBytes } from "node:crypto";
import { LEFT_BEHIND, NOT_FOUND, fields, freeDisk, heredoc, mb, missing, missingTools, number, pollLines, prepare, sq, taskRoot } from "./scripts.ts";
import { PartitionError, type GoneReason, type KeptOutput, type PollResult, type ProbeResult, type SlurmTarget, type TaskSpec, type TaskStatus } from "./types.ts";

/** The exit status that ssh has for its own failures, and the start script if Slurm does not answer: whether there is a job then is not known. */
export const NO_ANSWER = 255;
/** The exit status of these scripts if the setup line failed. Nothing has been asked of Slurm then, or marked. */
export const SETUP_FAILED = 97;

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
 *   .slaim/refused   made when sbatch has failed: the same, unless Slurm turns out to have the job
 *   .slaim/ended     made when a poll first found the job over, or none: what Slurm said of it
 *
 * An attempt's job is found again by its name, `<workDir>/<runDir>`, so that
 * no job number has to be kept, and one whose submission broke off is found too.
 *
 * A submission can still be on its way when nobody waits for it any more: the
 * connection broke, or Slurm was slow. So an attempt is not taken for lost, or
 * for killed, or its start for failed, because Slurm has no job of it now: one
 * of the two marks must have been there before Slurm was asked. What gets there
 * later finds it, and does not run. To tell when that was, a poll touches `.asked`
 * in the work directory.
 */

/**
 * Variables with which a user has Slurm's commands show less, or otherwise: a
 * job that squeue leaves out for one of them would pass for lost, and run
 * twice. Of those of sbatch, which are the user's to choose, only the ones that
 * have a task run several times, or in a cluster where the others do not look,
 * or keep sbatch waiting for its end. And the one that says how all of them write
 * a time. SLURM_CLUSTERS stays, by which all of them go: the setup line may choose
 * the cluster with it.
 */
const MISLEADING = "^((SQUEUE|SACCT|SCANCEL|SINFO|SCONTROL)_[A-Z0-9_]+|SBATCH_(CLUSTERS|ARRAY_INX|WAIT)|SLURM_TIME_FORMAT)=";

/**
 * The start of every script here. The admin's line runs in the script's own
 * shell, whose environment it is to change; it can neither read the rest of
 * the script, which comes on stdin, nor add to the output. If it fails, Slurm's
 * commands may be those of another cluster, where a task that runs would pass
 * for lost. The trap is for a line that ends the shell itself, as `.` does if
 * there is no such file.
 */
const setUp = ({ setup }: SlurmTarget) => `
${setup === null ? "" : `trap 'exit ${SETUP_FAILED}' EXIT
{ :; ${setup}\n} < /dev/null > /dev/null 2>&1 || exit ${SETUP_FAILED}
trap - EXIT`}
unset $(env | awk -F= '/${MISLEADING}/ { print $1 }')
`.trim();

/**
 * An `sbatch` command as far as every job has it, for one that asks for
 * `time`: in minutes, or as the shell is to write it. The admin's arguments
 * come last, so that they win, also over what else there is for this one (`more`).
 */
function sbatch({ partition, account, sbatchArgs }: SlurmTarget, { cores, memoryMb }: Pick<TaskSpec, "cores" | "memoryMb">, time: number | string | null | undefined, more = ""): string {
  return [
    "sbatch",
    `--partition=${sq(partition)}`,
    account !== null && `--account=${sq(account)}`,
    // Without it a partition gives a job whatever it has for those that do not say. 0 asks for no limit.
    time !== undefined && `--time=${time ?? 0}`,
    "--nodes=1 --ntasks=1",
    cores !== undefined && `--cpus-per-task=${Math.ceil(cores)}`,
    memoryMb !== undefined && `--mem=${Math.ceil(memoryMb)}M`,
    // Where a lost task runs next is for the policy agent to say.
    "--no-requeue --output=/dev/null",
    more,
    sbatchArgs,
  ].filter(Boolean).join(" ");
}

/**
 * What Slurm runs on the compute node, given the attempt's directory. A node
 * that does not see it can write nothing there: a job that failed without
 * having left a node's name failed for that. Outside of the homes it may see
 * another there, on a disk of its own where somebody else has made it: what is in
 * that one must not run, nor what a link in it leads to.
 */
const batch = (workDir: string, { ownDir }: SlurmTarget) => `
#!/bin/sh
${ownDir ? `${requireOwn(ownDir, workDir)}\ncd "$1" && [ -O . ] || exit 1` : 'cd "$1" || exit 1'}
echo "\${SLURMD_NODENAME:-$(hostname)}" > .slaim/node
[ ! -e .slaim/killed ] && [ ! -e .slaim/refused ] || exit 0
ps -o pgid= -p $$ | tr -d ' ' > .slaim/pgid
exec /bin/sh .slaim/wrapper.sh
`.trim();

/**
 * Ends the script unless a directory outside of the home is the account's own.
 * Where anybody may write, somebody else may have made it, or a link in its
 * place, and could then swap what slaim keeps there; only a link that root made is
 * the cluster's.
 */
const requireOwn = (ownDir: string, workDir: string) => {
  const dir = sq(ownDir);
  const why = `${ownDir} must be a directory that belongs to this account, as Slaim keeps its files in ${workDir}: it is somebody else's, or there is none and it could not be made`;
  return `[ -O ${dir} ] && { [ ! -L ${dir} ] || [ -n "$(find ${dir} -prune "(" -user 0 -o -user "$(id -u)" ")")" ]; } || { echo ${sq(why)} >&2; exit 1; }`;
};

/**
 * The same, but makes the directory first if there is none. Not those above it:
 * they are for all accounts, and one that this account made would be closed to the
 * others. Another script may make it at the same moment.
 */
const claim = (ownDir: string, workDir: string) => {
  const dir = sq(ownDir);
  return `{ [ -d ${dir} ] || mkdir -m 700 ${dir} || [ -d ${dir} ]; } && ${requireOwn(ownDir, workDir)}`;
};

/** The start of a script that reads what a task has left. In a directory of somebody else's, links could have it read other files of the account. */
export const beforeReading = (workDir: string, { ownDir }: SlurmTarget) => (ownDir ? `[ -e ${sq(ownDir)} ] || exit ${NOT_FOUND}; ${requireOwn(ownDir, workDir)}; ` : "");

/**
 * Makes the directories that hold all that slaim has in an account, the input
 * files and those of the tasks, for their owner only: strangers may have
 * accounts there too, and homes that others can enter are common. With the mode
 * for each, also on the way to the work directory, as no umask counts in a
 * directory with a default ACL. Not by the umask of the script, which Slurm
 * would hand on to the task. One that is there stays as it is: its owner may
 * have opened it to others. All on one line, for `putInputScript`.
 */
export const ownDirectories = (workDir: string, { ownDir = "" }: SlurmTarget) => {
  const way = workDir.split("/").map((_, i, names) => names.slice(0, i + 1).join("/")).filter((dir) => dir.length > ownDir.length);
  return `(umask 077; ${ownDir && `${claim(ownDir, workDir)}; `}mkdir -p -m 700 ${[...way, `${workDir}/cache`, `${workDir}/users`].map(taskRoot).join(" ")})`;
};

export function startScript(workDir: string, slurm: SlurmTarget, spec: TaskSpec, cacheScope?: string): string {
  const name = sq(`${workDir}/${spec.runDir}`);
  return [
    setUp(slurm),
    "set -eu",
    ownDirectories(workDir, slurm),
    // For its owner only in any case: it holds the job's token.
    `mkdir -p -m 700 ${taskRoot(workDir)}/${sq(spec.runDir)}/.slaim`,
    prepare(workDir, spec, cacheScope),
    heredoc(".slaim/batch.sh", batch(workDir, slurm)),
    // The head may have given this start up in the meantime, and killed what there was of it.
    "[ ! -e .slaim/killed ] || exit 0",
    `${sbatch(slurm, spec, spec.minutes)} --job-name=${name} .slaim/batch.sh "$PWD" > /dev/null && exit 0`,
    // sbatch also fails if Slurm's answer takes too long, and Slurm may have taken the job then, or may yet. With a mark
    // of its own, as that of a kill that comes meanwhile is not to be taken away.
    `touch .slaim/refused || exit ${NO_ANSWER}`,
    `job=$(squeue --all --noheader --states=all --user="$(id -un)" --name=${name} --format=%j) || job=unknown`,
    // Not any output will do: if a cluster was chosen, old versions of squeue name that first, job or no job.
    `case "$job" in *${name}* | unknown) ;; *) exit 1 ;; esac`,
    // Without an answer too: the task is not started anywhere else before a poll has found out, so what Slurm has may run.
    `rm -f .slaim/refused || exit ${NO_ANSWER}`,
    `[ "$job" != unknown ] || exit ${NO_ANSWER}`,
  ].join("\n");
}

/** Fails, with what Slurm says, if it would not take a small task that may run for the longest time. */
export const checkScript = (workDir: string, slurm: SlurmTarget): string =>
  [setUp(slurm), `${ownDirectories(workDir, slurm)} || exit 1`, `${sbatch(slurm, { cores: 1, memoryMb: 100 }, slurm.maxMinutes)} --test-only --wrap=true`].join("\n");

/**
 * For the scripts that print times, which Slurm's commands and `date` say
 * without their zone. In the cluster's own the difference to the head's clock
 * may not be the same for all: its clocks may change in between.
 */
const IN_UTC = "TZ=UTC0; export TZ";

/** States of a job that is over. One that is not known here counts as that of a live job: what still runs must not be run again. */
const OVER = ["BOOT_FAIL", "CANCELLED", "COMPLETED", "DEADLINE", "FAILED", "LAUNCH_FAILED", "NODE_FAIL", "OUT_OF_MEMORY", "PREEMPTED", "RECONFIG_FAIL", "REVOKED", "TIMEOUT"];
/** States of a job that has yet to start. */
const WAITING = ["PENDING", "CONFIGURING", "REQUEUED", "REQUEUE_FED", "REQUEUE_HOLD", "RESV_DEL_HOLD", "SPECIAL_EXIT"];

/** How many tasks a poll looks at at the same time. */
const AT_ONCE = 8;

/**
 * Has a shell function of the poll go through tasks in parts that run at the same
 * time (see `turn`): on shared storage a look at the files of one task can take a
 * second, nearly all of it spent waiting. Each part begins with one of the first
 * tasks, and goes on with those whose jobs are `first`.
 */
const inParts = (what: string, first: "live" | "over", tasks: string[]): string => {
  const parts = Array.from({ length: Math.min(tasks.length, AT_ONCE) }, (_, part) => part);
  if (parts.length === 0) return "";
  const turns = parts.map((part) => `turn each ${what} ${first} ${part} ${parts.length}`);
  return `tasks=${sq(tasks.join("\n"))}\n{ echo go | ${turns.join(" | ")}; } 3>&1 > /dev/null || exit 1`;
};

/**
 * Adds to the list of jobs what Slurm's accounting has of the watched attempts
 * that are not in it, in the same form. Only of those whose jobs are over: of
 * another, it may not have heard yet that it ended, or that it is there.
 *
 * It is a help that must not harm: nothing that goes wrong here fails the poll,
 * and it gets half of the time that is left for the files. An answer that breaks
 * off counts for nothing, as its last line may be cut short. Without the reason
 * for which a job waited, which old versions do not know. Each command has as many
 * names as fit into one argument.
 */
const history = (workDir: string, watch: string[]): string =>
  watch.length === 0 ? "" : `
past=$(printf '%s\\n' ${sq(watch.map((dir) => `${workDir}/${dir}`).join("\n"))} '' "$jobs" | LC_ALL=C awk -F'|' '
  !listed { if ($0 == "") listed = 1; else missing[$0]; next }
  { delete missing[$1] }
  END {
    for (name in missing) {
      if (length(names) + length(name) > 100000) { print names; names = "" }
      names = names (names == "" ? "" : ",") name
    }
    if (names != "") print names
  }
' | while IFS= read -r names; do
  spare=$(((deadline - $(date +%s)) / 2))
  # Not through a pipe: what a site's own sacct has started may outlive it, and would keep that open, for the poll to wait on.
  # The file has lost its name by then, so that none is left behind.
  file=$(mktemp) && exec 4> "$file" 5< "$file" && rm "$file" || break
  # It does not go by SLURM_CLUSTERS itself.
  [ "$spare" -gt 0 ] && timeout -s KILL "$spare" sacct --user="$me" --allocations --name="$names" --starttime=now-7days \\
    \${SLURM_CLUSTERS:+"--clusters=$SLURM_CLUSTERS"} --parsable2 --noheader --format=JobName,State,Elapsed,Start < /dev/null >&4 4>&- 5<&- || break
  cat <&5
done 2> /dev/null | awk -F'|' -v OFS='|' '{ sub(/ by .*/, "", $2) } $2 ~ /^(${OVER.join("|")})$/') || past=
jobs="$jobs
$past"`.trim();

/**
 * Asks once for all jobs of the account, those that were over some minutes ago
 * among them. If Slurm does not answer, the script fails: that must not pass
 * for no jobs.
 *
 * But it forgets a job some minutes after its end, and with it why the job ended.
 * For the watched attempts that are not in its list the script asks its accounting,
 * which keeps that (see `history`). Not every cluster has one: without an answer
 * their files are all there is to go by.
 *
 * Shared storage may show a file only some time after another node has
 * written it. So a job that is over and has no exit code is not given up before
 * `graceSeconds` have passed since a poll first found it so, unless Slurm ended
 * it for its memory: then no exit code counts.
 *
 * It may also be slow, and an answer that comes too late says nothing at all. So
 * after `seconds` the script looks at the files of no further task, and ends as
 * usual. It prints, for each task that it got to, what `statusOf` goes by: also
 * when Slurm started it or expects to, and why one waits, on a line of its own;
 * and which kills are done. `parsePoll` finds out which are missing.
 *
 * An attempt that Slurm does not know may be on its way there. It gets its mark
 * when a poll has found that, and counts as lost, or as killed, only if a later
 * poll finds that the mark was there before it asked Slurm, and Slurm still does
 * not know the attempt: what got there in between is listed then.
 */
export function pollScript(workDir: string, slurm: SlurmTarget, watch: string[], kill: string[], graceSeconds: number, seconds: number): string {
  // A line that is in no job's name, whatever users call their jobs: it is another one each time.
  const end = `end-${randomBytes(8).toString("hex")}`;
  return `
# Before the setup line, which may take long too.
deadline=$(($(date +%s) + ${seconds}))
${setUp(slurm)}
${IN_UTC}
${LEFT_BEHIND}
${ownDirectories(workDir, slurm)} && cd ${taskRoot(workDir)} || exit 1
me=$(id -un)
root=${sq(workDir)}
folder() { mkdir -p -m 700 "$1/.slaim"; }
mark() { [ -e "$1/.slaim/killed" ] || { folder "$1" && touch "$1/.slaim/killed"; }; } 2> /dev/null
# Whether the attempt had its mark before Slurm was asked. A poll that the head has given up may still hang on slow storage,
# and mark it after that: its job may have begun in between. Such a mark counts for the next poll.
marked() { [ -e "$1/.slaim/killed" ] && [ "$(date -r "$1/.slaim/killed" +%s)" -lt "$asked" ]; }
# Whether it is long enough ago that a poll first found the attempt's job over.
late() { [ -e "$1/.slaim/ended" ] && [ $(($(date +%s) - $(date -r "$1/.slaim/ended" +%s))) -ge ${graceSeconds} ]; }
# By the clock of the storage, as the times of the marks are. Read at once, as other polls touch it too. No mark is older than 0.
asked=$({ touch .asked && date -r .asked +%s; } 2> /dev/null || echo 0)
# Without --all it says nothing of jobs in a partition that is hidden.
jobs=$(squeue --all --noheader --states=all --user="$me" --format='%j|%T|%M|%S|%r') || exit 1
${history(workDir, watch)}
# A line for each task of a part: the task, whether its job is live or over, and what the list has of it: its state, for how
# long it has run, when it started or will, and why it waits, which may be any text. For each part one of the first tasks,
# then those whose jobs are $1, then the others. In one pass over the list: with many jobs and tasks, a search of it in the
# shell for each task takes longer than a poll may. awk reads all on stdin, as arguments have a limit, and fails without the
# last line: a job that is not in a list that was cut off may still run. Each part has a pass of its own, which costs little
# beside the look at its files.
rows() {
  printf '%s\\n' "$root" "$tasks" '' "$jobs" ${end} | LC_ALL=C awk -F'|' -v first="$1" -v part="$2" -v parts="$3" '
    NR == 1 { root = $0 "/"; next }
    !listed { if ($0 == "") listed = 1; else tasks[++n] = $0; next }
    NF > 1 && !($1 in jobs) { jobs[$1] = substr($0, length($1) + 2) }
    $0 == "${end}" { whole = 1 }
    END {
      if (!whole) exit 1
      for (round = 1; round <= 3; round++) for (i = 1; i <= n; i++) {
        name = root tasks[i]
        job = (name in jobs) ? jobs[name] : "-|-||"
        kind = job ~ /^(-|${OVER.join("|")})[|]/ ? "over" : "live"
        if ((i <= parts ? 1 : kind == first ? 2 : 3) == round && ++k % parts == part) print tasks[i] "|" kind "|" job
      }
    }
  '
}
# Calls $1 for each task of a part (see above) until the time is up, but for one in any case. As the head puts first what the
# last poll did not get to, each has its turn after some polls, however slow all is.
each() {
  mine=$(rows "$2" "$3" "$4") || exit 1
  past=
  [ -z "$mine" ] || printf '%s\\n' "$mine" | while IFS='|' read -r t kind state ran starts why; do
    if [ -z "$past" ]; then
      "$1"
      [ "$(date +%s)" -lt "$deadline" ] || past=yes
    elif [ "$1 $state" = "tell OUT_OF_MEMORY" ]; then
      # No file can say otherwise, and Slurm forgets the job soon: then an exit code of 0 would pass for a success.
      code= node= pk= lost=
      say
    fi
  done
}
# Runs a function at the same time as the others in the same pipeline do, but prints what it says, or an empty line, only
# when those before it are through, so that no lines mix. If one fails, those after it get no word, and the pipeline fails.
turn() { said=$("$@") && read -r go && printf '%s\\n' "$said" >&3 && echo "$go"; }
cancel() {
  if [ "$kind" = live ]; then
    # On stdin are the lines for the other tasks, which a site's own scancel may read.
    scancel --user="$me" --name="$root/$t" < /dev/null || exit 1
  elif [ "$state" = - ] && ! marked "$t"; then
    mark "$t"
    return
  fi
  echo "killed $t"
}
say() {
  echo "task $t $state $ran \${code:--} \${node:--} \${pk:--} \${lost:--}"
  printf 'starts %s %s %s\\n' "$t" "$starts" "$why"
}
tell() {
  s="$t/.slaim" code= node= pk= lost= was= took=
  if [ "$kind" = over ]; then
    if [ -f "$s/exit_code" ]; then code=$(cat "$s/exit_code"); fi
    if [ -e "$s/ended" ]; then IFS='|' read -r was took < "$s/ended"; fi
    if [ "$state" = - ] && [ -n "$was" ]; then
      # Slurm forgets a job some time after its end, which may be before the exit code shows.
      state=$was ran=$took
    elif [ ! -e "$s/ended" ] || [ "$was" = - ]; then
      { folder "$t" && echo "$state|$ran" > "$s/ended"; } 2> /dev/null
    fi
    # Where not even that can be written down, there is no exit code to come. One whose end Slurm never told may be on
    # its way, or have got there since Slurm was asked, whatever it has left here: it is lost only if it was marked before.
    if [ -z "$code" ] && { [ ! -e "$s/ended" ] || late "$t"; }; then
      if [ "$state" != - ] || marked "$t"; then lost=yes; fi
      if [ -e "$s/ended" ]; then mark "$t"; fi
    fi
  elif [ -e "$s/ended" ] || [ -e "$s/refused" ]; then
    # It was on its way, and has got there.
    rm -f "$s/ended" "$s/killed" "$s/refused"
  fi
  # A job that has yet to start has left nothing.
  if [ "$kind" = over ] || [ "$ran" != 0:00 ]; then
    if [ -f "$s/node" ]; then node=$(cat "$s/node"); fi
    pk=$(peak "$t")
  fi
  say
  if [ -n "$code" ]; then output "$t" "$code"; fi
}
${inParts("cancel", "live", kill)}
${inParts("tell", "over", watch)}
echo "clock $(date +%Y-%m-%dT%H:%M:%S)"
echo done
`.trim();
}

/** A time as Slurm writes it, `[days-][[hours:]minutes:]seconds`; null for anything else, e.g. no limit. */
function seconds(time: string): number | null {
  const [, days, hours, minutes, s] = /^(?:(\d+)-)?(?:(\d+):)??(?:(\d+):)?(\d+)$/.exec(time) ?? [];
  return s === undefined ? null : ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes ?? 0)) * 60 + Number(s);
}

/** What has become of a task attempt; null as long as that cannot be said. `starts`: when it did or will, and why not yet. */
function statusOf(
  [, state = "-", ran = "-", code = "-", node = "-", peak, lost = "-"]: string[],
  kept: KeptOutput,
  starts: { at: number | null; reason: string | null } = { at: null, reason: null },
): TaskStatus | null {
  const ranSeconds = seconds(ran);
  const live = state !== "-" && !OVER.includes(state) && !WAITING.includes(state);
  // One that is live has started, if only just now.
  const neverRan = !live && ranSeconds === 0 && node === "-";
  const what = {
    peakMemoryMb: mb(peak), node: node === "-" ? null : node,
    ranMs: ranSeconds === null || neverRan ? null : ranSeconds * 1000, startedAt: neverRan ? null : starts.at,
  };
  const exitCode = code === "-" ? null : Number(code);
  const gone = (why?: GoneReason): TaskStatus => ({ state: "gone", why, ...what });
  // A task of which Slurm has killed a process often lives long enough to record an exit code, also 0: it counts only once Slurm has said how the job ended.
  if (WAITING.includes(state)) return { state: "waiting", reason: starts.reason, startsAt: starts.at, ...what, startedAt: null };
  if (live) return { state: "running", memoryMb: null, ...what };
  // Whatever the exit code: the command may have gone on after one of its processes was killed, to a wrong result.
  if (state === "OUT_OF_MEMORY") return gone("memory_limit");
  // There may be one that is not seen yet, and it may be 0.
  if (exitCode === null && lost === "-") return null;
  // Its command has ended by itself, and well: whatever else Slurm says of the job, to run it again would repeat finished work.
  if (exitCode === 0) return { state: "exited", exitCode, ...kept, ...what };
  if (state === "TIMEOUT") return gone("time_limit");
  const endedByItself = state === "COMPLETED" || state === "FAILED";
  if (state !== "-" && !endedByItself) return gone();
  if (exitCode !== null) return { state: "exited", exitCode, ...kept, ...what };
  return gone(endedByItself && node === "-" ? "directory_not_seen" : undefined);
}

export function parsePoll(output: string, watch: string[], kill: string[], now = Date.now()): PollResult {
  const { tasks: lines, kept } = pollLines(output);
  const clock = fields(output).get("clock");
  const starts = new Map(
    output.split("\n").flatMap((line) => {
      const [, dir, at, reason] = /^starts (\S+) (\S*) (.*)$/.exec(line) ?? [];
      return dir ? [[dir, { at: headTime(at, clock, now), reason: reason && reason !== "None" ? reason : null }] as const] : [];
    }),
  );
  const statuses = lines.flatMap((line) => {
    const status = statusOf(line, kept(line[0]!), starts.get(line[0]!));
    return status ? [[line[0]!, status] as const] : [];
  });
  const told = new Set(lines.map(([dir]) => dir));
  const killed = new Set(output.split("\n").flatMap((line) => (line.startsWith("killed ") ? [line.slice("killed ".length)] : [])));
  return {
    tasks: new Map(statuses), unreached: watch.filter((dir) => !told.has(dir)), undelivered: kill.filter((dir) => !killed.has(dir)),
    load1: null, freeMemoryMb: null, freeDiskMb: null,
  };
}

const REQUIRED_TOOLS = ["sinfo", "scontrol", "sbatch", "squeue", "scancel", "awk", "df", "find", "tar", "head", "tail", "wc", "od"];

/** What a new task is taken to need when Slurm is asked by when it would start one. */
const SMALL = { cores: 1, memoryMb: 2048 };

/**
 * Prints how many nodes there are of each size, state and use, what one of
 * them is, and when Slurm would start a small task; no more than the missing
 * tools if there are any.
 */
export function probeScript(workDir: string, slurm: SlurmTarget): string {
  // It takes no --all beside a partition's name, and says all of that one, hidden or not. scontrol needs it for the node.
  const nodes = `sinfo --noheader --Node --partition=${sq(slurm.partition)}`;
  return `
${setUp(slurm)}
${IN_UTC}
${ownDirectories(workDir, slurm)} || exit 1
${missing(REQUIRED_TOOLS)}
[ -z "$missing" ] || exit 0
nodes=$(${nodes} --format='%c %m %t %l %C') || exit 1
echo "$nodes" | sort | uniq -c | awk '{ print "nodes " $0 }'
# One that answers, if any does: of the others Slurm may not know this. sinfo, too, may name the cluster first.
first() { awk '$1 != "CLUSTER:" && NF { print $1; exit }'; }
one=$(${nodes} --responding --format=%N | first)
[ -n "$one" ] || one=$(${nodes} --format=%N | first)
[ -z "$one" ] || scontrol --all show node "$one" | tr ' ' '\\n' | awk -F= '$1 == "Arch" { print "arch " $2 } $1 == "OS" { print "os " $2 }'
# Where a node goes to one job or one user as a whole, others cannot have what is left of it.
whole=$(scontrol --all show partition ${sq(slurm.partition)} | tr ' ' '\\n' | awk '/^(OverSubscribe=EXCLUSIVE|ExclusiveUser=YES)$/ { print "whole_nodes yes"; exit }')
echo "$whole"
# There --test-only may still name such a node of another user, unless it is asked for a node with nothing on it.
# sbatch goes by the clock here, which may be wrong, so what that shows is needed too. It may as well say no time.
starts() { ${sbatch(slurm, SMALL, '"$2"', "${whole:+--exclusive}")} --test-only --wrap=true 2>&1 | awk -v key="$1" '/ to start at / { sub(/.* to start at /, ""); print key, $1 }'; }
starts hour_starts 60
starts longest_starts "$(echo "$nodes" | awk 'NF > 3 { print ($4 == "infinite" ? 0 : $4); exit }')"
echo "clock $(date +%Y-%m-%dT%H:%M:%S)"
${freeDisk(taskRoot(workDir))}
`.trim();
}

/** What a time that the script printed is by the head's clock, given what the cluster's showed just now; null if Slurm did not say one. The difference is rounded, so that a time said again is the same. */
function headTime(time: string | undefined, clock: string | undefined, now: number): number | null {
  const [at, there] = [time, clock].map((t) => (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(t ?? "") ? Date.parse(`${t}Z`) : NaN)) as [number, number];
  const ahead = Math.round((now - there) / 60_000) * 60_000;
  return Number.isNaN(at + ahead) ? null : at + ahead;
}

const OSES: Record<string, string> = { Linux: "linux" };
const ARCHES: Record<string, string> = { amd64: "x86_64", aarch64: "arm64" };

export function parseProbe(output: string, partition: string, now = Date.now()): ProbeResult {
  const f = fields(output);
  if (missingTools(f).length > 0) throw new PartitionError(`the login node has no ${missingTools(f).join(", ")}; the setup line is to make Slurm's commands available`);
  const groups = output.split("\n").flatMap((line) => {
    const [kind, n, cores, memoryMb, state, limit, use] = line.trim().split(/\s+/);
    // Of its cores: allocated/idle/other/total.
    const idleCores = Number(use?.split("/")[1]);
    return kind === "nodes" && limit !== undefined ? [{ n: Number(n), cores: Number(cores), memoryMb: Number(memoryMb), state: state!, limit, idleCores }] : [];
  });
  if (groups.length === 0) throw new PartitionError(`Slurm has no partition ${partition} there, or it has no nodes`);
  const os = f.get("os");
  const arch = f.get("arch");
  if (!os || !arch) throw new PartitionError(`Slurm does not say what OS and architecture the nodes of partition ${partition} have`);
  const sum = (of: (g: (typeof groups)[number]) => number) => groups.reduce((n, g) => n + of(g), 0);
  const limit = seconds(groups[0]!.limit);
  // Any other state, or one with a mark, keeps new jobs out, but `idle~`: switched off until somebody needs it. `plnd`,
  // an idle node, and `mix-` wait for a larger job, but take one that ends before that starts.
  const free = ["idle", "idle~", "plnd", ...(f.has("whole_nodes") ? [] : ["mix", "mix-"])];
  const freeCores = sum((g) => (free.includes(g.state) ? g.n * g.idleCores : 0));
  const [hourStartsAt, longestStartsAt] = ["hour_starts", "longest_starts"].map((key) => headTime(f.get(key), f.get("clock"), now)) as [number | null, number | null];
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
      freeCores: Number.isNaN(freeCores) ? null : freeCores,
      // Where no job may run for an hour, nothing can ask for one.
      hourStartsAt: limit !== null && limit < 3600 ? longestStartsAt : hourStartsAt,
      longestStartsAt,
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
