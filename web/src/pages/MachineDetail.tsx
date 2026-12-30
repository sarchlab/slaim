import { ActionIcon, Group, Menu, Modal, SimpleGrid, Stack, Text, TextInput, Button } from "@mantine/core";
import { IconDots } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { api } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { Machine, SlurmAccess, User } from "../api/types.ts";
import { Fact, Notice, Page, QueryError, Section, StateChip } from "../components/bits.tsx";
import { CapacityChart, CapacityKey } from "../components/charts.tsx";
import { confirmDestructive, offerForce } from "../components/confirm.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { chartsOf, currentUse, expectedStarts, LimitFields, limitsOf, MACHINE_CHANGED, MACHINES, PartitionKey, statusOf, useMachineHistory } from "../components/machine.tsx";
import { SegmentBar } from "../components/marks.tsx";
import { AccessState } from "../components/SlurmAccounts.tsx";
import { NoteEditor } from "../components/NoteEditor.tsx";
import { ago, by, cores, count, duration, memory, num, plural, size } from "../format.ts";
import { TONE_COLOR } from "../theme.ts";

const ADMIN = "/api/admin/machines";

/** Changes the account and the work directory slaim uses on a machine that is no partition. */
function SshSettings({ machine: m, onClose }: { machine: Machine; onClose: () => void }) {
  const [form, setForm] = useState({ sshUser: m.sshUser ?? "", workDir: m.workDir });
  const save = useAction({
    run: () => api<Machine>("POST", `${ADMIN}/${m.name}/ssh`, { sshUser: form.sshUser.trim(), workDir: form.workDir.trim() }),
    success: (saved) => (saved.status === "ready" ? `SSH settings of ${m.name} saved; the probe passed` : `SSH settings of ${m.name} saved, but the probe failed: ${saved.error ?? saved.status}`),
    invalidates: [...MACHINE_CHANGED, "/api/admin/audit"],
  });
  return (
    <Modal opened onClose={onClose} title={`SSH settings of ${m.name}`}>
      <form onSubmit={(e) => (e.preventDefault(), save.mutate(undefined, { onSuccess: onClose }))}>
        <Stack gap="sm" align="flex-start">
          <Text size="sm">
            Possible only while no task runs on the machine: drain it and wait until it is idle. The machine is probed with the new values. Files of earlier tasks stay under the old account
            and directory and can no longer be fetched here.
          </Text>
          <TextInput w="100%" label="SSH user" value={form.sshUser} autoCapitalize="none" onChange={(e) => setForm({ ...form, sshUser: e.currentTarget.value })} />
          <TextInput
            w="100%"
            label="Work directory"
            description="Relative to the SSH user's home."
            value={form.workDir}
            autoCapitalize="none"
            onChange={(e) => setForm({ ...form, workDir: e.currentTarget.value })}
          />
          <Button type="submit" loading={save.isPending} disabled={!form.sshUser.trim() || !form.workDir.trim()}>Save and probe</Button>
        </Stack>
      </form>
    </Modal>
  );
}

/** Changes how much slaim may use of a machine. */
function Limits({ machine: m, onClose }: { machine: Machine; onClose: () => void }) {
  const shown = (n: number | null) => (n === null ? "" : String(n));
  const [form, setForm] = useState({ capCores: shown(m.capCores), capMemoryGb: shown(m.capMemoryMb && m.capMemoryMb / 1024), capGpus: shown(m.capGpus) });
  const save = useAction({
    run: () => {
      const { capCores = null, capMemoryMb = null, capGpus = null } = limitsOf(form);
      return api<Machine>("PUT", `${ADMIN}/${m.name}/limits`, { capCores, capMemoryMb, capGpus });
    },
    success: `Limits of ${m.name} saved`,
    invalidates: [...MACHINE_CHANGED, "/api/admin/audit"],
  });
  return (
    <Modal opened onClose={onClose} title={`Limits of ${m.name}`}>
      <form onSubmit={(e) => (e.preventDefault(), save.mutate(undefined, { onSuccess: onClose }))}>
        <Stack gap="sm" align="flex-start">
          <Text size="sm">How much Slaim may use of it at most. If you lower a limit, running tasks go on.</Text>
          <SimpleGrid cols={2} spacing="sm" w="100%">
            <LimitFields slurm={m.slurm !== null} form={form} onChange={(change) => setForm({ ...form, ...change })} />
          </SimpleGrid>
          <Button type="submit" loading={save.isPending} disabled={m.slurm !== null && !form.capCores.trim()}>Save</Button>
        </Stack>
      </form>
    </Modal>
  );
}

