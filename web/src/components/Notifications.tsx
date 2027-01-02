/** Where a user is told what happens, outside the website: a webhook of theirs, and mail if an admin has set up a server for it. */
import { Button, Group, Stack, Text, TextInput } from "@mantine/core";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { Notifications as Settings } from "../api/types.ts";
import { ago, count } from "../format.ts";
import { useQueryParams } from "../useQueryParams.ts";
import { CopyBlock, Notice, QueryError, Section, StateChip } from "./bits.tsx";

const NOTIFICATIONS = "/api/notifications";
const WEBHOOK = `${NOTIFICATIONS}/webhook`;
const MAIL = `${NOTIFICATIONS}/mail`;
const CHANGED = [NOTIFICATIONS];

interface AddressFormProps {
  label: string;
  placeholder: string;
  type: "url" | "email";
  submit: string;
  pending: boolean;
  /** Why what was entered was not taken. */
  error: Error | null;
  onSubmit: (address: string) => void;
  /** Absent if there is nothing to go back to. */
  onCancel: (() => void) | null;
}

function AddressForm({ label, placeholder, type, submit, pending, error, onSubmit, onCancel }: AddressFormProps) {
  const [address, setAddress] = useState("");
  return (
    <form style={{ width: "100%" }} onSubmit={(e) => (e.preventDefault(), onSubmit(address.trim()))}>
      <Stack gap="sm">
        <Group gap="xs" align="flex-end">
          <TextInput
            style={{ flex: 1 }} miw={220} label={label} placeholder={placeholder} value={address} type={type} autoCapitalize="none" autoCorrect="off"
            onChange={(e) => setAddress(e.currentTarget.value)}
          />
          <Button type="submit" loading={pending} disabled={!address.trim()}>{submit}</Button>
          {onCancel && <Button variant="default" disabled={pending} onClick={onCancel}>Cancel</Button>}
        </Group>
        {error && <Notice tone="bad" title="Not saved">{error.message}</Notice>}
      </Stack>
    </form>
  );
}

const Channel = ({ name, chip, what, children }: { name: string; chip: ReactNode; what: ReactNode; children: ReactNode }) => (
  <Stack gap="xs" align="flex-start" component="section" aria-label={name}>
    <div>
      <Group gap="sm">
        <Text fw={600}>{name}</Text>
        {chip}
      </Group>
      <Text size="sm" c="dimmed">{what}</Text>
    </div>
    {children}
  </Stack>
);

function Webhook({ hook }: { hook: Settings["webhook"] }) {
  const [editing, setEditing] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const save = useAction({
    run: (url: string) => api<Settings & { secret: string }>("PUT", WEBHOOK, { url }),
    success: "Webhook saved",
    invalidates: CHANGED,
    onError: () => true, // shown in the form
  });
  const test = useAction({
    run: () => api<{ ok: boolean; error?: string }>("POST", `${WEBHOOK}/test`),
    success: ({ ok }) => (ok ? "The webhook took the test" : "The webhook did not take the test: see why below"),
    invalidates: CHANGED,
  });
  const remove = useAction({ run: () => api("DELETE", WEBHOOK), success: "Webhook removed", invalidates: CHANGED });
  return (
    <Channel
      name="Webhook"
      chip={hook && <StateChip state={hook.error ? "error" : hook.deliveredAt ? "connected" : "unprobed"} label={hook.error ? "does not work" : hook.deliveredAt ? "works" : "not called yet"} />}
      what={<>Slaim calls an address of yours with every message of the policy agent, and when a job ends: <a href="/notifications.md" target="_blank" rel="noreferrer">what it sends</a>.</>}
    >
      {hook && (
        <Text size="sm" style={{ overflowWrap: "anywhere" }}>
          {hook.url}{" "}
          <span className="muted">{[hook.deliveredAt !== null && `last call taken ${ago(hook.deliveredAt)}`, hook.waiting > 0 && `${count(hook.waiting)} waiting`].filter(Boolean).join(", ")}</span>
        </Text>
      )}
      {hook?.error && <Notice tone="bad" title="It did not take the last call">{hook.error}</Notice>}
      {secret && (
        <Notice tone="warning" title="Copy the secret now. It will not be shown again." onClose={() => setSecret(null)}>
          <Text size="sm" mb={4}>With it your service can tell that a call comes from Slaim.</Text>
          <CopyBlock value={secret} label="Copy secret" />
        </Notice>
      )}
      {!hook || editing ? (
        <AddressForm
          label="Address" placeholder="https://example.com/slaim" type="url" submit="Save" pending={save.isPending} error={save.error}
          onSubmit={(url) => save.mutate(url, { onSuccess: (saved) => (setSecret(saved.secret), setEditing(false)) })}
          onCancel={hook && (() => (save.reset(), setEditing(false)))}
        />
      ) : (
        <Group gap="xs">
          <Button variant="default" size="sm" loading={test.isPending} onClick={() => test.mutate()}>Send a test</Button>
          <Button variant="default" size="sm" onClick={() => setEditing(true)}>Change webhook</Button>
          <Button variant="default" size="sm" loading={remove.isPending} onClick={() => remove.mutate(undefined, { onSuccess: () => setSecret(null) })}>Remove webhook</Button>
        </Group>
      )}
    </Channel>
  );
}

