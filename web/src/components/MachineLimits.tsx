/** How much slaim may use of a machine at most: said, and changed by admins. */
import { Button, Modal, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import type { Machine } from "../api/types.ts";
import { cores, memory, plural } from "../format.ts";
import { MACHINE_CHANGED } from "./machine.tsx";

const amounts = (ofCores: number | null, ofMemoryMb: number | null, ofGpus: number | null): string | null =>
  [
    ofCores !== null && `${cores(ofCores)} ${ofCores === 1 ? "core" : "cores"}`,
    ofMemoryMb !== null && `${memory(ofMemoryMb)} memory`,
    ofGpus !== null && plural(ofGpus, "GPU"),
  ].filter(Boolean).join(", ") || null;

/** What a machine has in all; null if that is not known yet. */
export const sizeText = (m: Machine): string | null => amounts(m.cores, m.memoryMb, m.gpus || null);

/** Its limits; null if there are none, so that slaim may use all of it. */
export const limitText = (m: Machine): string | null => amounts(m.capCores, m.capMemoryMb, m.capGpus);

/** The limits as an admin enters them; an empty field sets no limit. */
export const NO_LIMITS = { capCores: "", capMemoryGb: "", capGpus: "" };
export type LimitsForm = typeof NO_LIMITS;

/** The fields for these. A partition's GPUs are not used, and its cores must be given. */
export function LimitFields({ slurm, form, onChange }: { slurm: boolean; form: LimitsForm; onChange: (change: Partial<LimitsForm>) => void }) {
  const field = (key: keyof LimitsForm, label: string, placeholder = "all") => (
    <TextInput label={label} placeholder={placeholder} value={form[key]} inputMode="decimal" onChange={(e) => onChange({ [key]: e.currentTarget.value })} />
  );
  return (
    <>
      {field("capCores", "Max cores", slurm ? "" : "all")}
      {field("capMemoryGb", "Max memory (GB)")}
      {!slurm && field("capGpus", "Max GPUs")}
    </>
  );
}

/** What was entered there, as the server takes it; what is left empty is not set. Text that is no number is for the server to refuse. */
export function limitsOf({ capCores, capMemoryGb, capGpus }: LimitsForm) {
  const number = (text: string, factor = 1) => (!text.trim() ? undefined : Number.isFinite(Number(text)) ? Number(text) * factor : text);
  return { capCores: number(capCores), capMemoryMb: number(capMemoryGb, 1024), capGpus: number(capGpus) };
}

/** Changes the limits of a machine. */
function Limits({ machine: m, onClose }: { machine: Machine; onClose: () => void }) {
  const shown = (n: number | null) => (n === null ? "" : String(n));
  const [form, setForm] = useState({ capCores: shown(m.capCores), capMemoryGb: shown(m.capMemoryMb && m.capMemoryMb / 1024), capGpus: shown(m.capGpus) });
  const save = useAction({
    run: () => {
      const { capCores = null, capMemoryMb = null, capGpus = null } = limitsOf(form);
      return api<Machine>("PUT", `/api/admin/machines/${m.name}/limits`, { capCores, capMemoryMb, capGpus });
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

/** For admins: opens the form that changes a machine's limits. */
export function ChangeLimits({ machine: m }: { machine: Machine }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {open && <Limits machine={m} onClose={() => setOpen(false)} />}
      <Button variant="default" size="compact-xs" onClick={() => setOpen(true)} aria-label={`Change the limits of ${m.name}`}>Change</Button>
    </>
  );
}
