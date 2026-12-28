/** Users' own accounts on Slurm clusters. */
import { Button, Group, Stack, Text, TextInput } from "@mantine/core";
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

function ClusterAccount({ cluster: { address, username, account, partitions } }: { cluster: Cluster }) {
  const saved = { of: JSON.stringify([username, account]), username: username ?? "", account: account ?? "" };
  const [form, setForm] = useState(saved);
  // Once another account is saved, here or elsewhere, what was entered for the last one must not be saved over it.
  if (form.of !== saved.of) setForm(saved);
  const path = `${SLURM}/${encodeURIComponent(address)}`;
  const invalidates = [SLURM, ...MACHINE_CHANGED];
  const said = (view: SlurmView) => outcome(view, address);
  const save = useAction({ run: () => api<SlurmView>("PUT", path, { username: form.username.trim(), account: form.account.trim() || null }), success: said, invalidates });
  const check = useAction({ run: () => api<SlurmView>("POST", `${path}/check`), success: said, invalidates });
  const remove = useAction({
    run: ({ force }: { force: boolean }) => api<SlurmView>("DELETE", `${path}${force ? "?force=true" : ""}`),
    success: `Your account at ${address} is no longer used`,
    invalidates,
    onError: (error, { force }) => !force && offerForce(error, { title: "Remove it all the same?", onlyIf: "the cluster is gone for good", onConfirm: () => remove.mutate({ force: true }) }),
  });
  return (
    <Stack gap="xs">
      <Text size="sm" fw={600}>{address}</Text>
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
                  message: "Your tasks can no longer start on this cluster, and the output of those that ran there can no longer be fetched here. Your files there stay.",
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
      {partitions.map((p) => (
        <Text key={p.machine} size="sm" component="div">
          <Link href={machinePath(p.machine)}>{p.machine}</Link> <span className="muted">(partition {p.partition})</span> {username !== null && <AccessState {...p} />}
        </Text>
      ))}
    </Stack>
  );
}

/** Where a user connects them; nothing while no partition is registered. */
export function SlurmAccounts() {
  const slurm = useApiQuery<SlurmView>(SLURM, { poll: POLL.slow });
  if (!slurm.error && !slurm.data?.clusters.length) return null;
  return (
    <Section title="Slurm clusters" hint="Your tasks run on a Slurm cluster under your own account there. Without one, they run on the other machines only. The Slurm account is what your jobs are charged to, if the cluster needs to be told.">
      <QueryError error={slurm.error} updatedAt={slurm.dataUpdatedAt} />
      {slurm.data?.publicKey && (
        <div>
          <Text size="sm" mb={4}>Your key. Add this line to <code>~/.ssh/authorized_keys</code> in your account on each cluster, or where the cluster's site asks for SSH keys; then check again.</Text>
          <CopyBlock value={slurm.data.publicKey} label="Copy key" />
        </div>
      )}
      {slurm.data?.clusters.map((c) => <ClusterAccount key={c.address} cluster={c} />)}
      {slurm.data && !slurm.data.publicKey && <Text size="sm" c="dimmed">Connect an account to get the key that lets slaim log in to it.</Text>}
    </Section>
  );
}
