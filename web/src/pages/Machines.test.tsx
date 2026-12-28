import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import type { MachineHistory, MemoryGroup } from "../api/types.ts";
import { busy, json, machine, partition, serveMachines, user } from "../test/machines.ts";
import { renderApp } from "../test/render.tsx";
import { Machines, memoryDifferences } from "./Machines.tsx";

const MIN = 60_000;
/** A tile, by the start of what it says. */
const tile = (name: string) => screen.findByRole("link", { name: new RegExp(`^${name}, `) });
const tiles = () => screen.getAllByRole("link").filter((l) => l.className === "tile").map((l) => l.getAttribute("href"));
const mark = (el: HTMLElement, plot: number, name: "measured" | "scheduled") => el.querySelectorAll("svg")[plot]!.querySelector(`[data-mark="${name}"]`)!.getAttribute("d");

test("each machine is a tile that leads to its page and says what is scheduled and measured", async () => {
  serveMachines([
    busy(),
    busy({ id: 2, name: "marin-2", status: "unreachable", queue: { tasks: 3, cores: 6, since: 1 } }),
    machine({ id: 3, name: "marin-3", draining: true }),
    machine({ id: 4, name: "marin-4", status: "error", error: "disk full" }),
    machine({ id: 5, name: "marin-5", status: "unprobed", capacity: { cores: 0, memoryMb: 0, gpus: 0 } }),
  ]);
  renderApp(<Machines me={user(false)} />, "/machines");

  const ready = await tile("marin-1");
  expect(ready.getAttribute("href")).toBe("/machines/marin-1");
  expect(ready.textContent).toBe("marin-12 / 8 cores20.0 / 24.0 GB");
  expect(ready.getAttribute("aria-label")).toBe("marin-1, ready: 2 of 8 cores scheduled, load 4.38, 20.0 GB of 24.0 GB memory scheduled, 18.0 GB in use, 2 running tasks");
  // Without any history yet, the plots show what is so now.
  for (const plot of [0, 1]) for (const name of ["measured", "scheduled"] as const) expect(mark(ready, plot, name)).toMatch(/^M/);

  // The states other than ready are also in words; what an unreachable machine measured last is not shown.
  const away = await tile("marin-2");
  expect(within(away).getByText("unreachable")).toBeTruthy();
  expect(away.getAttribute("aria-label")).toBe("marin-2, unreachable: 2 of 8 cores scheduled, 20.0 GB of 24.0 GB memory scheduled, 2 running tasks, 3 tasks in its queue");
  expect(mark(away, 0, "measured")).toBe("");
  expect(mark(away, 0, "scheduled")).toMatch(/^M/);
  expect(within(await tile("marin-3")).getByText("draining")).toBeTruthy();
  expect(within(await tile("marin-4")).getByText("error")).toBeTruthy();
  // Before a machine was ever probed nothing is known of its size.
  const fresh = await tile("marin-5");
  expect(fresh.textContent).toBe("marin-5unprobed");
  expect(fresh.getAttribute("aria-label")).toBe("marin-5, unprobed: 0 running tasks");
  expect(screen.getByText("1 of 5 in service")).toBeTruthy();
});

test("a tile's plots show the last six hours up to now, and nothing where the machine measured nothing", async () => {
  const now = Date.now();
  const at = [now - 7 * 60 * MIN, now - 180 * MIN, now - 175 * MIN, now - 170 * MIN, now - 5 * MIN];
  const history: MachineHistory = {
    at,
    machines: { "marin-1": { usedCores: [8, 4, 4, 4, 2], load1: [8, 4, null, 8, 4], scheduledMemoryMb: [0, 0, 0, 0, 0], memoryInUseMb: [0, 0, 0, 0, 0] } },
  };
  serveMachines([busy()], { "GET /api/machines/history?hours=6": () => json(history) });
  renderApp(<Machines me={user(false)} />, "/machines");
  const d = async (name: "measured" | "scheduled") => mark(await tile("marin-1"), 0, name)!;
  await waitFor(async () => expect((await d("scheduled")).match(/M/g)).toHaveLength(2)); // two runs: the head was down in between, and seven hours ago is out of view
  expect((await d("measured")).match(/M/g)).toHaveLength(3); // and no load at the second of these samples
  // 1000 across, 22 high: half of the cores until 170 minutes ago; the line ends at now.
  const [first, last] = (await d("scheduled")).split("M").slice(1);
  expect(first).toMatch(/^486\.1,11H500V11H513\.9V11H527\.8$/);
  expect(last).toMatch(/^972\.2,16H986\.1V16H1000$/);
});

