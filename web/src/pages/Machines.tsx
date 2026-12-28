import { Button, Loader, NativeSelect, SegmentedControl, SimpleGrid, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { Fragment, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { api } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { JoinInfo, Machine, MachineHistory, MemoryGroup, User } from "../api/types.ts";
import { CopyBlock, Notice, Page, QueryError, Section, StateChip } from "../components/bits.tsx";
import { CapacityKey, CapacityPlot } from "../components/charts.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { chartsOf, currentUse, expectedStarts, MACHINE_CHANGED, MACHINES, machinePath, statusOf, useMachineHistory } from "../components/machine.tsx";
import { by, cores, count, memory, num, plural, size, sizeRange, type SizeRange } from "../format.ts";
import { useQueryParams } from "../useQueryParams.ts";

const ADMIN = "/api/admin/machines";

const BLANK = { name: "", host: "", port: "", sshUser: "", workDir: "", labels: "", capCores: "", capMemoryGb: "", capGpus: "", partition: "", jumpHost: "", setup: "", sbatchArgs: "" };
type Field = keyof typeof BLANK;
const optional = (text: string) => text.trim() || undefined;
const optionalNumber = (text: string) => (text.trim() ? Number(text) : undefined);

/** What is entered of a machine by hand, whether slaim runs the tasks there itself or gives them to Slurm. */
function useMachineForm(slurm: boolean) {
  const [form, setForm] = useState(BLANK);
  const add = useAction({
    run: () =>
      api<Machine>("POST", ADMIN, {
        name: form.name.trim(),
        host: optional(form.host),
        port: optionalNumber(form.port),
        sshUser: optional(form.sshUser),
        workDir: optional(form.workDir),
        labels: form.labels.split(",").map((l) => l.trim()).filter(Boolean),
        capCores: optionalNumber(form.capCores),
        capMemoryMb: form.capMemoryGb.trim() ? Number(form.capMemoryGb) * 1024 : undefined,
        capGpus: optionalNumber(form.capGpus),
        slurm: slurm ? { partition: form.partition.trim(), jumpHost: optional(form.jumpHost), setup: optional(form.setup), sbatchArgs: optional(form.sbatchArgs) } : undefined,
      }),
    success: (m) =>
      m.status === "ready" ? `${m.name} added and ready`
      : m.slurm && !m.error ? `${m.name} added. It is ready once a user has connected an account that works there`
      : `${m.name} added, but the probe failed: ${m.error ?? m.status}`,
    invalidates: MACHINE_CHANGED,
  });
  const field = (key: Field, label: string, placeholder = "", numeric = false) => (
    <TextInput
      label={label}
      placeholder={placeholder}
      value={form[key]}
      inputMode={numeric ? "decimal" : undefined}
      autoCapitalize="none"
      onChange={(e) => setForm({ ...form, [key]: e.currentTarget.value })}
    />
  );
  return { form, field, pending: add.isPending, submit: (e: React.FormEvent) => (e.preventDefault(), add.mutate(undefined, { onSuccess: () => setForm(BLANK) })) };
}

/** A partition of a Slurm cluster is known by its login node; the accounts are its users'. */
function AddPartition() {
  const join = useApiQuery<JoinInfo>("/api/admin/join", { poll: POLL.never });
  const { form, field, pending, submit } = useMachineForm(true);
  return (
    <>
      <Text size="sm">
        One partition of a Slurm cluster counts as one machine. slaim gives tasks to Slurm on its login node, each under the account of the user it belongs to: users connect theirs on the
        Account page. The work directory is in their homes, which the compute nodes must see too. Max cores is how much slaim hands to Slurm at a time, for all users together.
        The setup line makes Slurm's commands available there, and must end with status 0.
      </Text>
      <form onSubmit={submit}>
        <Stack gap="sm" align="flex-start">
          <SimpleGrid cols={{ base: 1, xs: 2, md: 4 }} spacing="sm" w="100%">
            {field("name", "Name")}
            {field("host", "Login node", "defaults to the name")}
            {field("port", "Port", "22", true)}
            {field("partition", "Partition")}
            {field("capCores", "Max cores", "", true)}
            {field("capMemoryGb", "Max memory (GB)", "all", true)}
            {field("workDir", "Work directory", join.data?.workDir)}
            {field("labels", "Labels", "comma separated")}
          </SimpleGrid>
          <SimpleGrid cols={{ base: 1, md: 3 }} spacing="sm" w="100%">
            {field("jumpHost", "Jump host, if the head cannot reach the login node", "[user@]host[:port]")}
            {field("setup", "Setup line for Slurm's commands", "e.g. . /etc/profile; module load slurm")}
            {field("sbatchArgs", "Further arguments for sbatch", "e.g. --qos=low")}
          </SimpleGrid>
          <Button type="submit" disabled={!form.name.trim() || !form.partition.trim() || !form.capCores.trim()} loading={pending}>Add partition</Button>
        </Stack>
      </form>
    </>
  );
}

function AddMachine() {
  const [kind, setKind] = useState("ssh");
  return (
    <Section title="Add a machine">
      <SegmentedControl
        aria-label="What to add" value={kind} onChange={setKind} style={{ alignSelf: "flex-start" }}
        data={[{ value: "ssh", label: "Machine over SSH" }, { value: "slurm", label: "Partition of a Slurm cluster" }]}
      />
      {kind === "slurm" ? <AddPartition /> : <AddOverSsh />}
    </Section>
  );
}

function AddOverSsh() {
  const join = useApiQuery<JoinInfo>("/api/admin/join", { poll: POLL.never });
  const { form, field, pending, submit } = useMachineForm(false);
  return (
    <>
      <Text size="sm">
        Run this on the new machine. It creates the <b>{join.data?.sshUser ?? "service"}</b> account, installs the head's SSH key and shows a link: open it on any device and
        approve, and the machine appears here. On macOS, turn on Remote Login first.
      </Text>
      {join.data && <CopyBlock value={join.data.command} label="Copy command" />}
      <details>
        <Text component="summary" size="sm" c="dimmed" style={{ cursor: "pointer" }}>Add it by hand, e.g. with labels or limits</Text>
        <Stack gap="sm" mt="xs">
          <Text size="sm">
            1. On the new machine, run this with sudo. It creates the <b>{join.data?.sshUser ?? "service"}</b> account and installs the head's SSH key (on macOS, also turn on Remote
            Login).
          </Text>
          {join.data && <CopyBlock value={join.data.accountCommand} label="Copy command for the account only" />}
          {join.data && (
            <details>
              <Text component="summary" size="sm" c="dimmed" style={{ cursor: "pointer" }}>Head's public key</Text>
              <Stack mt="xs"><CopyBlock value={join.data.publicKey} label="Copy key" /></Stack>
            </details>
          )}
          <Text size="sm">2. Register it. The head probes it over SSH; leave the limits empty to use the whole machine.</Text>
          <form onSubmit={submit}>
            <Stack gap="sm" align="flex-start">
              <SimpleGrid cols={{ base: 1, xs: 2, md: 4 }} spacing="sm" w="100%">
                {field("name", "Name")}
                {field("host", "Address", "defaults to the name")}
                {field("sshUser", "SSH user", join.data?.sshUser)}
                {field("workDir", "Work directory", join.data?.workDir)}
                {field("labels", "Labels", "comma separated")}
                {field("capCores", "Max cores", "all", true)}
                {field("capMemoryGb", "Max memory (GB)", "all", true)}
                {field("capGpus", "Max GPUs", "all", true)}
              </SimpleGrid>
              <Button type="submit" disabled={!form.name.trim()} loading={pending}>Add and probe</Button>
            </Stack>
          </form>
        </Stack>
      </details>
    </>
  );
}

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
        {state !== "ready" && <div>{m.slurm && state === "unprobed" && !m.error ? "waits for an account" : state}</div>}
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
    marks: <CapacityKey />,
    height: "full height is the capacity slaim may use",
    about: `Measured are the load (the 1-minute load average) and the memory in use, including processes other than slaim's.
      The policy agent puts tasks in each machine's queue; the machine starts them in their order as they fit, and a task that fits goes before one ahead of it that does not fit yet.
      A share of its memory is kept free: if less is free, one of slaim's tasks there is stopped and queued again.
      A draining machine starts nothing more from its queue, and its running tasks finish. A machine in the error state could not start a task; it is probed again every few minutes.`,
  },
  {
    title: "Slurm partitions",
    slurm: true,
    marks: <CapacityKey line="slaim's cores" area="those running; below, all cores taken" />,
    height: "full height is slaim's limit; below, the whole partition",
    about: `“Starts” is when Slurm expects to start a new small task of up to an hour; usually it is sooner.
      Tasks go to Slurm from the partition's queue, in its order as they fit, and none while it is draining.
      Slurm ends those that use more memory than was booked if the cluster enforces it.`,
  },
];

/** The tiles of machines of one kind, between what the marks on them are and how such machines work. */
const Tiles = ({ machines, history, marks, height, about }: { machines: Machine[]; history: MachineHistory | undefined; marks: ReactNode; height: string; about: string }) => (
  <div>
    <div className="keys" style={{ margin: "0 0 14px" }}>
      <span className="muted">Last {HOURS} hours</span>
      {marks}
      <span className="muted">{height}</span>
    </div>
    <div className="tiles">
      {machines.map((m) => <Tile key={m.id} machine={m} history={history} />)}
    </div>
    <p className="sub" style={{ marginTop: 18 }}>{about}</p>
  </div>
);

const STATUS_ORDER = ["unreachable", "error", "unprobed", "draining", "ready"];
const byName = (a: Machine, b: Machine) => a.name.localeCompare(b.name, undefined, { numeric: true });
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
        {shown?.length === 0 && <Text c="dimmed" size="sm">{q ? "No machine matches." : "No machines yet."}</Text>}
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

      {me.isAdmin && <AddMachine />}
    </Page>
  );
}
