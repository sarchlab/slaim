/** Users' own accounts on Slurm clusters. */
import { Button, Group, Loader, Stack, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import { Link } from "wouter";
import { api } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { SlurmView } from "../api/types.ts";
import { ago } from "../format.ts";
import { CopyBlock, QueryError, Section, StateChip } from "./bits.tsx";
import { confirmDestructive, offerForce } from "./confirm.tsx";
import { MACHINE_CHANGED, machinePath } from "./machine.tsx";

const SLURM = "/api/slurm";

/** Whether a user's tasks can start on a partition, and if not, why. */
export const AccessState = ({ error, checkedAt }: { error: string | null; checkedAt: number | null }) =>
  checkedAt === null ? (
    <StateChip state="unprobed" label="not checked yet" />
  ) : (
    <>
      <StateChip state={error === null ? "connected" : "error"} label={error === null ? "works" : "does not work"} /> <span className="muted">checked {ago(checkedAt)}</span>
      {error !== null && <div style={{ overflowWrap: "anywhere" }}>{error}</div>}
    </>
  );

type Cluster = SlurmView["clusters"][number];

/** What came of a check, for all partitions of the cluster. */
function outcome(view: SlurmView, address: string): string {
  const partitions = view.clusters.find((c) => c.address === address)?.partitions ?? [];
  const working = partitions.filter((p) => p.works).length;
  if (working === partitions.length) return `Your account at ${address} works`;
  return working === 0 ? `Your account at ${address} does not work yet: see why below` : `Your account at ${address} works on ${working} of ${partitions.length} partitions`;
}

/** The fields and buttons with which a user connects, checks, changes and removes their account on a cluster. */
function AccountForm({ cluster: { address, registration, username, account, partitions } }: { cluster: Cluster }) {
  const saved = { of: JSON.stringify([registration, username, account]), username: username ?? "", account: account ?? "" };
  const [form, setForm] = useState(saved);
  // Once another account is saved, here or elsewhere, what was entered for the last one must not be saved over it.
  if (form.of !== saved.of) setForm(saved);
  const path = `${SLURM}/${encodeURIComponent(address)}`;
  const query = (force = false) => {
    const params = new URLSearchParams();
    if (registration) params.set("registration", registration);
    if (force) params.set("force", "true");
    return params.size ? `?${params}` : "";
  };
  // The last is for an admin, who has all users' accounts below their own on a partition's page.
  const invalidates = [SLURM, ...MACHINE_CHANGED, "/api/admin/machines"];
  const said = (view: SlurmView) => outcome(view, address);
  const save = useAction({ run: () => api<SlurmView>("PUT", path + query(), { username: form.username.trim(), account: form.account.trim() || null }), success: said, invalidates });
  const check = useAction({ run: () => api<SlurmView>("POST", `${path}/check${query()}`), success: said, invalidates });
  const remove = useAction({
    run: ({ force }: { force: boolean }) => api<SlurmView>("DELETE", path + query(force)),
    success: `Your account at ${address} is no longer used`,
    invalidates,
    onError: (error, { force }) => !force && offerForce(error, { title: "Remove it all the same?", onlyIf: "the cluster is gone for good", onConfirm: () => remove.mutate({ force: true }) }),
  });
  return (
    <form onSubmit={(e) => (e.preventDefault(), save.mutate())}>
      <Group gap="xs" align="flex-end">
        <TextInput label="Username there" value={form.username} autoCapitalize="none" autoCorrect="off" onChange={(e) => setForm({ ...form, username: e.currentTarget.value })} />
        <TextInput label="Slurm account" placeholder="default" value={form.account} autoCapitalize="none" autoCorrect="off" onChange={(e) => setForm({ ...form, account: e.currentTarget.value })} />
        <Button type="submit" disabled={!form.username.trim()} loading={save.isPending}>{username === null ? "Connect" : "Save"}</Button>
        {username !== null && <Button variant="default" loading={check.isPending} onClick={() => check.mutate()}>Check again</Button>}
        {username !== null && (
          <Button
            variant="default"
            loading={remove.isPending}
            onClick={() =>
              confirmDestructive({
                title: `Remove your account at ${address}?`,
                // Without partitions, as an account outlives those of its cluster, no task can start there anyway.
                message: `${partitions.length ? `Your tasks can no longer start on any partition of this cluster (${partitions.map((p) => p.machine).join(", ")}), and the` : "The"} output of your tasks that ran there can no longer be fetched here. Your files there stay.`,
                confirmLabel: "Remove",
                onConfirm: () => remove.mutate({ force: false }),
              })
            }
          >
            Remove
          </Button>
        )}
      </Group>
    </form>
  );
}

/** A user's account on a cluster, with each of its partitions. */
const ClusterAccount = ({ cluster }: { cluster: Cluster }) => (
  <Stack gap="xs">
    <Text size="sm" fw={600}>{cluster.address}</Text>
    {cluster.login && <Text size="sm">Login {cluster.login}{cluster.transfer && ` · Files ${cluster.transfer}`}</Text>}
    <AccountForm cluster={cluster} />
    {cluster.partitions.map((p) => (
      <Text key={p.machine} size="sm" component="div">
        <Link href={machinePath(p.machine)}>{p.machine}</Link> <span className="muted">(partition {p.partition})</span> {cluster.username !== null && <AccessState {...p} />}
      </Text>
    ))}
  </Stack>
);

/** The key that a user puts there, once they have one. */
const YourKey = ({ publicKey }: { publicKey: string }) => (
  <div>
    <Text size="sm" mb={4}>Your key, the same for every cluster. Add this line to <code>~/.ssh/authorized_keys</code> for both login and file transfers, or where the cluster's site asks for SSH keys; then check again.</Text>
    <CopyBlock value={publicKey} label="Copy key" />
  </div>
);
const NoKeyYet = () => <Text size="sm" c="dimmed">Connect an account to get the key that lets Slaim log in to it.</Text>;

/** On the Account page: a user's accounts on all clusters; nothing while no partition is registered. */
export function SlurmAccounts() {
  const slurm = useApiQuery<SlurmView>(SLURM, { poll: POLL.slow });
  if (!slurm.error && !slurm.data?.clusters.length) return null;
  return (
    <Section title="Slurm clusters" hint="Your tasks run on a Slurm cluster under your own account there. Without one, they run on the other machines only. The Slurm account is what your jobs are charged to, if the cluster needs to be told.">
      <QueryError error={slurm.error} updatedAt={slurm.dataUpdatedAt} />
      {slurm.data?.publicKey && <YourKey publicKey={slurm.data.publicKey} />}
      {slurm.data?.clusters.map((c) => <ClusterAccount key={c.address} cluster={c} />)}
      {slurm.data && !slurm.data.publicKey && <NoKeyYet />}
    </Section>
  );
}

/** Whether the user's tasks can start on one partition, and the form: open from the start unless they can. */
function AccountHere({ cluster, partition, publicKey }: { cluster: Cluster; partition: Cluster["partitions"][number]; publicKey: string | null }) {
  const [open, setOpen] = useState(!partition.works);
  return (
    <>
      <Group gap="sm">
        <Text size="sm" component="div">
          {cluster.username === null ? <StateChip state="unprobed" label="not connected: your tasks cannot start here" /> : <><b style={{ marginRight: 6 }}>{cluster.username}</b> <AccessState {...partition} /></>}
        </Text>
        {!open && <Button variant="default" size="compact-xs" onClick={() => setOpen(true)}>Change</Button>}
      </Group>
      {open && <AccountForm cluster={cluster} />}
      {open && (publicKey ? <YourKey publicKey={publicKey} /> : <NoKeyYet />)}
    </>
  );
}

/** On the page of a partition, `machine`: the user's own account on its cluster. */
export function YourAccount({ machine }: { machine: string }) {
  const slurm = useApiQuery<SlurmView>(SLURM, { poll: POLL.slow });
  const cluster = slurm.data?.clusters.find((c) => c.partitions.some((p) => p.machine === machine));
  const others = cluster?.partitions.map((p) => p.machine).filter((name) => name !== machine);
  return (
    <Section
      title="Your account"
      hint={cluster && `Your tasks run here under your own account at ${cluster.address}. It is one account for all partitions of that cluster${others!.length ? `, so also for ${others!.join(", ")}` : ""}.`}
    >
      <QueryError error={slurm.error} updatedAt={slurm.dataUpdatedAt} />
      {cluster && <AccountHere key={cluster.address} cluster={cluster} partition={cluster.partitions.find((p) => p.machine === machine)!} publicKey={slurm.data!.publicKey} />}
      {/* A partition that was added just now is not in the list that was read before. */}
      {!cluster && !slurm.error && <Loader size="sm" aria-label="Loading" />}
    </Section>
  );
}
