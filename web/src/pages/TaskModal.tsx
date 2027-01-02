import { Code, Group, Modal, ScrollArea, SimpleGrid, Stack, Text, Title } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { encodePath, previewFile } from "../api/client.ts";
import { POLL, useApiQuery } from "../api/hooks.ts";
import type { FileEntry, Task } from "../api/types.ts";
import { CopyBlock, Fact, QueryError, TaskChip } from "../components/bits.tsx";
import { CancelTask } from "../components/CancelTask.tsx";
import { useIsNarrow } from "../components/DataTable.tsx";
import { DownloadButton, FileList } from "../components/FileList.tsx";
import { TaskHistory } from "../components/TaskHistory.tsx";
import { by, count, duration, plural, resources, size, when } from "../format.ts";

const PREVIEW_BYTES = 64 * 1024;
/** How many bytes of a failed task's output the head keeps (see the poll script): all of it, if it is no longer. */
const KEPT = { stderr: { first: 1024, last: 3072 }, stdout: { first: 0, last: 1024 } };
/** Of other tasks, and of those that failed before more was kept, it keeps this much of the end of stderr. */
const KEPT_OF_OTHERS = 500;

/**
 * What a task's files belong to, beyond the task: the attempt that wrote
 * them, and whether it still runs. A retry writes to a new directory, and
 * the end of a run is when the output is complete, so either change makes
 * the files and previews be fetched again.
 */
const runScope = (task: Task) => [task.attempt, task.state === "running"] as const;

/** The start of one of a task's text files, e.g. its stdout. */
function Preview({ task, file, live }: { task: Task; file: FileEntry; live: boolean }) {
  const path = `/api/tasks/${task.id}/files/${encodePath(file.path)}`;
  const preview = useQuery({
    queryKey: [path, "preview", ...runScope(task)],
    queryFn: ({ signal }) => previewFile(path, PREVIEW_BYTES, signal),
    refetchInterval: live ? POLL.slow : false,
  });
  return (
    <div>
      <Title order={5} mb={4}>{file.path}</Title>
      <QueryError error={preview.error} updatedAt={preview.dataUpdatedAt} />
      {preview.data && (
        <>
          <ScrollArea.Autosize mah={320} type="auto">
            <Code block className="mono mono-block">{preview.data.text}</Code>
          </ScrollArea.Autosize>
          {preview.data.truncated && <Text size="xs" c="dimmed" mt={4}>The first {PREVIEW_BYTES / 1024} kB. Download the file to see all of it.</Text>}
        </>
      )}
    </div>
  );
}

/** What the head kept of a task's stderr or stdout, in which it wrote `bytes`; null: that was not recorded. */
function Kept({ name, bytes, start = null, end }: { name: "stderr" | "stdout"; bytes: number | null; start?: string | null; end: string | null }) {
  if (end === null) return null;
  const { first, last } = KEPT[name];
  const leftOut = (bytes ?? 0) - first - last;
  const what =
    bytes === null ? `Up to the last ${KEPT_OF_OTHERS} bytes`
    : leftOut <= 0 ? plural(bytes, "byte")
    : `${first ? `The first ${first / 1024} kB and the` : "The"} last ${last / 1024} kB of ${count(bytes)} bytes`;
  return (
    <div>
      <Title order={5} mb={4}>{start !== null ? "Start and end of " : bytes === null || leftOut > 0 ? "End of " : "All of "}{name}</Title>
      <Text size="xs" c="dimmed" mb={4}>{what} as text, kept by the head when the task exited.</Text>
      {start !== null && (
        <>
          <Code block className="mono mono-block">{start}</Code>
          <Text size="xs" c="dimmed" my={4}>{plural(leftOut, "byte")} left out</Text>
        </>
      )}
      <Code block className="mono mono-block">{end}</Code>
    </div>
  );
}

/** Where the task is, or ran; a finished task without a machine never started. */
const machineOf = (task: Task): string => {
  if (task.state === "queued") return "in the global queue";
  if (task.state === "pending") return `in the queue of ${task.machine}`;
  return task.machine ?? "never started";
};

/** Slurm's words for why a task waits there, those that most tasks get. */
const REASONS: Record<string, string> = {
  Priority: "others are ahead of it",
  Resources: "what it needs is not free now",
};

