import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { useLocation } from "wouter";
import type { MachineHistory, SlurmView } from "../api/types.ts";
import { clock } from "../format.ts";
import { busy, json, machine, partition, serveMachines, user } from "../test/machines.ts";
import { renderApp } from "../test/render.tsx";
import { MachineDetail } from "./MachineDetail.tsx";

const MIN = 60_000;
const page = (isAdmin = false, name = "marin-1") => <MachineDetail name={name} me={user(isAdmin)} />;
/** The value under a label. */
const fact = async (label: string) => (await screen.findByText(label)).nextElementSibling as HTMLElement;
const openAction = async (name: string) => {
  await userEvent.click(await screen.findByRole("button", { name: "Actions for marin-1" }));
  await userEvent.click(await screen.findByRole("menuitem", { name }));
};

test("a machine's page shows what is scheduled, what it measured, its queue and its note", async () => {
  serveMachines([busy({ note: "only from 8 pm", labels: ["mac"], queue: { tasks: 12, cores: 24, since: Date.now() - 3 * 3_600_000 }, freeDiskMb: 2048 })]);
  renderApp(page(), "/machines/marin-1");
  expect((await fact("Cores")).textContent).toBe("2 / 8 scheduled4.38 load");
  expect((await fact("Memory")).textContent).toBe("20.0 GB / 24.0 GB scheduled18.0 GB in use");
  // The bars' hover text keeps the values as written, not rounded to counts.
  expect(screen.getByTitle("4.38 load")).toBeTruthy();
  expect(screen.getByTitle("18.0 GB in use")).toBeTruthy();
  expect((await fact("Queue")).textContent).toBe("12 tasks 24 coresoldest waits 3 h");
  expect((await fact("Running tasks")).textContent).toBe("2");
  expect((await fact("Labels")).textContent).toBe("mac");
  expect((await fact("Address")).textContent).toBe("slaim@marin-1");
  expect((await fact("Note")).textContent).toBe("only from 8 pm");
  expect(screen.queryByText("GPUs")).toBeNull(); // it has none
  expect(screen.getByText("ready")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Machines" }).getAttribute("href")).toBe("/machines");
  // Not an admin: nothing to change here.
  expect(screen.queryByRole("button", { name: "Actions for marin-1" })).toBeNull();
});

test("everybody sees how much of a machine slaim may use at most; admins can change it beside that", async () => {
  serveMachines([machine({ capCores: 1, capMemoryMb: 4096, capGpus: 0 }), machine({ id: 2, name: "marin-2" }), partition()]);
  const limit = async (isAdmin: boolean, name: string) => {
    const { unmount } = renderApp(page(isAdmin, name), `/machines/${name}`);
    const text = (await fact("Limit")).textContent;
    const change = screen.queryByRole("button", { name: `Change the limits of ${name}` });
    unmount();
    return [text, change !== null];
  };
  expect(await limit(false, "marin-1")).toEqual(["1 core, 4.0 GB memory, 0 GPUs", false]);
  expect(await limit(false, "marin-2")).toEqual(["none, all of the machine", false]);
  expect(await limit(false, "cluster")).toEqual(["64 cores", false]);
  expect(await limit(true, "marin-1")).toEqual(["1 core, 4.0 GB memory, 0 GPUsChange", true]);
});

test.each(["unreachable", "unprobed"] as const)("an %s machine shows why, and nothing it measured before", async (status) => {
  serveMachines([busy({ status, error: "ssh: connection timed out" })]);
  renderApp(page(), "/machines/marin-1");
  expect(await screen.findByText("ssh: connection timed out")).toBeTruthy();
  expect(screen.getByText(status)).toBeTruthy();
  expect((await fact("Cores")).textContent).toBe("2 / 8 scheduled");
  expect((await fact("Memory")).textContent).toBe("20.0 GB / 24.0 GB scheduled");
  expect(screen.getByText(/2 cores scheduled, load not measured/)).toBeTruthy();
});

test("the charts read out the sample under the pointer, and the latest otherwise", async () => {
  const now = Date.now();
  const history: MachineHistory = {
    at: [now - 12 * 60 * MIN, now - 12 * 60 * MIN + 5 * MIN],
    machines: { "marin-1": { usedCores: [1, 6], load1: [1.25, null], scheduledMemoryMb: [1024, 2048], memoryInUseMb: [512, null] } },
  };
  serveMachines([busy()], { "GET /api/machines/history?hours=24&machine=marin-1": () => json(history) });
  renderApp(page(), "/machines/marin-1");
  const chart = await screen.findByRole("img", { name: "Cores scheduled and load over time" });
  await waitFor(() => expect(chart.querySelector('[data-mark="scheduled"]')!.getAttribute("d")!.match(/M/g)).toHaveLength(2));
  expect(screen.getByText(/: 2 cores scheduled, load 4\.38$/)).toBeTruthy();
  chart.getBoundingClientRect = () => ({ left: 0, width: 1440 }) as DOMRect; // a pixel per minute
  fireEvent.pointerMove(chart, { clientX: 719 });
  expect(screen.getByText(`At ${clock(history.at[0]!)}: 1 core scheduled, load 1.25`)).toBeTruthy();
  fireEvent.pointerMove(chart, { clientX: 723 });
  expect(screen.getByText(`At ${clock(history.at[1]!)}: 6 cores scheduled, load not measured`)).toBeTruthy();
  fireEvent.pointerMove(chart, { clientX: 1000 }); // no samples there
  expect(screen.getByText(/: 2 cores scheduled, load 4\.38$/)).toBeTruthy();
});

test("a name no machine has says so", async () => {
  serveMachines([machine()]);
  renderApp(page(true, "marin-9"), "/machines/marin-9");
  expect(await screen.findByText("No such machine")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Machines" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Actions/ })).toBeNull();
});

test("an admin changes a machine's SSH settings; the server's refusal is shown", async () => {
  let refuse = true;
  const writes = serveMachines([machine()], {
    "POST /api/admin/machines/marin-1/ssh": () =>
      refuse ? json({ error: "marin-1 still has 2 tasks running or waiting to be killed." }, 409) : json(machine({ sshUser: "runner", workDir: "work/slaim" })),
  });
  renderApp(page(true), "/machines/marin-1");
  await openAction("SSH settings");
  const dialog = await screen.findByRole("dialog");
  await userEvent.clear(within(dialog).getByLabelText("SSH user"));
  await userEvent.type(within(dialog).getByLabelText("SSH user"), "runner");
  await userEvent.clear(within(dialog).getByLabelText("Work directory"));
  await userEvent.type(within(dialog).getByLabelText("Work directory"), "work/slaim");
  await userEvent.click(within(dialog).getByRole("button", { name: "Save and probe" }));
  expect(await screen.findByText("marin-1 still has 2 tasks running or waiting to be killed.")).toBeTruthy();
  expect(screen.getByRole("dialog")).toBeTruthy(); // still open, to try again

  refuse = false;
  await userEvent.click(within(dialog).getByRole("button", { name: "Save and probe" }));
  expect(await screen.findByText("SSH settings of marin-1 saved; the probe passed")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes.at(-1)).toEqual({ path: "POST /api/admin/machines/marin-1/ssh", body: { sshUser: "runner", workDir: "work/slaim" } });
});

test("an admin changes a machine's limits, of which those there are now are filled in; what is left empty is none", async () => {
  const limited = machine({ capCores: 6, capMemoryMb: 5000, gpus: 2 });
  let refuse = true;
  const writes = serveMachines([limited], { "PUT /api/admin/machines/marin-1/limits": () => (refuse ? json({ error: "expected number, received string" }, 400) : json(limited)) });
  renderApp(page(true), "/machines/marin-1");
  await userEvent.click(await screen.findByRole("button", { name: "Change the limits of marin-1" }));
  const dialog = within(await screen.findByRole("dialog"));
  const fields = ["Max cores", "Max memory (GB)", "Max GPUs"].map((label) => dialog.getByLabelText(label) as HTMLInputElement);
  expect(fields.map((f) => f.value)).toEqual(["6", "4.8828125", ""]);
  expect(dialog.getByText(/If you lower a limit, running tasks go on\./)).toBeTruthy();

  // Text that is no number must not pass for none, which would lift the limit.
  await userEvent.clear(fields[0]!);
  await userEvent.type(fields[0]!, "4o");
  await userEvent.click(dialog.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("expected number, received string")).toBeTruthy();
  expect(writes.at(-1)!.body).toEqual({ capCores: "4o", capMemoryMb: 5000, capGpus: null });

  refuse = false;
  await userEvent.clear(fields[0]!);
  await userEvent.type(fields[2]!, "1");
  await userEvent.click(dialog.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Limits of marin-1 saved")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes.at(-1)!.body).toEqual({ capCores: null, capMemoryMb: 5000, capGpus: 1 });
});

test("a partition's limits are its cores, which must be given, and its memory", async () => {
  const writes = serveMachines([partition({ name: "marin-1" })], { "PUT /api/admin/machines/marin-1/limits": () => json(partition()) });
  renderApp(page(true), "/machines/marin-1");
  await userEvent.click(await screen.findByRole("button", { name: "Change the limits of marin-1" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.queryByLabelText("Max GPUs")).toBeNull();
  const max = dialog.getByLabelText("Max cores") as HTMLInputElement;
  const save = dialog.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  expect(max.value).toBe("64");
  await userEvent.clear(max);
  expect(save.disabled).toBe(true);
  await userEvent.type(max, "450");
  await userEvent.type(dialog.getByLabelText("Max memory (GB)"), "2");
  await userEvent.click(save);
  await waitFor(() => expect(writes.at(-1)?.body).toEqual({ capCores: 450, capMemoryMb: 2048, capGpus: null }));
});

test("an admin edits the machine's note", async () => {
  const noted = machine({ note: "only from 8 pm" });
  const writes = serveMachines([noted], { "PUT /api/admin/machines/marin-1/note": () => json(noted) });
  renderApp(page(true), "/machines/marin-1");
  await openAction("Note");
  const field = within(await screen.findByRole("dialog")).getByLabelText("Note");
  expect((field as HTMLTextAreaElement).value).toBe("only from 8 pm");
  await userEvent.clear(field);
  await userEvent.type(field, "free to use ");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes.at(-1)).toEqual({ path: "PUT /api/admin/machines/marin-1/note", body: { note: "free to use", expected: "only from 8 pm" } }));
});

test("an admin's old draft of a note does not overwrite a newer one: the editor keeps it and says why", async () => {
  serveMachines([machine({ note: "only from 8 pm" })], {
    "PUT /api/admin/machines/marin-1/note": () => json({ error: "the note on marin-1 was changed meanwhile, by someone else or the policy agent: look at it again." }, 409),
  });
  renderApp(page(true), "/machines/marin-1");
  await openAction("Note");
  const dialog = within(await screen.findByRole("dialog"));
  await userEvent.type(dialog.getByLabelText("Note"), ", and weekends");
  await userEvent.click(dialog.getByRole("button", { name: "Save" }));
  // The server's sentence, then the editor's, with a space between them.
  expect(await dialog.findByText(/the policy agent: look at it again\. To go on, copy your draft/)).toBeTruthy();
  expect((dialog.getByLabelText("Note") as HTMLTextAreaElement).value).toBe("only from 8 pm, and weekends");
});

test("a change of the machine, coming in while its note is being edited, keeps the editor and its draft", async () => {
  let now = machine();
  serveMachines(() => [now]);
  const { queryClient } = renderApp(page(true), "/machines/marin-1");
  await openAction("Note");
  await userEvent.type(within(await screen.findByRole("dialog")).getByLabelText("Note"), "weekends only");
  now = machine({ note: "not before 8 pm", status: "error", error: "disk full" });
  await queryClient.refetchQueries();
  expect(await screen.findByText("not before 8 pm")).toBeTruthy();
  expect(screen.getByText("disk full")).toBeTruthy();
  expect((within(screen.getByRole("dialog")).getByLabelText("Note") as HTMLTextAreaElement).value).toBe("weekends only");
});

test("removing a machine leads back to the machines, also when it had to be forced", async () => {
  const writes = serveMachines([machine()], {
    "DELETE /api/admin/machines/marin-1": () => json({ error: "2 cancelled or lost tasks may still be running. Wait, or remove with ?force=true if the machine is gone for good." }, 409),
    "DELETE /api/admin/machines/marin-1?force=true": () => json({ ok: true }),
  });
  const Where = () => <output>{useLocation()[0]}</output>;
  renderApp(<>{page(true)}<Where /></>, "/machines/marin-1");
  await openAction("Remove");
  await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
  await userEvent.click(await screen.findByRole("button", { name: "Force remove" }));
  await waitFor(() => expect(screen.getByText("/machines")).toBeTruthy());
  expect(writes.map((w) => w.path)).toEqual(["DELETE /api/admin/machines/marin-1", "DELETE /api/admin/machines/marin-1?force=true"]);
});

test("a partition's page tells what Slurm says of it, and who can use it; to admins also why others cannot", async () => {
  const accounts = [
    { user: "alice", address: "login:22", username: "ada", account: "lab-1", error: null, checkedAt: Date.now() },
    { user: "bob", address: "login:22", username: "bob", account: null, error: "Permission denied (publickey).", checkedAt: Date.now() },
  ];
  serveMachines([partition({ workDir: "/scratch/{user}/slaim", slurm: { ...partition().slurm!, jumpHost: { user: "slaim", host: "gate", port: 2222 }, setup: "module load slurm" } })], { "GET /api/admin/machines/cluster/accounts": () => json(accounts) });
  const { unmount } = renderApp(page(false, "cluster"), "/machines/cluster");
  expect((await fact("Cores")).textContent).toBe("12 / 64 scheduled8 running");
  expect((await fact("Running tasks")).textContent).toBe("3, 1 of them waiting in Slurm");
  expect((await fact("Login node")).textContent).toBe("login");
  expect((await fact("Jump host")).textContent).toBe("slaim@gate:2222");
  expect((await fact("Slurm partition")).textContent).toBe("batch");
  expect((await fact("Nodes")).textContent).toBe("40");
  expect((await fact("All cores taken")).textContent).toBe("1,004 / 1,280with those of nodes that are reserved, down, or one user's as a whole");
  expect((await fact("Largest nodes")).textContent).toBe("32 cores, 256.0 GB");
  expect((await fact("Longest run")).textContent).toBe("2 d");
  expect(screen.queryByText("Start of a new small task")).toBeNull(); // Slurm did not say
  expect((await fact("Users who can use it")).textContent).toBe("1, and 1 whose account does not work there");
  expect((await fact("Setup line")).textContent).toBe("module load slurm");
  expect((await fact("Work directory")).textContent).toBe("/scratch/{user}/slaim");
  expect(screen.getByRole("img", { name: "Slaim's cores, scheduled and running, over time" })).toBeTruthy();
  expect(screen.getByRole("img", { name: "The partition's cores that are taken, by anybody, over time" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "All users' accounts" })).toBeNull();
  unmount();

  renderApp(page(true, "cluster"), "/machines/cluster");
  const list = (await screen.findByRole("heading", { name: "All users' accounts" })).closest("section")!;
  expect(await within(list).findByText("ada")).toBeTruthy();
  expect(within(list).getByText("Permission denied (publickey).")).toBeTruthy();
  // What it is cannot be changed, only removed and added again.
  await userEvent.click(screen.getByRole("button", { name: "Actions for cluster" }));
  expect(await screen.findByRole("menuitem", { name: "Drain" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "SSH settings" })).toBeNull();
});

test("a partition's page tells when a new task starts, for the longest run too if that makes a difference", async () => {
  const starts = (hour: number, longest: number | null, maxMinutes: number | null = 2880) =>
    partition({ slurm: { ...partition().slurm!, size: { ...partition().slurm!.size!, maxMinutes, hourStartsAt: Date.now() + hour * 60_000, longestStartsAt: longest === null ? null : Date.now() + longest * 60_000 } } });
  const reckoning = "Slurm's own reckoning; usually it is sooner, as other tasks end before their time is up.";
  const month = 30 * 24 * 60;
  for (const [m, said] of [
    [starts(-1, 0), /^now$/],
    [starts(0, null), /^now$/],
    [starts(0, month), /^now, for up to an hourby .+, for up to 2 d$/],
    [starts(0, month, null), /^now, for up to an hourby .+, without a limit$/],
  ] as const) {
    serveMachines([m]);
    const { unmount } = renderApp(page(false, "cluster"), "/machines/cluster");
    const text = (await fact("Start of a new small task")).textContent!;
    expect(text.endsWith(reckoning)).toBe(true);
    expect(text.slice(0, -reckoning.length)).toMatch(said);
    unmount();
  }
});

test.each([["a user", false], ["an admin", true]])("on a partition's page %s connects their own account, which holds for the whole cluster", async (_, isAdmin) => {
  const PATH = "/api/slurm/login%3A22";
  /** The user's accounts, as the server tells them: what is wrong on this partition and on the other one. */
  const account = (username: string | null, here: string | null, there: string | null = null): SlurmView => ({
    publicKey: username === null ? null : "ssh-ed25519 AAAA slaim:me",
    clusters: [
      { address: "other:22", username: "someone", account: null, partitions: [{ machine: "elsewhere", partition: "batch", works: true, error: null, checkedAt: 1 }] },
      {
        address: "login:22", username, account: null,
        partitions: [["cluster", here], ["bigmem", there]].map(([name, error]) => ({ machine: name!, partition: name!, works: username !== null && error === null, error: error ?? null, checkedAt: username === null ? null : Date.now() })),
      },
    ],
  });
  let view = account(null, null);
  const writes = serveMachines([partition({ status: "unprobed", inSlurm: { waitingTasks: 0, waitingCores: 0, accounts: { connected: 0, working: 0 } } })], {
    "GET /api/slurm": () => json(view),
    "GET /api/admin/machines/cluster/accounts": () => {
      const { username, account, partitions } = view.clusters[1]!;
      return json(username === null ? [] : [{ user: "me", address: "login:22", username, account, error: partitions[0]!.error, checkedAt: partitions[0]!.checkedAt }]);
    },
    [`PUT ${PATH}`]: () => json((view = account("ada", "Permission denied (publickey).", "Permission denied (publickey)."))),
    [`POST ${PATH}/check`]: () => json((view = account("ada", null, "Invalid account"))),
  });
  const { unmount } = renderApp(page(isAdmin, "cluster"), "/machines/cluster");
  const mine = within((await screen.findByRole("heading", { name: "Your account" })).closest("section")!);
  // An admin has everybody's accounts on the same page, which must not say otherwise.
  const all = isAdmin ? within((await screen.findByRole("heading", { name: "All users' accounts" })).closest("section")!) : null;
  if (all) expect(await all.findByText("Nobody has connected an account.")).toBeTruthy();
  expect(await mine.findByText("not connected: your tasks cannot start here")).toBeTruthy();
  expect(mine.getByText("Your tasks run here under your own account at login:22. It is one account for all partitions of that cluster, so also for bigmem.")).toBeTruthy();
  expect(screen.getByText(/none works on this partition now\. Connect yours below\./)).toBeTruthy();
  await userEvent.type(mine.getByLabelText("Username there"), "ada");
  await userEvent.click(mine.getByRole("button", { name: "Connect" }));
  expect(await mine.findByText("Permission denied (publickey).")).toBeTruthy(); // of this partition only
  expect(mine.getByText("ssh-ed25519 AAAA slaim:me")).toBeTruthy();
  if (all) expect(await all.findByText("Permission denied (publickey).")).toBeTruthy();
  await userEvent.click(mine.getByRole("button", { name: "Check again" }));
  expect(await mine.findByText("works")).toBeTruthy();
  if (all) expect(await all.findByText("works")).toBeTruthy();
  expect(mine.queryByText("Invalid account")).toBeNull(); // that is of the other partition
  expect(await screen.findByText("Your account at login:22 works on 1 of 2 partitions")).toBeTruthy();
  expect(writes.map((w) => w.path)).toEqual([`PUT ${PATH}`, `POST ${PATH}/check`]);
  unmount();

  // Once it works there is nothing to do, so the fields are out of the way until asked for.
  renderApp(page(isAdmin, "cluster"), "/machines/cluster");
  expect(await screen.findByText("works")).toBeTruthy();
  expect(screen.queryByLabelText("Username there")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Change" }));
  await userEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(await screen.findByText(/can no longer start on any partition of this cluster \(cluster, bigmem\)/)).toBeTruthy();
});

test("what was typed for an account on one cluster is not kept for another that takes the partition's name", async () => {
  let address = "login:22";
  serveMachines([partition()], {
    "GET /api/slurm": () => json({ publicKey: "ssh-ed25519 AAAA slaim:me", clusters: [{ address, username: "ada", account: null, partitions: [{ machine: "cluster", partition: "batch", works: false, error: "Permission denied (publickey).", checkedAt: Date.now() }] }] }),
  });
  const { queryClient } = renderApp(page(false, "cluster"), "/machines/cluster");
  await userEvent.type(await screen.findByLabelText("Slurm account"), "lab-1");
  address = "elsewhere:22";
  await queryClient.refetchQueries({ queryKey: ["/api/slurm"] });
  expect(await screen.findByText(/your own account at elsewhere:22/)).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>("Slurm account").value).toBe("");
  expect(screen.getByLabelText<HTMLInputElement>("Username there").value).toBe("ada");
});
