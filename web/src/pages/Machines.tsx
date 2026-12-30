import { Button, Loader, NativeSelect, Text, TextInput, Tooltip } from "@mantine/core";
import { Fragment, type ReactNode } from "react";
import { Link } from "wouter";
import { POLL, useApiQuery } from "../api/hooks.ts";
import type { Machine, MachineHistory, MemoryGroup, User } from "../api/types.ts";
import { Notice, Page, QueryError, Section, StateChip } from "../components/bits.tsx";
import { CapacityKey, CapacityPlot } from "../components/charts.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { byName, chartsOf, currentUse, expectedStarts, MACHINES, machinePath, PartitionKey, statusOf, statusText, useMachineHistory } from "../components/machine.tsx";
import { by, cores, count, memory, num, plural, size, sizeRange, type SizeRange } from "../format.ts";
import { useQueryParams } from "../useQueryParams.ts";

/** Where admins add machines. */
const ADD_MACHINES = "/admin?tab=machines";

/** How far back a machine's tile looks. */
const HOURS = 6;

const describe = (m: Machine): string => {
  const now = currentUse(m);
  const starts = expectedStarts(m);
  return `${m.name}, ${statusOf(m)}: ` + [
    m.capacity.cores > 0 && `${cores(m.usedCores)} of ${cores(m.capacity.cores)} cores scheduled`,
    now.load1 !== null && `load ${num(now.load1)}`,
    m.capacity.memoryMb > 0 && `${memory(m.scheduledMemoryMb)} of ${memory(m.capacity.memoryMb)} memory scheduled`,
    now.memoryInUseMb !== null && `${memory(now.memoryInUseMb)} in use`,
    now.partition?.takenCores != null && `${count(now.partition.takenCores)} of all ${plural(m.cores ?? 0, "core")} of the partition taken`,
    plural(m.runningTasks, "running task") + (m.inSlurm?.waitingTasks ? ` (${count(m.inSlurm.waitingTasks)} waiting in Slurm)` : ""),
    m.queue && `${plural(m.queue.tasks, "task")} in its queue`,
    starts && `a new task of an hour starts ${by(starts.hour)}`,
  ].filter(Boolean).join(", ");
};

/** A machine at a glance: its state, and its charts over the last hours. Leads to its page. */
function Tile({ machine: m, history }: { machine: Machine; history: MachineHistory | undefined }) {
  const state = statusOf(m);
  const what = describe(m);
  const starts = expectedStarts(m);
  return (
    <Tooltip label={what} multiline maw={360} withinPortal openDelay={300}>
      <Link href={machinePath(m.name)} className="tile" aria-label={what}>
        <StateChip state={state} label={m.name} />
        {state !== "ready" && <div>{statusText(m)}</div>}
        {chartsOf(m, history, HOURS).map(({ caption, label, data }) => <Fragment key={label}>{caption}<CapacityPlot {...data} height={22} /></Fragment>)}
        {starts && <div className="starts">starts {by(starts.hour)}</div>}
      </Link>
    </Tooltip>
  );
}

/** The two kinds of machines: their charts mean different things. */
const KINDS = [
  {
    title: "Machines over SSH",
    slurm: false,
    marks: <><CapacityKey /><span className="muted">full height is the capacity Slaim may use</span></>,
    about: `Measured are the load (the 1-minute load average) and the memory in use, including processes other than Slaim's.
      The policy agent puts tasks in each machine's queue; the machine starts them in their order as they fit, and a task that fits goes before one ahead of it that does not fit yet.
      A share of its memory is kept free: if less is free, one of Slaim's tasks there is stopped and queued again.
      A draining machine starts nothing more from its queue, and its running tasks finish. A machine in the error state could not start a task; it is probed again every few minutes.`,
  },
  {
    title: "Slurm partitions",
    slurm: true,
    marks: <PartitionKey />,
    about: `“Starts” is when Slurm expects to start a new small task of up to an hour; usually it is sooner.
      Tasks go to Slurm from the partition's queue, in its order as they fit, and none while it is draining.
      Slurm ends those that use more memory than was booked if the cluster enforces it.`,
  },
];

/** The tiles of machines of one kind, between what the marks on them are and how such machines work. */
const Tiles = ({ machines, history, marks, about }: { machines: Machine[]; history: MachineHistory | undefined; marks: ReactNode; about: string }) => (
  <div>
    <div className="keys" style={{ margin: "0 0 14px" }}>
      <span className="muted">Last {HOURS} hours</span>
      {marks}
    </div>
    <div className="tiles">
      {machines.map((m) => <Tile key={m.id} machine={m} history={history} />)}
    </div>
    <p className="sub" style={{ marginTop: 18 }}>{about}</p>
  </div>
);

const STATUS_ORDER = ["unreachable", "error", "unprobed", "draining", "ready"];
const most = (of: (m: Machine) => number) => (a: Machine, b: Machine) => of(b) - of(a) || byName(a, b);

/** The orders of the tiles: by name, by status with what is out of service first, by the share of cores or memory scheduled, and by queue, largest first. */
const SORTS = [
  { value: "name", label: "Sort by name", compare: byName },
  { value: "status", label: "Sort by status", compare: most((m) => -STATUS_ORDER.indexOf(statusOf(m))) },
  { value: "cores", label: "Sort by cores", compare: most((m) => m.usedCores / (m.capacity.cores || 1)) },
  { value: "memory", label: "Sort by memory", compare: most((m) => m.scheduledMemoryMb / (m.capacity.memoryMb || 1)) },
  { value: "queue", label: "Sort by queue", compare: most((m) => m.queue?.tasks ?? 0) },
];