function Details({ task, mayChange }: { task: Task; mayChange: boolean }) {
  // Reading from the worker costs an SSH round trip, so a running task's output is refreshed at the slow rate.
  const live = task.state === "running";
  // Files exist once the task was started on a machine; they stay on that machine. Until its start is confirmed there may
  // be none: its input files can take a while to get there.
  const started = task.machine !== null && task.state !== "queued" && task.state !== "pending" && !(task.state === "running" && task.startedAt === null);
  const files = useApiQuery<FileEntry[]>(`/api/tasks/${task.id}/files`, { poll: live ? POLL.slow : POLL.never, enabled: started, scope: runScope(task) });
  const env = Object.entries(task.env);
  const inputs = Object.entries(task.inputs);
  return (
    <Stack gap="md">
      <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
        <Fact label="State" value={<Group gap="xs"><TaskChip task={task} />{mayChange && <CancelTask task={task} />}</Group>} />
        <Fact label="Machine" value={machineOf(task)} />
        {task.node !== null && <Fact label="Node" value={task.node} />}
        {task.slurmReason !== null && <Fact label="Why it waits" value={REASONS[task.slurmReason] ? `${REASONS[task.slurmReason]} (${task.slurmReason})` : task.slurmReason} />}
        <Fact label="Attempt" value={task.attempt} />
        <Fact label="Exit code" value={task.exitCode ?? "none"} />
        <Fact label="Declared" value={resources(task)} />
        {task.bookedMemoryMb !== null && <Fact label="Memory booked" value={size(task.bookedMemoryMb)} />}
        {task.askMinutes !== null && <Fact label="Time limit set by agent" value={duration(task.askMinutes * 60_000)} />}
        <Fact label="Peak memory" value={task.peakMemoryMb == null ? "not measured" : size(task.peakMemoryMb)} />
        <Fact label="Started" value={when(task.startedAt) || (task.slurmStartsAt === null ? "not yet" : `not yet; expected ${by(task.slurmStartsAt)}`)} />
        <Fact label="Finished" value={when(task.finishedAt) || "not yet"} />
      </SimpleGrid>
      <div>
        <Title order={5} mb={4}>Command</Title>
        <CopyBlock value={task.command} label="Copy command" />
      </div>
      {task.state === "failed" && task.exitCode === null && (
        <div>
          <Title order={5} mb={4}>Why it failed</Title>
          <Text size="sm" style={{ overflowWrap: "anywhere" }}>It did not run: {task.errorLine}.</Text>
        </div>
      )}
      <TaskHistory task={task} />
      <Kept name="stderr" bytes={task.stderrBytes} start={task.stderrHead} end={task.stderrTail} />
      <Kept name="stdout" bytes={task.stdoutBytes} end={task.stdoutTail} />
      {env.length > 0 && (
        <div>
          <Title order={5} mb={4}>Environment</Title>
          <Code block className="mono mono-block">{env.map(([key, value]) => `${key}=${value}`).join("\n")}</Code>
        </div>
      )}
      {inputs.length > 0 && (
        <div>
          <Title order={5} mb={4}>Input files</Title>
          <Text size="xs" c="dimmed" mb={4}>By their names in the task's directory, where Slaim puts them: their paths among the job's inputs.</Text>
          <Code block className="mono mono-block">{inputs.map(([name, path]) => `${name}: ${path}`).join("\n")}</Code>
        </div>
      )}
      {started ? (
        <>
          {files.data
            ?.filter((f) => (f.path === "stdout" || f.path === "stderr") && f.size > 0)
            .map((f) => <Preview key={f.path} task={task} file={f} live={live} />)}
          <div>
            <Group justify="space-between" mb={4}>
              <Title order={5}>Output files</Title>
              {!!files.data?.length && <DownloadButton path={`/api/tasks/${task.id}/archive`} filename={`task-${task.id}.tar.gz`}>All (.tar.gz)</DownloadButton>}
            </Group>
            <FileList files={files.data} error={files.error} updatedAt={files.dataUpdatedAt} base={`/api/tasks/${task.id}/files`} empty="The task has written no files." />
          </div>
        </>
      ) : (
        <Text size="sm" c="dimmed">No output for the current attempt yet: it has not started on a machine.</Text>
      )}
    </Stack>
  );
}

/**
 * One task: its facts, what happened to it, its stdout and stderr, and its output files.
 * An address can name a task of any job; it can be cancelled here only if it
 * is one of the job `cancelFor` (null: none).
 */
export function TaskModal({ taskId, cancelFor, onClose }: { taskId: number; cancelFor: number | null; onClose: () => void }) {
  const narrow = useIsNarrow();
  const task = useApiQuery<Task>(`/api/tasks/${taskId}`);
  return (
    <Modal opened onClose={onClose} stackId="task" title={`Task #${taskId}`} size="xl" fullScreen={narrow}>
      <QueryError error={task.error} updatedAt={task.dataUpdatedAt} />
      {task.data ? <Details task={task.data} mayChange={task.data.jobId === cancelFor} /> : !task.error && <Text size="sm" c="dimmed">Loading…</Text>}
    </Modal>
  );
}
