/** The forms with which an admin adds a machine. */
import { Button, SegmentedControl, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import { api } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { JoinInfo, Machine, SlurmCluster } from "../api/types.ts";
import { CopyBlock, Section } from "./bits.tsx";
import { MACHINE_CHANGED } from "./machine.tsx";
import { CLUSTERS, SlurmClusters, Ungrouped, type ClusterList } from "./SlurmClusters.tsx";
import { LimitFields, limitsOf, NO_LIMITS } from "./MachineLimits.tsx";

const ADMIN = "/api/admin/machines";

const BLANK = { name: "", host: "", port: "", sshUser: "", workDir: "", labels: "", ...NO_LIMITS, partition: "", setup: "", sbatchArgs: "" };
type Field = keyof typeof BLANK;
const optional = (text: string) => text.trim() || undefined;
const optionalNumber = (text: string) => (text.trim() ? Number(text) : undefined);

/** What is entered of a machine by hand, whether slaim runs the tasks there itself or gives them to Slurm. */
function useMachineForm(cluster?: SlurmCluster) {
  const slurm = !!cluster;
  const [form, setForm] = useState(BLANK);
  const add = useAction({
    run: () =>
      api<Machine>("POST", cluster ? `${ADMIN}?registration=${encodeURIComponent(cluster.registration)}` : ADMIN, {
        name: form.name.trim(),
        host: optional(form.host),
        port: optionalNumber(form.port),
        sshUser: optional(form.sshUser),
        workDir: optional(form.workDir),
        labels: form.labels.split(",").map((l) => l.trim()).filter(Boolean),
        ...limitsOf(form),
        slurm: slurm ? { partition: form.partition.trim(), cluster: cluster?.name, setup: optional(form.setup), sbatchArgs: optional(form.sbatchArgs) } : undefined,
      }),
    success: (m) =>
      m.status === "ready" ? `${m.name} added and ready`
      : m.slurm && !m.error ? `${m.name} added. It is ready once a user has connected an account that works there`
      : `${m.name} added, but the probe failed: ${m.error ?? m.status}`,
    invalidates: [...MACHINE_CHANGED, CLUSTERS, "/api/slurm"],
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
  const limits = <LimitFields slurm={slurm} form={form} onChange={(change) => setForm({ ...form, ...change })} />;
  return { form, field, limits, pending: add.isPending, submit: (e: React.FormEvent) => (e.preventDefault(), add.mutate(undefined, { onSuccess: () => setForm(BLANK) })) };
}

/** Each partition owns its environment and capacity, even when Slurm calls two by the same name. */
function AddPartition({ cluster }: { cluster: SlurmCluster }) {
  const { form, field, limits, pending, submit } = useMachineForm(cluster);
  return (
    <>
      <Text size="sm">
        Add a partition to <b>{cluster.name}</b>. Give each environment a unique machine name in Slaim.
        Max cores applies to all users together. The setup line must make Slurm's commands available and exit successfully.
      </Text>
      <form onSubmit={submit}>
        <Stack gap="sm" align="flex-start">
          <SimpleGrid cols={{ base: 1, xs: 2, md: 4 }} spacing="sm" w="100%">
            {field("name", "Name")}
            {field("partition", "Partition")}
            {limits}
            {field("labels", "Labels", "comma separated")}
          </SimpleGrid>
          <SimpleGrid cols={{ base: 1, md: 2 }} spacing="sm" w="100%">
            {field("setup", "Setup line for Slurm's commands", "e.g. . /etc/profile; module load slurm")}
            {field("sbatchArgs", "Further arguments for sbatch", "e.g. --qos=low")}
          </SimpleGrid>
          <Button type="submit" disabled={!form.name.trim() || !form.partition.trim() || !form.capCores.trim()} loading={pending}>Add partition</Button>
        </Stack>
      </form>
    </>
  );
}

function AddOverSsh() {
  const join = useApiQuery<JoinInfo>("/api/admin/join", { poll: POLL.never });
  const { form, field, limits, pending, submit } = useMachineForm();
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
                {limits}
              </SimpleGrid>
              <Button type="submit" disabled={!form.name.trim()} loading={pending}>Add and probe</Button>
            </Stack>
          </form>
        </Stack>
      </details>
    </>
  );
}

/** The two ways to add one: a machine that slaim reaches over SSH, or a partition of a Slurm cluster. */
export function AddMachine() {
  const clusters = useApiQuery<ClusterList>(CLUSTERS);
  const [kind, setKind] = useState("ssh");
  return (
    <Section title="Add a machine">
      {clusters.data && <Ungrouped rows={clusters.data.ungrouped} />}
      <SegmentedControl
        aria-label="What to add" value={kind} onChange={setKind} style={{ alignSelf: "flex-start" }}
        data={[{ value: "ssh", label: "Machine over SSH" }, { value: "slurm", label: "Slurm clusters" }]}
      />
      {kind === "slurm" ? <SlurmClusters addPartition={(cluster) => <AddPartition cluster={cluster} />} /> : <AddOverSsh />}
    </Section>
  );
}
