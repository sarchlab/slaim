import { Alert, Button, Group, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { api } from "../api/client.ts";
import { useAction, useApiQuery } from "../api/hooks.ts";
import type { JoinInfo, SlurmCluster } from "../api/types.ts";
import { confirmDestructive } from "./confirm.tsx";
import { QueryError } from "./bits.tsx";
import { MACHINE_CHANGED, machinePath } from "./machine.tsx";

export const CLUSTERS = "/api/admin/clusters";
export interface ClusterList {
  clusters: (SlurmCluster & { partitions: string[] })[];
  ungrouped: { name: string; login: string; workDir: string; jumpHost: SlurmCluster["jumpHost"] }[];
}

const address = (at: { host: string; port: number | null }) => `${at.host}:${at.port ?? 22}`;
const via = (jump: SlurmCluster["jumpHost"]) => jump ? ` via ${jump.user}@${address(jump)}` : "";

export function Ungrouped({ rows }: { rows: ClusterList["ungrouped"] }) {
  if (!rows.length) return null;
  return (
    <Alert color="orange" title="Review ungrouped Slurm partitions">
      These registrations still use their original settings. Compare work directories and jump hosts before sharing storage.
      {rows.map((m) => <div key={m.name}><Link href={machinePath(m.name)}>{m.name}</Link> · {m.login}{via(m.jumpHost)} · {m.workDir}</div>)}
    </Alert>
  );
}

/** Login details stay fixed for the lifetime of a cluster. File routing can change when idle. */
function ClusterForm({ cluster: current, done }: { cluster?: SlurmCluster; done: (cluster: SlurmCluster) => void }) {
  // Compare against what the admin opened, even if polling brings in
  // another admin's changes while this form is being edited.
  const [cluster] = useState(current);
  const join = useApiQuery<JoinInfo>("/api/admin/join", { enabled: !cluster });
  const [form, set] = useState({
    name: "", host: "", port: "", jumpHost: "", workDir: "",
    transferHost: cluster?.transfer?.host ?? "", transferPort: String(cluster?.transfer?.port ?? ""), limit: String(cluster?.transferLimit ?? 3),
  });
  const field = (key: keyof typeof form, label: string, placeholder = "", numeric = false) => (
    <TextInput label={label} placeholder={placeholder} autoCapitalize="none" value={form[key]}
      type={numeric ? "number" : "text"} min={numeric ? 1 : undefined} max={numeric ? (key === "limit" ? 1024 : 65535) : undefined}
      onChange={(e) => set({ ...form, [key]: e.currentTarget.value })} />
  );
  const save = useAction({
    run: () => {
      const policy = {
        transfer: form.transferHost.trim() ? { host: form.transferHost.trim(), port: Number(form.transferPort) || null } : null,
        transferLimit: Number(form.limit),
      };
      if (cluster) {
        const endpointChanged = cluster.transfer?.host !== policy.transfer?.host || cluster.transfer?.port !== policy.transfer?.port;
        return api<SlurmCluster>("PUT", `${CLUSTERS}/${encodeURIComponent(cluster.name)}/transfers?registration=${encodeURIComponent(cluster.registration)}`, {
          ...(endpointChanged && { transfer: policy.transfer }),
          ...(cluster.transferLimit !== policy.transferLimit && { transferLimit: policy.transferLimit }),
        });
      }
      return api<SlurmCluster>("POST", CLUSTERS, {
        name: form.name.trim(), host: form.host.trim(), port: Number(form.port) || null,
        workDir: form.workDir.trim() || undefined, jumpHost: form.jumpHost.trim() || undefined, ...policy,
      });
    },
    success: (c) => cluster ? `Transfer settings saved for ${c.name}.` : `${c.name} added`,
    invalidates: [CLUSTERS, "/api/slurm", "/api/admin/audit", "/api/admin/machines", ...MACHINE_CHANGED],
  });
  return (
    <form onSubmit={(e) => { e.preventDefault(); save.mutate(undefined, { onSuccess: done }); }}>
      <Stack gap="sm" align="flex-start">
        {!cluster && <>
          <Text size="sm">Users connect one account for all partitions. The login node, transfer host and compute nodes must share the work directory.</Text>
          <SimpleGrid cols={{ base: 1, xs: 3 }} spacing="sm" w="100%">
            {field("name", "Cluster name")}
            {field("host", "Login node")}
            {field("port", "Login port", "22", true)}
          </SimpleGrid>
          <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm" w="100%">
            {field("workDir", "Work directory", `${join.data?.workDir ?? "slaim"} or /scratch/{user}/slaim`)}
            {field("jumpHost", "Jump host (optional)", "[user@]host[:port]")}
          </SimpleGrid>
        </>}
        <Text size="sm">Leave the transfer host empty to use the login node. Uploads, downloads and archives share the transfer limit across all users and partitions.</Text>
        <SimpleGrid cols={{ base: 1, xs: 3 }} spacing="sm" w="100%">
          {field("transferHost", "File transfer host", "Login node")}
          {field("transferPort", "Transfer port", "22", true)}
          {field("limit", "Concurrent transfers", "3", true)}
        </SimpleGrid>
        {cluster && <Text size="sm">Limit changes apply immediately. Changing the transfer host or port requires all tasks and cancellations to finish, then Slaim checks every account again.</Text>}
        <Button type="submit" loading={save.isPending}
          disabled={(!cluster && (!form.name.trim() || !form.host.trim())) || (!form.transferHost.trim() && !!form.transferPort) || !form.limit}>
          {cluster ? "Save transfer settings" : "Create cluster"}
        </Button>
      </Stack>
    </form>
  );
}

export function SlurmClusters({ addPartition }: { addPartition: (cluster: SlurmCluster) => ReactNode }) {
  const list = useApiQuery<ClusterList>(CLUSTERS);
  const [open, setOpen] = useState<{ name: string; edit: boolean } | null>(null);
  const creating = open?.name === "" || list.data?.clusters.length === 0;
  const remove = useAction({
    run: (c: SlurmCluster) => api("DELETE", `${CLUSTERS}/${encodeURIComponent(c.name)}?registration=${encodeURIComponent(c.registration)}`),
    success: (_, c) => `Removed ${c.name}`,
    invalidates: [CLUSTERS, "/api/slurm", "/api/admin/audit"],
  });
  const confirmRemoval = (c: SlurmCluster) => confirmDestructive({
    title: `Remove cluster ${c.name}?`,
    message: "This removes the shared settings and all users’ account connections for this cluster. Remote files and job history stay in place.",
    confirmLabel: "Remove",
    onConfirm: () => remove.mutate(c, { onSuccess: () => setOpen(null) }),
  });
  return (
    <Stack gap="md" align="stretch">
      <QueryError error={list.error} updatedAt={list.dataUpdatedAt} />
      {list.data?.clusters.map((c) => (
        <Stack gap="xs" key={c.registration}>
          <Group justify="space-between">
            <Text fw={600}>{c.name}</Text>
            <Group gap="xs">
              {!c.partitions.length && (
                <Button size="compact-sm" color="red" variant="subtle" onClick={() => confirmRemoval(c)}
                  loading={remove.isPending && remove.variables.registration === c.registration}>Remove cluster</Button>
              )}
              <Button size="compact-sm" variant="default" onClick={() => setOpen({ name: c.name, edit: true })}>Transfer settings</Button>
              <Button size="compact-sm" onClick={() => setOpen({ name: c.name, edit: false })}>New partition</Button>
            </Group>
          </Group>
          <Text size="sm">Login {address(c)}{via(c.jumpHost)} · Files {address(c.transfer ?? c)} · {c.workDir} · Transfer limit {c.transferLimit}</Text>
          <Group gap="xs">
            <Text size="sm" c="dimmed">{c.partitions.length ? "Partitions" : "No partitions yet"}</Text>
            {c.partitions.map((name) => <Link key={name} href={machinePath(name)}>{name}</Link>)}
          </Group>
          {open?.name === c.name && (open.edit
            ? <ClusterForm key={c.registration} cluster={c} done={() => setOpen(null)} />
            : addPartition(c))}
        </Stack>
      ))}
      {creating ? <ClusterForm done={(c) => setOpen({ name: c.name, edit: false })} />
        : <Button variant="default" style={{ alignSelf: "start" }} onClick={() => setOpen({ name: "", edit: true })}>New cluster</Button>}
    </Stack>
  );
}