/** What the policy agent and everybody should know about a machine, in plain words. */
const MachineNote = ({ machine: m, onClose }: { machine: Machine; onClose: () => void }) => (
  <NoteEditor
    title={`Note on ${m.name}`}
    intro="The policy agent keeps to it as it does to the global note, and every user sees it."
    note={m.note}
    path={`${ADMIN}/${m.name}/note`}
    success={`Note on ${m.name} saved`}
    invalidates={[MACHINES, "/api/admin/audit"]}
    placeholder="e.g. Only usable from 8 pm to 8 am"
    maxLength={4000}
    onClose={onClose}
  />
);

/** What an admin can do with a machine. */
function MachineActions({ machine: m }: { machine: Machine }) {
  const post = useAction({
    run: ({ action, body }: { action: "probe" | "drain"; body?: unknown; done: string }) => api<Machine>("POST", `${ADMIN}/${m.name}/${action}`, body),
    success: (_, { done }) => done,
    invalidates: MACHINE_CHANGED,
  });
  const remove = useAction({
    run: ({ force }: { force: boolean }) => api("DELETE", `${ADMIN}/${m.name}${force ? "?force=true" : ""}`),
    success: `${m.name} removed`,
    invalidates: MACHINE_CHANGED,
    onError: (error, { force }) => !force && offerForce(error, { title: `Force remove ${m.name}?`, onlyIf: "the machine is gone for good", onConfirm: () => removeMachine(true) }),
  });
  const [, navigate] = useLocation();
  // Its page is gone with it, also for the back button.
  const removeMachine = (force: boolean) => remove.mutate({ force }, { onSuccess: () => navigate("/machines", { replace: true }) });
  const busy = post.isPending || remove.isPending;
  const [editingLimits, setEditingLimits] = useState(false);
  const [editingSsh, setEditingSsh] = useState(false);
  const [editingNote, setEditingNote] = useState(false);

  return (
    <>
      {editingLimits && <Limits machine={m} onClose={() => setEditingLimits(false)} />}
      {editingSsh && <SshSettings machine={m} onClose={() => setEditingSsh(false)} />}
      {editingNote && <MachineNote machine={m} onClose={() => setEditingNote(false)} />}
      <Menu position="bottom-end" withinPortal>
        <Menu.Target>
          <ActionIcon variant="default" size="lg" aria-label={`Actions for ${m.name}`} loading={busy}>
            <IconDots size={18} />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Label>{m.name}</Menu.Label>
          <Menu.Item onClick={() => post.mutate({ action: "probe", done: `${m.name} probed` })}>Probe</Menu.Item>
          <Menu.Item onClick={() => post.mutate({ action: "drain", body: { draining: !m.draining }, done: !m.draining ? `${m.name} is draining` : `${m.name} starts tasks again` })}>
            {m.draining ? "Undrain" : "Drain"}
          </Menu.Item>
          <Menu.Item onClick={() => setEditingNote(true)}>Note</Menu.Item>
          <Menu.Item onClick={() => setEditingLimits(true)}>Limits</Menu.Item>
          {!m.slurm && <Menu.Item onClick={() => setEditingSsh(true)}>SSH settings</Menu.Item>}
          <Menu.Divider />
          <Menu.Item
            onClick={() =>
              confirmDestructive({
                title: `Remove ${m.name}?`,
                message: "The machine leaves the cluster. A machine that is ready must be drained first, and its tasks must have finished.",
                confirmLabel: "Remove",
                onConfirm: () => removeMachine(false),
              })
            }
          >
            Remove
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
    </>
  );
}

/** The machine's queue: its pending tasks, the cores they declare, and how long the first has waited. */
function Queue({ machine: m }: { machine: Machine }) {
  if (!m.queue) return <span className="muted">empty</span>;
  return (
    <div>
      {plural(m.queue.tasks, "task")}{" "}
      <span className="muted">{cores(m.queue.cores)} {m.queue.cores === 1 ? "core" : "cores"}</span>
      <Text size="xs" c="dimmed">oldest waits {duration(Date.now() - m.queue.since)}</Text>
    </div>
  );
}

/**
 * What is scheduled against what slaim may use and, under it, what the
 * machine measured, each with a thin bar; a bar is full when its amount is
 * more than that. No measured line where there is no measurement.
 */
