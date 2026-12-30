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
  expect(await screen.findByText("Connect an account to get the key that lets Slaim log in to it.")).toBeTruthy();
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

test("an account that was changed elsewhere is shown as it is now, and not written over", async () => {
  let view = connected(null);
  const changed = (username: string, account: string | null): SlurmView => ({ ...view, clusters: [{ ...view.clusters[0]!, username, account }] });
  let answer!: (r: Response) => void;
  const writes = serveMachines([], { "GET /api/slurm": () => json(view), [`PUT ${PATH}`]: () => new Promise<Response>((resolve) => (answer = resolve)) });
  const { queryClient } = renderApp(<SlurmAccounts />);
  const username = async () => (await screen.findByLabelText<HTMLInputElement>("Username there")).value;
  expect(await username()).toBe("ada");
  await userEvent.type(screen.getByLabelText("Slurm account"), "lab");
  await queryClient.invalidateQueries(); // nothing new: what was entered stays
  expect(screen.getByLabelText<HTMLInputElement>("Slurm account").value).toBe("lab");
  view = changed("grace", "lab-2");
  await queryClient.invalidateQueries();
  await waitFor(async () => expect(await username()).toBe("grace"));
  await userEvent.type(screen.getByLabelText("Slurm account"), "3");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(writes).toEqual([{ path: `PUT ${PATH}`, body: { username: "grace", account: "lab-23" } }]);

  // It is saved before the check is over: that this goes on, and what comes of it, is still told.
  view = changed("grace", "lab-23");
  await queryClient.invalidateQueries();
  expect(screen.getByRole("button", { name: "Save" }).hasAttribute("data-loading")).toBe(true);
  answer(json(view));
  expect(await screen.findByText("Your account at login:22 works")).toBeTruthy();
  await waitFor(() => expect(screen.getByRole("button", { name: "Save" }).hasAttribute("data-loading")).toBe(false));
});

test("an account can be removed, also while kills are left if the cluster is gone for good", async () => {
  let view = connected(null);
  const writes = serveMachines([], {
    "GET /api/slurm": () => json(view),
    [`DELETE ${PATH}`]: () => json({ error: "cancelled or lost tasks of me may still be running: 2 at login:22. Wait, or use ?force=true if all that is named here is gone for good." }, 409),
    [`DELETE ${PATH}?force=true`]: () => json((view = none)),
  });
  renderApp(<SlurmAccounts />);
  await userEvent.click(await screen.findByRole("button", { name: "Remove" }));
  expect(await screen.findByText("Your tasks can no longer start on any partition of this cluster (cluster), and the output of your tasks that ran there can no longer be fetched here. Your files there stay.")).toBeTruthy();
  await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  await userEvent.click(await screen.findByRole("button", { name: "Force remove" }));
  expect(await screen.findByRole("button", { name: "Connect" })).toBeTruthy();
  expect(writes.map((w) => w.path)).toEqual([`DELETE ${PATH}`, `DELETE ${PATH}?force=true`]);
});

test("an account at a cluster that has no partition here any more can be removed too", async () => {
  serveMachines([], { "GET /api/slurm": () => json({ ...connected(null), clusters: [{ address: "login:22", username: "ada", account: null, partitions: [] }] }) });
  renderApp(<SlurmAccounts />);
  await userEvent.click(await screen.findByRole("button", { name: "Remove" }));
  expect(await screen.findByText("The output of your tasks that ran there can no longer be fetched here. Your files there stay.")).toBeTruthy();
});
