import { Anchor, Autocomplete, Avatar, Button, Group, Stack, Text } from "@mantine/core";
import { useDebouncedValue } from "@mantine/hooks";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError } from "../api/client.ts";
import { errorMessage } from "../api/hooks.ts";
import type { User } from "../api/types.ts";

interface Found {
  login: string;
  avatar_url: string;
}

interface Profile extends Found {
  html_url: string;
  /** "User" | "Organization" | … */
  type: string;
  name: string | null;
  company: string | null;
  location: string | null;
}

/** As the server has it (GITHUB_LOGIN). */
const USERNAME = /^[A-Za-z0-9-]+$/;

/**
 * Asks GitHub's public API from the browser, without any login: Slaim's token
 * and address are not sent. GitHub then answers 10 searches a minute and 60
 * other questions an hour, so whatever needs an answer must do without one too.
 */
async function github<T>(path: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, { headers: { accept: "application/vnd.github+json" }, referrerPolicy: "no-referrer", signal });
  if (!res.ok) throw new ApiError(res.status, `GitHub answered ${res.status}`);
  return (await res.json()) as T;
}

const ASKED_ONCE = { retry: false, staleTime: 5 * 60_000 } as const;

const Face = ({ of, size }: { of: Found; size: number }) => <Avatar src={of.avatar_url} alt="" size={size} imageProps={{ referrerPolicy: "no-referrer" }} />;

/**
 * Adds a GitHub user by name. GitHub's users are offered while one types, and
 * who has the name is shown before the user can be added.
 */
export function AddUser({ users, onAdd }: { users: User[]; onAdd: (login: string, done: () => void) => void }) {
  const [text, setText] = useState("");
  const [picked, setPicked] = useState("");
  const typed = text.trim();
  const [settled] = useDebouncedValue(typed, 400);
  const valid = USERNAME.test(typed);
  const asking = valid && (typed === settled || typed === picked);

  const search = useQuery({
    queryKey: ["github search", typed],
    queryFn: ({ signal }) => github<{ items: Found[] }>(`/search/users?${new URLSearchParams({ q: `${typed} in:login type:user`, per_page: "6" })}`, signal),
    enabled: asking && typed !== picked,
    placeholderData: keepPreviousData,
    ...ASKED_ONCE,
  });
  const profile = useQuery({
    queryKey: ["github user", typed.toLowerCase()],
    queryFn: ({ signal }) => github<Profile>(`/users/${typed}`, signal),
    enabled: asking,
    ...ASKED_ONCE,
  });

  const found = (valid && search.data?.items) || [];
  const who = asking ? profile.data : undefined;
  const nobody = profile.error instanceof ApiError && profile.error.status === 404;
  const known = users.some((u) => u.login.toLowerCase() === typed.toLowerCase());
  // If GitHub cannot be asked, the name is added as it was typed.
  const ready = asking && !known && (who ? who.type === "User" : profile.isError && !nobody);

  const says = !typed
    ? null
    : !valid
      ? "A GitHub username has only letters, digits and hyphens."
      : known
        ? `${typed} is a user already.`
        : !asking || profile.isPending
          ? "Looking on GitHub…"
          : nobody
            ? "GitHub has no user of this name."
            : who && who.type !== "User"
              ? "On GitHub this is an organization, which cannot log in."
              : profile.isError
                ? `Who this is could not be looked up (${errorMessage(profile.error)}). The name can be added as typed.`
                : null;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onAdd(who?.login ?? typed, () => setText(""));
      }}
    >
      <Stack gap="xs">
        <Group gap="xs" align="flex-end">
          <Autocomplete
            label="GitHub username"
            w={240}
            value={text}
            onChange={setText}
            onOptionSubmit={setPicked}
            data={found.map((f) => f.login)}
            renderOption={({ option }) => {
              const user = found.find((f) => f.login === option.value);
              return (
                <Group gap="xs" wrap="nowrap">
                  {user && <Face of={user} size={24} />}
                  <span>{option.value}</span>
                </Group>
              );
            }}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <Button type="submit" disabled={!ready}>Add user</Button>
        </Group>
        <div role="status">
          {who?.type === "User" && (
            <Group gap="sm" wrap="nowrap">
              <Face of={who} size={40} />
              <div>
                {who.name && <Text size="sm" fw={600}>{who.name}</Text>}
                <Text size="sm" className="muted">
                  <Anchor href={who.html_url} target="_blank" rel="noreferrer" inherit>{who.login}</Anchor>
                  {[who.company, who.location].filter(Boolean).map((part) => `, ${part}`)}
                </Text>
              </div>
            </Group>
          )}
          {says && <Text size="sm" className="muted" mt={who?.type === "User" ? 4 : 0}>{says}</Text>}
        </div>
      </Stack>
    </form>
  );
}