function Use({ scheduled, measured, measuredAs, total, format, warnWhenFull = false }: {
  scheduled: number;
  measured: number | null;
  /** What the measured amount is, written after it: "load", "in use". */
  measuredAs: string;
  total: number;
  format: (n: number) => string;
  warnWhenFull?: boolean;
}) {
  if (!total) return <span className="muted">none</span>;
  const color = warnWhenFull && scheduled / total >= 0.9 ? TONE_COLOR.bad : TONE_COLOR.active;
  return (
    <div style={{ maxWidth: 360 }}>
      <span>{format(scheduled)}</span> <span className="muted">/ {format(total)} scheduled</span>
      <SegmentBar segments={[{ value: scheduled, color, label: "scheduled", text: `${format(scheduled)} scheduled` }]} total={total} label={`${format(scheduled)} of ${format(total)} scheduled`} />
      {measured !== null && (
        <>
          <span>{format(measured)}</span> <span className="muted">{measuredAs}</span>
          <SegmentBar segments={[{ value: measured, color: TONE_COLOR.neutral, label: measuredAs, text: `${format(measured)} ${measuredAs}` }]} total={total} label={`${format(measured)} ${measuredAs}, of ${format(total)}`} />
        </>
      )}
    </div>
  );
}

/** How far back the charts look. */
const HOURS = 24;

/** The two charts: what was scheduled on the machine and what it measured over the last day, or how full a partition was. */
function History({ machine: m }: { machine: Machine }) {
  const history = useMachineHistory(HOURS, m.name);
  return (
    <Section title={`Last ${HOURS} hours`}>
      {history.error && <Notice tone="warning" title="Could not load the history">{history.error.message}</Notice>}
      <div className="keys" style={{ margin: 0 }}>{m.slurm ? <PartitionKey /> : <CapacityKey />}</div>
      <SimpleGrid cols={{ base: 1, md: 2 }} spacing="xl">
        {chartsOf(m, history.data, HOURS).map(({ data, label, format, read }) => <CapacityChart key={label} {...data} label={label} format={format} read={read} />)}
      </SimpleGrid>
    </Section>
  );
}

/** The account and the address at which slaim logs in; without the account if each user has their own there. */
const login = ({ user, host, port }: { user: string | null; host: string; port: number | null }) => `${user === null ? "" : `${user}@`}${host}${port ? `:${port}` : ""}`;

/** When Slurm expects to start a new task: one that asks for an hour, and one that asks for the longest time, if that makes a difference. */
function Starts({ starts: { hour, longest }, maxMinutes }: { starts: NonNullable<ReturnType<typeof expectedStarts>>; maxMinutes: number | null }) {
  const same = longest === null || by(longest) === by(hour);
  return (
    <>
      {by(hour)}{!same && ", for up to an hour"}
      {!same && <div>{by(longest)}, {maxMinutes === null ? "without a limit" : `for up to ${duration(maxMinutes * 60_000)}`}</div>}
      <Text size="xs" c="dimmed">Slurm's own reckoning; usually it is sooner, as other tasks end before their time is up.</Text>
    </>
  );
}

