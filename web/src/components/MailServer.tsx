/** The server that slaim sends mail through, as an admin sets it up. */
import { Button, Group, NumberInput, PasswordInput, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import type { Settings } from "../api/types.ts";
import { ago } from "../format.ts";
import { Notice, StateChip } from "./bits.tsx";
import { confirmDestructive } from "./confirm.tsx";

const MAIL = "/api/admin/settings/mail";
type Saved = Settings["mail"];

/** All of it together, as the server takes it only whole. */
function ServerForm({ saved, changes, onClose }: { saved: Saved; changes: string[]; onClose: (() => void) | null }) {
  const [form, setForm] = useState({ host: saved.host ?? "", port: saved.port as number | string, username: saved.username ?? "", password: "", from: saved.from ?? "" });
  const set = (change: Partial<typeof form>) => setForm({ ...form, ...change });
  const host = form.host.trim();
  const username = form.username.trim();
  const keeps = saved.hasPassword && host === saved.host && username !== "";
  const save = useAction({
    run: () => api<Settings>("PUT", MAIL, {
      host, port: Number(form.port), from: form.from.trim(), username: username || null,
      // Without a username there is none, and an empty field keeps the one there is.
      ...(username === "" ? { password: null } : form.password ? { password: form.password } : {}),
    }),
    success: "Mail server saved",
    invalidates: changes,
    onError: () => true, // shown below, next to what was not saved
  });
  return (
    <form aria-label="Mail server" style={{ width: "100%" }} onSubmit={(e) => (e.preventDefault(), save.mutate(undefined, { onSuccess: () => onClose?.() }))}>
      <Stack gap="sm" align="flex-start">
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm" w="100%">
          <TextInput label="Server" placeholder="smtp.example.com" value={form.host} autoCapitalize="none" autoCorrect="off" onChange={(e) => set({ host: e.currentTarget.value })} />
          <NumberInput label="Port" description="Encrypted from the start on 465, else with STARTTLS, which only a server without a login may lack." inputWrapperOrder={["label", "input", "description"]} value={form.port} min={1} max={65535} allowDecimal={false} hideControls onChange={(port) => set({ port })} />
          <TextInput label="Username" placeholder="none" value={form.username} autoCapitalize="none" autoCorrect="off" autoComplete="off" onChange={(e) => set({ username: e.currentTarget.value })} />
          <PasswordInput label="Password" placeholder={keeps ? "leave empty to keep the current one" : "often a key made for SMTP"} value={form.password} autoComplete="new-password" onChange={(e) => set({ password: e.currentTarget.value })} />
          <TextInput label="Sender address" placeholder="slaim@example.com" value={form.from} type="email" autoCapitalize="none" autoCorrect="off" onChange={(e) => set({ from: e.currentTarget.value })} />
        </SimpleGrid>
        {save.error && <Notice tone="bad" title="Not saved">{save.error.message}</Notice>}
        <Group gap="xs">
          <Button type="submit" loading={save.isPending} disabled={!host || !form.from.trim() || !Number(form.port) || (username !== "" && !keeps && !form.password)}>Save</Button>
          {onClose && <Button variant="default" disabled={save.isPending} onClick={onClose}>Cancel</Button>}
        </Group>
      </Stack>
    </form>
  );
}

function TestMail({ changes }: { changes: string[] }) {
  const [to, setTo] = useState("");
  const test = useAction({
    run: (to: string) => api<{ ok: boolean; error?: string }>("POST", `${MAIL}/test`, { to }),
    success: ({ ok, error }, to) => (ok ? `The server took the mail to ${to}: see whether it arrives` : `The mail did not go out: ${error}`),
    invalidates: changes,
  });
  return (
    <form onSubmit={(e) => (e.preventDefault(), test.mutate(to.trim()))}>
      <Group gap="xs" align="flex-end">
        <TextInput label="Send a test mail to" placeholder="you@example.com" miw={240} value={to} type="email" autoCapitalize="none" autoCorrect="off" onChange={(e) => setTo(e.currentTarget.value)} />
        <Button type="submit" variant="default" disabled={!to.trim()} loading={test.isPending}>Send</Button>
      </Group>
    </form>
  );
}

/** `changes`: what is to be read again after a change. */
export function MailServer({ settings: { mail, mailStatus }, changes }: { settings: Settings; changes: string[] }) {
  const [editing, setEditing] = useState(false);
  const remove = useAction({
    run: () => api<Settings>("PUT", MAIL, { host: null, port: null, username: null, password: null, from: null }),
    success: "Slaim sends no more mail",
    invalidates: changes,
  });
  if (mail.host === undefined) return <ServerForm saved={mail} changes={changes} onClose={null} />;
  return (
    <Stack gap="sm" align="flex-start">
      <div style={{ overflowWrap: "anywhere" }}>
        <Group gap="sm">
          <Text fw={600}>{mail.host}:{mail.port}</Text>
          <StateChip
            state={mailStatus.error ? "error" : mailStatus.sentAt ? "connected" : "unprobed"}
            label={mailStatus.error ? "does not work" : mailStatus.sentAt ? "works" : "not tried lately"}
          />
        </Group>
        <Text size="sm" c="dimmed">From {mail.from}, {mail.username === undefined ? "without a login" : `as ${mail.username}`}{mailStatus.sentAt !== null && `. Last mail ${ago(mailStatus.sentAt)}`}</Text>
      </div>
      {mailStatus.error && <Notice tone="bad" title="The last mail did not go out">{mailStatus.error}</Notice>}
      {editing ? (
        <ServerForm saved={mail} changes={changes} onClose={() => setEditing(false)} />
      ) : (
        <>
          <TestMail changes={changes} />
          <Group gap="xs">
            <Button variant="default" size="sm" onClick={() => setEditing(true)}>Change</Button>
            <Button
              variant="default" size="sm" loading={remove.isPending}
              onClick={() =>
                confirmDestructive({
                  title: "Remove the mail server?",
                  message: "Slaim then sends no mail. The users' addresses stay, for when there is a server again.",
                  confirmLabel: "Remove",
                  onConfirm: () => remove.mutate(),
                })
              }
            >
              Remove
            </Button>
          </Group>
        </>
      )}
    </Stack>
  );
}