test("the tiles are ordered by name with numbers in order, or as the address says", async () => {
  serveMachines([
    machine({ id: 1, name: "marin-10", usedCores: 1 }),
    machine({ id: 2, name: "marin-2", usedCores: 8, queue: { tasks: 1, cores: 1, since: 1 } }),
    machine({ id: 3, name: "marin-1", status: "unreachable", scheduledMemoryMb: 1024 }),
  ]);
  const { unmount } = renderApp(<Machines me={user(false)} />, "/machines");
  await tile("marin-1");
  const order = (...names: string[]) => names.map((n) => `/machines/${n}`);
  expect(tiles()).toEqual(order("marin-1", "marin-2", "marin-10"));
  for (const [sort, names] of [["cores", ["marin-2", "marin-10", "marin-1"]], ["memory", ["marin-1", "marin-2", "marin-10"]], ["status", ["marin-1", "marin-2", "marin-10"]], ["queue", ["marin-2", "marin-1", "marin-10"]]] as const) {
    await userEvent.selectOptions(screen.getByLabelText("Sort by"), sort);
    expect(tiles()).toEqual(order(...names));
  }
  unmount();
  renderApp(<Machines me={user(false)} />, "/machines?sort=cores");
  await tile("marin-1");
  expect(tiles()).toEqual(order("marin-2", "marin-10", "marin-1"));
});