/** What there is to know of a partition besides: Slurm's own limits, and how slaim gets to it and gives it jobs. */
function PartitionFacts({ slurm: { partition, jumpHost, setup, sbatchArgs, size: slurmSize }, inSlurm: { accounts }, taken, starts }: {
  slurm: NonNullable<Machine["slurm"]>;
  inSlurm: NonNullable<Machine["inSlurm"]>;
  /** How many of its cores are, of how many; null if that is not known. */
  taken: { cores: number; of: number } | null;
  starts: ReturnType<typeof expectedStarts>;
}) {
  return (
    <>
      {jumpHost && <Fact label="Jump host" value={login(jumpHost)} />}
      <Fact label="Slurm partition" value={partition} />
      {slurmSize && (
        <>
          <Fact label="Nodes" value={count(slurmSize.nodes)} />
          {taken && (
            <Fact label="All cores taken" value={<>{count(taken.cores)} / {count(taken.of)}<Text size="xs" c="dimmed">with those of nodes that are reserved, down, or one user's as a whole</Text></>} />
          )}
          <Fact label="Largest nodes" value={slurmSize.largestNodes.map((n) => `${plural(n.cores, "core")}, ${memory(n.memoryMb)}`).join("; or ")} />
          <Fact label="Longest run" value={slurmSize.maxMinutes === null ? "no limit" : duration(slurmSize.maxMinutes * 60_000)} />
          {starts && <Fact label="Start of a new small task" value={<Starts starts={starts} maxMinutes={slurmSize.maxMinutes} />} />}
        </>
      )}
      <Fact label="Users who can use it" value={`${count(accounts.working)}${accounts.connected > accounts.working ? `, and ${count(accounts.connected - accounts.working)} whose account does not work there` : ""}`} />
      {setup && <Fact label="Setup line" value={<span className="mono">{setup}</span>} />}
      {sbatchArgs && <Fact label="Arguments for sbatch" value={<span className="mono">{sbatchArgs}</span>} />}
    </>
  );
}

/** For admins: whose tasks can start on a partition, and why not those of others. */
function Accounts({ machine: m }: { machine: Machine }) {
  const accounts = useApiQuery<SlurmAccess[]>(`${ADMIN}/${m.name}/accounts`, { poll: POLL.slow });
  return (
    <Section title="Accounts" hint="Users connect their own accounts on the Account page. One that does not work is tried again every few minutes; but if the compute nodes did not see a task's directory, only when its user checks again.">
      <DataTable
        rows={accounts.data}
        error={accounts.error} updatedAt={accounts.dataUpdatedAt}
        rowKey={(a) => a.user}
        empty="Nobody has connected an account."
        columns={[
          { header: "User", title: true, cell: (a) => a.user },
          { header: "Username there", cell: (a) => a.username },
          { header: "Slurm account", cell: (a) => a.account ?? <span className="muted">default</span> },
          { header: "State", cell: (a) => <AccessState {...a} /> },
        ]}
      />
    </Section>
  );
}

/** Everything about one machine, and what an admin can do with it. */
export function MachineDetail({ name, me }: { name: string; me: User }) {
  const machines = useApiQuery<Machine[]>(MACHINES);
  const m = machines.data?.find((x) => x.name === name);
  // Reached from anywhere in a long page of machines: this one starts at its top.
  useEffect(() => void window.scrollTo(0, 0), []);
  const now = m && currentUse(m);

  return (
    <Page
      title={name}
      small={<Link href="/machines">Machines</Link>}
      actions={m && <Group gap="sm"><StateChip state={statusOf(m)} />{me.isAdmin && <MachineActions machine={m} />}</Group>}
    >
      <QueryError error={machines.error} updatedAt={machines.dataUpdatedAt} />
      {!machines.data && !machines.error && <Text c="dimmed" size="sm">Loading…</Text>}
      {machines.data && !m && <Notice title="No such machine">There is no machine of this name now. It may have been removed.</Notice>}
      {m && now && (
        <>
          {m.error && <Notice tone="bad">{m.error}</Notice>}
          {m.inSlurm?.accounts.working === 0 && (
            <Notice title="It waits for an account that works">
              Slaim uses a Slurm cluster through its users' own accounts, and none works on this partition now. Connect yours on the <Link href="/account">Account page</Link>.
            </Notice>
          )}
          <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="md">
            <Fact
              label="Cores"
              value={<Use scheduled={m.usedCores} measured={now.partition ? m.usedCores - now.partition.waitingCores : now.load1} measuredAs={now.partition ? "running" : "load"} total={m.capacity.cores} format={num} />}
            />
            <Fact label="Memory" value={<Use scheduled={m.scheduledMemoryMb} measured={now.memoryInUseMb} measuredAs="in use" total={m.capacity.memoryMb} format={memory} warnWhenFull />} />
          </SimpleGrid>
          <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
            <Fact label="Running tasks" value={`${count(m.runningTasks)}${m.inSlurm?.waitingTasks ? `, ${count(m.inSlurm.waitingTasks)} of them waiting in Slurm` : ""}`} />
            <Fact label="Queue" value={<Queue machine={m} />} />
            {m.capacity.gpus > 0 && <Fact label="GPUs" value={`${count(m.usedGpus)} / ${count(m.capacity.gpus)} in use`} />}
            <Fact label="Free disk" value={m.freeDiskMb == null ? "not measured" : size(m.freeDiskMb)} />
            <Fact label="System" value={m.os ? `${m.os} ${m.arch}` : "not probed"} />
            <Fact label="Labels" value={m.labels.join(", ") || "none"} />
            <Fact label={m.slurm ? "Login node" : "Address"} value={login({ ...m, user: m.sshUser })} />
            {m.slurm && m.inSlurm && <PartitionFacts slurm={m.slurm} inSlurm={m.inSlurm} taken={now.partition?.takenCores == null ? null : { cores: now.partition.takenCores, of: m.cores! }} starts={expectedStarts(m)} />}
            <Fact label="Work directory" value={m.workDir.startsWith("/") ? m.workDir : `~/${m.workDir}`} />
            <Fact label="Last measured" value={ago(m.measuredAt) || "never"} />
          </SimpleGrid>
          {m.note && <Fact label="Note" value={<span style={{ whiteSpace: "pre-wrap" }}>{m.note}</span>} />}
          <History machine={m} />
          {m.slurm && me.isAdmin && <Accounts machine={m} />}
          {me.isAdmin && (
            <p className="sub">
              To remove the machine: drain it, wait for its tasks to finish, then remove it; tasks still in its queue go back to the global queue.
            </p>
          )}
        </>
      )}
    </Page>
  );
}