/** That tasks of a job use much more memory than they declared, or much less. */
export interface MemoryDifference {
  jobId: number;
  jobName: string;
  user: string;
  mismatch: "over" | "under";
  /** Those with a measured peak. */
  tasks: number;
  declaredMb: SizeRange;
  observedPeakMb: SizeRange;
  /** The most that is booked for any of them; null if none is in a machine's queue or runs. */
  scheduledMb: number | null;
}

/** The large differences, in the order given: one for all programs and declarations of a job that differ in the same direction. */
export function memoryDifferences(groups: MemoryGroup[]): MemoryDifference[] {
  const alike = new Map<string, MemoryGroup[]>();
  for (const g of groups) {
    const key = `${g.jobId}:${g.mismatch}`;
    if (g.mismatch) alike.set(key, [...(alike.get(key) ?? []), g]);
  }
  return [...alike.values()].map((all) => {
    const { jobId, jobName, user, mismatch } = all[0]!;
    const range = (key: "declaredMb" | "observedPeakMb"): SizeRange => ({ min: Math.min(...all.map((g) => g[key])), max: Math.max(...all.map((g) => g[key])) });
    const booked = all.flatMap((g) => g.scheduledMb ?? []);
    return {
      jobId, jobName, user, mismatch: mismatch!,
      tasks: all.reduce((n, g) => n + g.tasks, 0),
      declaredMb: range("declaredMb"),
      observedPeakMb: range("observedPeakMb"),
      scheduledMb: booked.length ? Math.max(...booked) : null,
    };
  });
}

export function Machines({ me }: { me: User }) {
  const machines = useApiQuery<Machine[]>(MACHINES);
  const history = useMachineHistory(HOURS);
  const memoryGroups = useApiQuery<MemoryGroup[]>("/api/memory", { poll: POLL.slow });
  const [params, setParams] = useQueryParams();
  const q = params.get("q") ?? "";
  const sort = SORTS.find((s) => s.value === params.get("sort")) ?? SORTS[0]!;
  const shown = machines.data?.filter((m) => !q || m.name.toLowerCase().includes(q.toLowerCase()) || m.labels.includes(q)).sort(sort.compare);
  // Without a partition there is only one kind, which needs no heading.
  const inSections = machines.data?.some((m) => m.slurm);
  const differences = memoryGroups.data && memoryDifferences(memoryGroups.data);

  return (
    <Page
      title="Machines"
      small={machines.data && `${count(machines.data.filter((m) => statusOf(m) === "ready").length)} of ${count(machines.data.length)} in service`}
    >
      <div>
        <div className="filters" style={{ marginTop: 0 }}>
          <TextInput
            aria-label="Filter machines"
            placeholder="Filter by name or label"
            style={{ flex: "1 1 140px", maxWidth: 240 }}
            defaultValue={q}
            key={q}
            onBlur={(e) => setParams({ q: e.currentTarget.value.trim() })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
          {q && <Button variant="subtle" size="compact-sm" onClick={() => setParams({ q: null })}>Show all</Button>}
          <NativeSelect aria-label="Sort by" w={156} data={SORTS.map(({ value, label }) => ({ value, label }))} value={sort.value} onChange={(e) => setParams({ sort: e.currentTarget.value === SORTS[0]!.value ? null : e.currentTarget.value })} />
        </div>
        <QueryError error={machines.error} updatedAt={machines.dataUpdatedAt} />
        {history.error && !machines.error && <Notice tone="warning" title="Could not load the history">{history.error.message}</Notice>}
        {!shown && !machines.error && <Loader size="sm" aria-label="Loading" />}
        {shown?.length === 0 && (
          <Text c="dimmed" size="sm">{q ? "No machine matches." : <>No machines yet.{me.isAdmin && <> <Link href={ADD_MACHINES}>Add one</Link></>}</>}</Text>
        )}
        {KINDS.map(({ title, slurm, ...legend }) => {
          const ofKind = shown?.filter((m) => !!m.slurm === slurm);
          if (!ofKind?.length) return null;
          const tiles = <Tiles key={title} machines={ofKind} history={history.data} {...legend} />;
          return inSections ? <Section key={title} title={title}>{tiles}</Section> : tiles;
        })}
      </div>

      {(!!differences?.length || memoryGroups.error) && (
        <Section title="Memory: declared and observed differ" hint="Jobs whose tasks use much more or much less memory than they declared. The policy agent decides how much is booked for each task: “Booked now” is the most it has booked for one of them that runs or is in a machine's queue.">
          <DataTable
            rows={differences}
            error={memoryGroups.error} updatedAt={memoryGroups.dataUpdatedAt}
            rowKey={(d) => `${d.jobId}:${d.mismatch}`}
            empty=""
            columns={[
              {
                header: "Job",
                title: true,
                ellipsis: "35%",
                cell: (d) => {
                  const title = `#${d.jobId} ${d.jobName}`.trim();
                  return <Link href={`/jobs/${d.jobId}`} title={title} className="clamp">{title}</Link>;
                },
              },
              { header: "User", cell: (d) => d.user },
              { header: "Tasks measured", align: "right", cell: (d) => count(d.tasks) },
              { header: "Declared", align: "right", nowrap: true, cell: (d) => sizeRange(d.declaredMb) },
              { header: "Observed peak", align: "right", nowrap: true, cell: (d) => sizeRange(d.observedPeakMb) },
              { header: "Booked now", align: "right", nowrap: true, cell: (d) => (d.scheduledMb === null ? "none" : size(d.scheduledMb)) },
              { header: "Difference", cell: (d) => <StateChip state={d.mismatch} /> },
            ]}
          />
        </Section>
      )}
    </Page>
  );
}