function Mail({ mail: { address, asked, error } }: { mail: NonNullable<Settings["mail"]> }) {
  const [editing, setEditing] = useState(false);
  const ask = useAction({
    run: (to: string) => api<Settings>("PUT", MAIL, { address: to }),
    success: ({ mail }) => `A link was sent to ${mail?.asked}`,
    invalidates: CHANGED,
    onError: () => true, // shown in the form
  });
  const remove = useAction({ run: () => api("DELETE", MAIL), success: "You get no more mail", invalidates: CHANGED });
  return (
    <Channel
      name="Mail"
      chip={address && <StateChip state={error ? "error" : "connected"} label={error ? "does not work" : "on"} />}
      what="When a question of the policy agent has waited 10 minutes for a reply, and when something needs you, e.g. a program that a machine lacks. Not for other messages."
    >
      {address && <Text size="sm" style={{ overflowWrap: "anywhere" }}>{address}</Text>}
      {error && <Notice tone="bad" title="The last mail did not go out">{error}</Notice>}
      {asked && <Notice title={`Open the link that was sent to ${asked}`}>It works for a day, where you are logged in to this website. Until then {address ? `mail goes to ${address}` : "no mail goes there"}.</Notice>}
      {(!address && !asked) || editing ? (
        <AddressForm
          label="Mail address" placeholder="you@example.com" type="email" submit="Send link" pending={ask.isPending} error={ask.error}
          onSubmit={(to) => ask.mutate(to, { onSuccess: () => setEditing(false) })}
          onCancel={address || asked ? () => (ask.reset(), setEditing(false)) : null}
        />
      ) : (
        <Group gap="xs">
          <Button variant="default" size="sm" onClick={() => setEditing(true)}>Change address</Button>
          <Button variant="default" size="sm" loading={remove.isPending} onClick={() => remove.mutate()}>Remove address</Button>
        </Group>
      )}
    </Channel>
  );
}

/** Takes the code out of the address of the page, to which the link in a mail leads, and gives it to slaim. */
function useConfirmation() {
  const [params, set] = useQueryParams();
  const code = params.get("confirm");
  const taken = useRef<string | null>(null);
  const confirm = useAction({
    run: (code: string) => api<Settings>("POST", `${MAIL}/confirm`, { code }),
    success: ({ mail }) => (mail?.address ? `Mail goes to ${mail.address} from now on` : "Your address is confirmed"),
    invalidates: CHANGED,
    onError: () => true, // shown on the page
  });
  useEffect(() => {
    if (!code || taken.current === code) return;
    taken.current = code;
    set({ confirm: null });
    confirm.mutate(code);
  });
  return confirm;
}

export function Notifications() {
  const settings = useApiQuery<Settings>(NOTIFICATIONS, { poll: POLL.slow });
  const confirm = useConfirmation();
  return (
    <Section title="Notifications" hint="How Slaim reaches you when you are not on this website.">
      <QueryError error={settings.error} updatedAt={settings.dataUpdatedAt} />
      {confirm.error && <Notice tone="bad" title="Your mail address is not confirmed" onClose={confirm.reset}>{confirm.error.message}</Notice>}
      {settings.data && (
        <div className="rule-list">
          <Webhook hook={settings.data.webhook} />
          {settings.data.mail && <Mail mail={settings.data.mail} />}
        </div>
      )}
    </Section>
  );
}
