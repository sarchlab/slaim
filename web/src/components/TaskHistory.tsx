import { Text, Title } from "@mantine/core";
import type { ReactNode } from "react";
import { Link } from "wouter";
import { POLL, useApiQuery } from "../api/hooks.ts";
import type { Task, TaskEvent } from "../api/types.ts";
import { duration, plural, size, when } from "../format.ts";
import { runPath } from "./agent.tsx";
import { QueryError } from "./bits.tsx";

/** How long it was expected to wait in Slurm, if that is known. */
const expected = ({ expectedWaitMs: ms }: TaskEvent): string => (ms === null ? "" : ms < 60_000 ? " (expected: at once)" : ` (expected: up to ${duration(ms)})`);

/** What happened, in plain words. */
function what(e: TaskEvent): string {
  switch (e.reason) {
    case "submitted": return "Submitted, into the global queue";
    case "enqueued": return `Put in the queue of ${e.machine}`;
    case "dequeued": return `Taken back from the queue of ${e.machine}, into the global queue`;
    case "machine_removed": return `Back in the global queue, as ${e.machine} was removed`;
    case "too_large": return `Back in the global queue, as ${e.machine} can no longer hold it`;
    case "access_lost": return `Back in the global queue, as its owner's account on the cluster of ${e.machine} does not work there`;
    case "handed_to_slurm": return `Handed to Slurm on ${e.machine}`;
    case "started": return e.waitedMs === null ? `Started on ${e.machine}` : `Slurm started it on ${e.node ?? e.machine}, after ${duration(e.waitedMs)}${expected(e)}`;
    case "start_not_sent": return `Back in the queue of ${e.machine}, which could no longer take it when the start was to be sent`;
    case "start_failed": return `Could not be started on ${e.machine}; back in the global queue`;
    case "low_memory": return `Stopped, as ${e.machine} ran short of memory; back in the global queue`;
    case "machine_lost": return `Lost, as ${e.machine} stopped answering; back in the global queue`;
    case "process_gone": return `Lost, as its process on ${e.machine} was gone; back in the global queue`;
    case "time_limit": return `Ended by Slurm on ${e.machine}, as its time was up; back in the global queue`;
    case "memory_limit": return `Ended by Slurm on ${e.machine}, as it used more memory than was booked for it; back in the global queue`;
    case "exited": return `Exited on ${e.machine} with code ${e.exitCode}`;
    case "input_missing": return `Failed without having run on ${e.machine}, as an input file was missing`;
    case "cancelled": return "Cancelled";
  }
}

/** The figures that were recorded with it: its own, then the machine's. */
const figures = (e: TaskEvent): string =>
  [
    e.reason === "handed_to_slurm" && e.askedMinutes !== null && `asked for ${duration(e.askedMinutes * 60_000)}`,
    e.ranMs !== null && `ran for ${duration(e.ranMs)}`,
    e.memoryMb !== null && `used ${size(e.memoryMb)} at that moment`,
    e.peakMemoryMb !== null && `used ${size(e.peakMemoryMb)} at most`,
    e.bookedMemoryMb !== null && `${size(e.bookedMemoryMb)} booked`,
    e.freeMemoryMb !== null && `${size(e.freeMemoryMb)} free on the machine when last measured`,
    e.runningTasks !== null && e.runningTasks > 1 && `${plural(e.runningTasks - 1, "other task")} of Slaim's there`,
  ].filter(Boolean).join(", ");

const Muted = ({ children }: { children: ReactNode }) => <Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>{children}</Text>;

/** All that happened to a task, oldest first: how it came to a machine, and why it left one. */
export function TaskHistory({ task }: { task: Task }) {
  // Polled itself, as a task can leave its state and come back to it between two looks at the task. Its end is its last entry.
  const history = useApiQuery<TaskEvent[]>(`/api/tasks/${task.id}/history`, { poll: task.finishedAt === null ? POLL.live : POLL.never, scope: [task.state] });
  const events = history.data;
  return (
    <div>
      <Title order={5} mb={4}>History</Title>
      <QueryError error={history.error} updatedAt={history.dataUpdatedAt} />
      {events && events[0]?.reason !== "submitted" && (
        <Muted>{events.length ? "What happened to it before this was not recorded." : "What happened to it was not recorded: it is from before Slaim kept this."}</Muted>
      )}
      {!!events?.length && (
        <ol className="history">
          {events.map((e) => (
            <li key={e.id}>
              <Text size="xs" c="dimmed">{when(e.at)}</Text>
              <Text size="sm">{what(e)}</Text>
              {figures(e) && <Muted>{figures(e)}</Muted>}
              {e.runId !== null && <Muted>By the policy agent, in <Link href={runPath(e.runId)}>run #{e.runId}</Link>: {e.agentReason}</Muted>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
