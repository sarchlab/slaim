import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import type { SlurmView } from "../api/types.ts";
import { json, serveMachines } from "../test/machines.ts";
import { renderApp } from "../test/render.tsx";
import { SlurmAccounts } from "./SlurmAccounts.tsx";

const PATH = "/api/slurm/login%3A22";
const none: SlurmView = {
  publicKey: null,
  clusters: [{ address: "login:22", username: null, account: null, partitions: [{ machine: "cluster", partition: "batch", works: false, error: null, checkedAt: null }] }],
};
const connected = (error: string | null): SlurmView => ({
  publicKey: "ssh-ed25519 AAAA slaim:me",
  clusters: [{ address: "login:22", username: "ada", account: null, partitions: [{ machine: "cluster", partition: "batch", works: error === null, error, checkedAt: Date.now() }] }],
});

test("without a Slurm cluster there is nothing to connect", async () => {
  let asked = 0;
  serveMachines([], { "GET /api/slurm": () => (asked++, json({ publicKey: null, clusters: [] })) });
  renderApp(<SlurmAccounts />);
  await waitFor(() => expect(asked).toBe(1));
  expect(screen.queryByText("Slurm clusters")).toBeNull();
});

test("a user connects an account, gets a key to put there, and checks again", async () => {
  let view = none;
  const writes = serveMachines([], {
    "GET /api/slurm": () => json(view),
    [`PUT ${PATH}`]: () => json((view = connected("Permission denied (publickey)."))),
    [`POST ${PATH}/check`]: () => json((view = connected(null))),
  });
  renderApp(<SlurmAccounts />);
  expect(await screen.findByText("Connect an account to get the key that lets slaim log in to it.")).toBeTruthy();
  await userEvent.type(screen.getByLabelText("Username there"), " ada ");
  await userEvent.click(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByText("ssh-ed25519 AAAA slaim:me")).toBeTruthy();
  expect(screen.getByText("does not work")).toBeTruthy();
  expect(screen.getByText("Permission denied (publickey).")).toBeTruthy();
  expect(writes).toEqual([{ path: `PUT ${PATH}`, body: { username: "ada", account: null } }]);

  await userEvent.click(screen.getByRole("button", { name: "Check again" }));
  expect(await screen.findByText("Your account at login:22 works")).toBeTruthy();
  expect(await screen.findByText("works")).toBeTruthy();
});

test("an account can be removed, also while kills are left if the cluster is gone for good", async () => {
  let view = connected(null);
  const writes = serveMachines([], {
    "GET /api/slurm": () => json(view),
    [`DELETE ${PATH}`]: () => json({ error: "2 cancelled or lost tasks of me may still be running at login:22. Wait, or use ?force=true if the cluster is gone for good." }, 409),
    [`DELETE ${PATH}?force=true`]: () => json((view = none)),
  });
  renderApp(<SlurmAccounts />);
  await userEvent.click(await screen.findByRole("button", { name: "Remove" }));
  await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  await userEvent.click(await screen.findByRole("button", { name: "Force remove" }));
  expect(await screen.findByRole("button", { name: "Connect" })).toBeTruthy();
  expect(writes.map((w) => w.path)).toEqual([`DELETE ${PATH}`, `DELETE ${PATH}?force=true`]);
});