test("the filter takes part of a name or a whole label, and says when nothing matches", async () => {
  serveMachines([machine({ id: 1, name: "marin-1", labels: ["m1"] }), machine({ id: 2, name: "epyc-1" })]);
  renderApp(<Machines me={user(false)} />, "/machines");
  await tile("marin-1");
  const filter = async (text: string) => {
    fireEvent.change(screen.getByLabelText("Filter machines"), { target: { value: text } });
    fireEvent.blur(screen.getByLabelText("Filter machines"));
  };
  await filter("EPYC");
  expect(tiles()).toEqual(["/machines/epyc-1"]);
  await filter("m1");
  expect(tiles()).toEqual(["/machines/marin-1"]);
  await filter("gpu");
  expect(screen.getByText("No machine matches.")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Show all" }));
  expect(tiles()).toHaveLength(2);
});

test("a history that cannot be read says so, and the machines still show", async () => {
  serveMachines([busy()], { "GET /api/machines/history?hours=6": () => json({ error: "history is down" }, 403) });
  renderApp(<Machines me={user(false)} />, "/machines");
  expect(await screen.findByText("history is down")).toBeTruthy();
  expect(mark(await tile("marin-1"), 0, "scheduled")).toMatch(/^M/);
});

test("the memory check that cannot be read says so instead of vanishing", async () => {
  serveMachines([machine()], { "GET /api/memory": () => json({ error: "memory check is down" }, 403) });
  renderApp(<Machines me={user(false)} />, "/machines");
  expect(await screen.findByText("memory check is down")).toBeTruthy();
});

const group = (over: Partial<MemoryGroup> = {}): MemoryGroup => ({
  jobId: 7, jobName: "cache sweep", user: "alice", fingerprint: "./sim _", declaredMb: 4096, observedPeakMb: 6144, tasks: 2, liveTasks: 0, scheduledMb: null, mismatch: "over", ...over,
});

test("memory differences are one for each job and direction, over all its programs and declarations", () => {
  const found = memoryDifferences([
    group({ jobId: 8, jobName: "", user: "bob", declaredMb: 1000, observedPeakMb: 2000, tasks: 1 }),
    group({ declaredMb: 3174, observedPeakMb: 6144, tasks: 3, scheduledMb: 5000 }),
    group({ declaredMb: 8192, observedPeakMb: 1024, tasks: 5, mismatch: "under" }),
    group({ declaredMb: 4096, observedPeakMb: 5120, tasks: 4, scheduledMb: 7000 }),
    group({ fingerprint: "./plot _", observedPeakMb: 5500 }),
    group({ declaredMb: 2048, observedPeakMb: 2048, mismatch: null }),
  ]);
  const same = (mb: number) => ({ min: mb, max: mb });
  const job7 = { jobId: 7, jobName: "cache sweep", user: "alice" };
  expect(found).toEqual([
    { jobId: 8, jobName: "", user: "bob", mismatch: "over", tasks: 1, declaredMb: same(1000), observedPeakMb: same(2000), scheduledMb: null },
    { ...job7, mismatch: "over", tasks: 9, declaredMb: { min: 3174, max: 4096 }, observedPeakMb: { min: 5120, max: 6144 }, scheduledMb: 7000 },
    { ...job7, mismatch: "under", tasks: 5, declaredMb: same(8192), observedPeakMb: same(1024), scheduledMb: null },
  ]);
});

test("the memory section names the job and not its command", async () => {
  serveMachines([machine()], { "GET /api/memory": () => json([group({ declaredMb: 3174, scheduledMb: 5120 }), group(), group({ jobId: 6, jobName: "", mismatch: null })]) });
  renderApp(<Machines me={user(false)} />, "/machines");
  const job = await screen.findByRole("link", { name: "#7 cache sweep" });
  expect(job.getAttribute("href")).toBe("/jobs/7");
  expect([...job.closest("tr")!.cells].map((c) => c.textContent)).toEqual(["#7 cache sweep", "alice", "4", "3.1–4.0 GB", "6.0 GB", "5.0 GB", "over"]);
  expect(screen.queryByText(/^#6/)).toBeNull();
  expect(screen.queryByText("./sim _")).toBeNull();
});

test("admins get the join command at once, and the form to add a machine by hand below it", async () => {
  const added = machine({ id: 9, name: "m9" });
  let list: ReturnType<typeof machine>[] = [];
  const writes = serveMachines(() => list, { "POST /api/admin/machines": () => ((list = [added]), json(added, 201)) });
  const { queryClient } = renderApp(<Machines me={user(true)} />, "/machines");
  expect(await screen.findByText("curl | sudo sh")).toBeTruthy();
  expect(screen.getByText(/shows a link: open it on any device/)).toBeTruthy();
  const byHand = screen.getByText(/^Add it by hand/).closest("details")!;
  expect(byHand.open).toBe(false);
  expect(within(byHand).getByText("curl | sudo sh -s -- --account-only")).toBeTruthy();
  await userEvent.type(within(byHand).getByLabelText("Name"), "m9");
  await userEvent.type(within(byHand).getByLabelText("Labels"), "gpu, fast");
  await userEvent.click(within(byHand).getByText("Add and probe"));
  await tile("m9");
  expect(writes).toMatchObject([{ path: "POST /api/admin/machines", body: { name: "m9", labels: ["gpu", "fast"] } }]);
  // A machine that joins by its link appears when the list is read again, as it is every few seconds.
  list = [added, machine({ id: 10, name: "m10" })];
  await queryClient.refetchQueries({ queryKey: ["/api/machines"] });
  await tile("m10");
});

test("other users see no way to add a machine", async () => {
  serveMachines([machine()]);
  renderApp(<Machines me={user(false)} />, "/machines");
  await tile("marin-1");
  expect(screen.queryByText("Add a machine")).toBeNull();
});

test("a partition's tile tells the cores that run or wait in Slurm, all that are taken, and when a new task starts", async () => {
  const starts = (id: number, name: string, minutes: number, over = {}) =>
    partition({ id, name, slurm: { ...partition().slurm!, size: { ...partition().slurm!.size!, hourStartsAt: Date.now() + minutes * 60_000 } }, ...over });
  serveMachines([
    partition(),
    starts(11, "open", -3),
    starts(12, "full", 30 * 24 * 60),
    starts(13, "drained", 0, { draining: true }),
    partition({ id: 10, name: "fresh", status: "unprobed", cores: null, memoryMb: null, capacity: { cores: 0, memoryMb: 0, gpus: 0 }, slurm: { partition: "long", jumpHost: null, setup: null, sbatchArgs: null, size: null }, runningTasks: 0, usedCores: 0, scheduledMemoryMb: 0, inSlurm: { waitingTasks: 0, waitingCores: 0, accounts: { connected: 0, working: 0 } } }),
  ]);
  renderApp(<Machines me={user(false)} />, "/machines");
  const known = await tile("cluster");
  expect(known.textContent).toBe("clusterslaim 12 / 64all 1,004 / 1,280");
  expect(known.getAttribute("aria-label")).toBe("cluster, ready: 12 of 64 cores scheduled, 24.0 GB of 10 TB memory scheduled, 1,004 of all 1,280 cores of the partition taken, 3 running tasks (1 waiting in Slurm)");
  expect((await tile("open")).textContent).toMatch(/1,280starts now$/);
  expect((await tile("open")).getAttribute("aria-label")).toMatch(/, a new task of an hour starts now$/);
  expect((await tile("full")).textContent).toMatch(/1,280starts by .+/);
  // None starts there, whatever Slurm says.
  expect((await tile("drained")).textContent).toMatch(/1,280$/);
  // It waits for somebody's account, which is no failure.
  expect((await tile("fresh")).textContent).toBe("freshwaits for an account");
});

test("machines over SSH and Slurm partitions stand in sections of their own, once there is a partition", async () => {
  const list = [partition(), machine({ id: 1, name: "marin-2" }), machine({ id: 2, name: "marin-1" })];
  let machines = list.slice(1);
  serveMachines(() => machines);
  const { queryClient } = renderApp(<Machines me={user(false)} />, "/machines");
  const headings = () => screen.queryAllByRole("heading", { level: 2 }).map((h) => h.textContent);
  await tile("marin-1");
  expect(headings()).toEqual([]);
  expect(screen.getByText(/^Measured are the load/)).toBeTruthy();
  expect(screen.queryByText(/Slurm/)).toBeNull();

  machines = list;
  await queryClient.refetchQueries({ queryKey: ["/api/machines"] });
  await tile("cluster");
  expect(headings()).toEqual(["Machines over SSH", "Slurm partitions"]);
  expect(tiles()).toEqual(["/machines/marin-1", "/machines/marin-2", "/machines/cluster"]);
  expect(screen.getByText("3 of 3 in service")).toBeTruthy();
  const section = (title: string) => within(screen.getByRole("heading", { name: title }).closest("section")!);
  expect(section("Machines over SSH").getByText("measured")).toBeTruthy();
  expect(section("Machines over SSH").queryByText(/Slurm/)).toBeNull();
  expect(section("Slurm partitions").getByText("of these, running")).toBeTruthy();
  expect(section("Slurm partitions").getByText("second chart: cores taken by everybody, of the whole partition")).toBeTruthy();
  expect(section("Slurm partitions").getByText(/Slurm ends those that use more memory/)).toBeTruthy();

  // A kind of which nothing matches is left out; the other keeps its heading.
  const filter = (text: string) => {
    fireEvent.change(screen.getByLabelText("Filter machines"), { target: { value: text } });
    fireEvent.blur(screen.getByLabelText("Filter machines"));
  };
  filter("clus");
  expect(headings()).toEqual(["Slurm partitions"]);
  expect(tiles()).toEqual(["/machines/cluster"]);
  filter("marin");
  expect(headings()).toEqual(["Machines over SSH"]);
  filter("gpu");
  expect(headings()).toEqual([]);
  expect(screen.getByText("No machine matches.")).toBeTruthy();
});

test("admins can add a partition of a Slurm cluster, which has fields of its own", async () => {
  const added = partition({ status: "unprobed" });
  const writes = serveMachines([], { "POST /api/admin/machines": () => json(added, 201) });
  renderApp(<Machines me={user(true)} />, "/machines");
  await userEvent.click(await screen.findByLabelText("Partition of a Slurm cluster"));
  expect(screen.queryByText("curl | sudo sh")).toBeNull();
  expect(screen.queryByLabelText("SSH user")).toBeNull();
  const button = screen.getByRole("button", { name: "Add partition" }) as HTMLButtonElement;
  for (const [label, text] of [["Name", "cluster"], ["Login node", "login"], ["Port", "2222"], ["Partition", "batch"]] as const) await userEvent.type(screen.getByLabelText(label), text);
  expect(button.disabled).toBe(true); // it must be said how much of it slaim may take
  await userEvent.type(screen.getByLabelText("Max cores"), "64");
  await userEvent.type(screen.getByLabelText("Work directory"), "/scratch/{{user}/slaim"); // a brace is typed as two
  await userEvent.type(screen.getByLabelText(/^Jump host/), "gate:2222");
  await userEvent.type(screen.getByLabelText(/^Setup line/), "module load slurm");
  await userEvent.click(button);
  expect(await screen.findByText("cluster added. It is ready once a user has connected an account that works there")).toBeTruthy();
  expect(writes).toEqual([{ path: "POST /api/admin/machines", body: { name: "cluster", host: "login", port: 2222, workDir: "/scratch/{user}/slaim", labels: [], capCores: 64, slurm: { partition: "batch", jumpHost: "gate:2222", setup: "module load slurm" } } }]);
});
