import { Button, Group, NativeSelect, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import { api } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { NewToken, Token, User } from "../api/types.ts";
import { CopyBlock, Notice, Page, Section } from "../components/bits.tsx";
import { confirmDestructive } from "../components/confirm.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { SlurmAccounts } from "../components/SlurmAccounts.tsx";
import { TaskSources } from "../components/TaskSources.tsx";
import { when } from "../format.ts";

const TOKENS = "/api/tokens";

export function Account({ me, onLogout }: { me: User; onLogout: () => void }) {
  const tokens = useApiQuery<Token[]>(TOKENS, { poll: POLL.slow });
  const [name, setName] = useState("");
  const [kind, setKind] = useState("api");
  const [created, setCreated] = useState<string | null>(null);

  const create = useAction({
    run: (tokenName: string) => api<NewToken>("POST", TOKENS, { name: tokenName, kind }),
    success: "Token created",
    invalidates: [TOKENS],
  });
  const revoke = useAction({
    run: (token: Token) => api("DELETE", `${TOKENS}/${token.id}`),
    success: (_, token) => `Token "${token.name}" revoked`,
    invalidates: [TOKENS],
  });

  const submit = () =>
    create.mutate(name.trim(), {
      onSuccess: ({ token }) => {
        setCreated(token);
        setName("");
      },
    });

  return (
    <Page title="Account" actions={<Button variant="default" onClick={onLogout}>Log out</Button>}>
      <Text size="sm">
        Logged in as <b>{me.login}</b>{me.isAdmin ? " (admin)" : ""}.
      </Text>
      <Section title="API tokens" hint="Use an upload-only token for CI. It can check and upload your artifacts, but cannot submit jobs. Tokens are shown once.">
        <form onSubmit={(e) => (e.preventDefault(), submit())}>
          <Group gap="xs" align="flex-end">
            <TextInput style={{ flex: 1 }} miw={180} label="Token name" placeholder="e.g. my agent" value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={100} />
            <NativeSelect label="Access" value={kind} onChange={(e) => setKind(e.currentTarget.value)} data={[
              { value: "api", label: "Full account" },
              { value: "upload", label: "Artifact upload only" },
            ]} />
            <Button type="submit" disabled={!name.trim()} loading={create.isPending}>Create token</Button>
          </Group>
        </form>
        {created && (
          <Notice tone="warning" title="Copy the token now. It will not be shown again." onClose={() => setCreated(null)}>
            <CopyBlock value={created} label="Copy token" />
          </Notice>
        )}
        <DataTable
          rows={tokens.data}
          error={tokens.error} updatedAt={tokens.dataUpdatedAt}
          rowKey={(t) => t.id}
          empty="No tokens."
          columns={[
            { header: "Name", title: true, cell: (t) => t.name },
            { header: "Kind", cell: (t) => (t.kind === "session" ? "Website login" : t.kind === "upload" ? "Artifact upload only" : "Full account") },
            { header: "Created", nowrap: true, cell: (t) => when(t.createdAt) },
            { header: "Last used", nowrap: true, cell: (t) => when(t.lastUsedAt) || "never" },
            {
              header: "",
              cell: (t) => (
                <Button
                  variant="default"
                  size="xs"
                  onClick={() =>
                    confirmDestructive({
                      title: "Revoke token",
                      message: `Whatever uses the token "${t.name}" stops working. If it is this browser's login, you are logged out.`,
                      confirmLabel: "Revoke",
                      onConfirm: () => revoke.mutate(t),
                    })
                  }
                >
                  Revoke
                </Button>
              ),
            },
          ]}
        />
      </Section>
      <SlurmAccounts />
      <TaskSources />
    </Page>
  );
}
