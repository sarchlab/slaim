/** What the pages that show machines share. */
import { withQuery } from "../api/client.ts";
import { SAMPLE_MS, useApiQuery } from "../api/hooks.ts";
import type { Machine, MachineHistory, MachineUse } from "../api/types.ts";
import { cores, count, memory, memoryShare, num, plural } from "../format.ts";
import type { CapacityData } from "./charts.tsx";

export const MACHINES = "/api/machines";
/** What a change of a machine makes stale: its state shows on the Cluster page, in the job lists and in the task lists. */
export const MACHINE_CHANGED = [MACHINES, "/api/jobs", "/api/tasks", "/api/cluster"];

/** A machine's page. Names are letters, digits, "_", "." and "-", and not "." or "..", so they go into an address as they are. */
export const machinePath = (name: string): string => `/machines/${name}`;

export const statusOf = (m: Machine): string => (m.status !== "ready" ? m.status : m.draining ? "draining" : "ready");

/**
 * A machine's use now, as the history has it for earlier times. What it
 * measured is of the whole machine, other processes than slaim's included.
 * An unreachable machine has not answered a poll for a while, and an unprobed
 * one is not polled, so what they measured last is not shown.
 */
export function currentUse(m: Machine): MachineUse {
  const measured = m.status !== "unreachable" && m.status !== "unprobed";
  return {
    usedCores: m.usedCores,
    scheduledMemoryMb: m.scheduledMemoryMb,
    load1: measured ? m.load1 : null,
    memoryInUseMb: measured && m.memoryMb !== null && m.freeMemoryMb !== null ? m.memoryMb - m.freeMemoryMb : null,
    partition: m.inSlurm && {
      waitingCores: m.inSlurm.waitingCores,
      nodes: measured ? (m.slurm?.size?.nodes ?? null) : null,
      idleNodes: measured ? (m.slurm?.size?.idleNodes ?? null) : null,
    },
  };
}

/** The use of all machines over the last `hours`, or of one. Read a little more often than it is sampled, so that the latest sample is never two intervals old, which would look like a gap. */
export const useMachineHistory = (hours: number, machine?: string) => useApiQuery<MachineHistory>(withQuery(`${MACHINES}/history`, { hours, machine }), { poll: 0.8 * SAMPLE_MS });

/** One of the two charts that a machine has, small on its tile and large on its page. */
export interface MachineChart {
  data: CapacityData;
  /** The amounts of now, over the small one. */
  caption: string;
  /** What it shows. */
  label: string;
  /** Writes an amount on the axis. */
  format: (n: number) => string;
  /** Writes what its line and its area say of one time. */
  read: (line: number | null, area: number | null) => string;
}

/**
 * A machine's charts over the last `hours`, ending with what the machine list
 * says of it now; none of what it is not known to have any of. They are of its
 * cores and its memory: scheduled as the line, measured as the area. Nothing
 * is measured on a partition of a Slurm cluster. There the area under the cores
 * scheduled is those that run, and what is above it waits in Slurm; and the
 * second chart is of the nodes, all as the line and the idle ones as the area.
 * It does not tell of idle cores: where a node is given to one user as a
 * whole, others cannot have them.
 *
 * The head's clock may be ahead of this one: samples from now on are left out,
 * so that the last time is that of now alone.
 */
export function chartsOf(m: Machine, history: MachineHistory | undefined, hours: number): MachineChart[] {
  const to = Date.now();
  // Only its own entry: a machine may be named "constructor", which every object answers to.
  const past = history && Object.hasOwn(history.machines, m.name) ? history.machines[m.name] : undefined;
  const at = past ? history!.at.filter((t) => t < to) : [];
  const now = currentUse(m);
  const values = (key: Exclude<keyof MachineUse, "partition">) => [...(past?.[key].slice(0, at.length) ?? []), now[key]];
  const window = { times: [...at, to], from: to - hours * 3_600_000, to, sampleMs: SAMPLE_MS };
  const amount = (n: number) => `${num(n)} ${n === 1 ? "core" : "cores"}`;
  const coresOf = { caption: `${cores(m.usedCores)} / ${cores(m.capacity.cores)} cores`, format: amount };
  const said = (...parts: (string | false)[]) => parts.filter(Boolean).join(", ");

  let charts: MachineChart[];
  if (now.partition) {
    const { waitingCores, nodes, idleNodes } = now.partition;
    const inSlurm = (key: keyof typeof now.partition, latest: number | null) => [...(past?.partition?.[key].slice(0, at.length) ?? at.map(() => null)), latest];
    const scheduled = values("usedCores");
    const waiting = inSlurm("waitingCores", waitingCores);
    const running = scheduled.map((n, i) => (n === null || waiting[i] == null ? null : n - waiting[i]));
    charts = [
      {
        ...coresOf,
        data: { ...window, scheduled, measured: running, total: m.capacity.cores },
        label: "Cores scheduled and running over time",
        read: (all, run) => said(all !== null && `${amount(all)} scheduled`, all !== null && run !== null && all > run && `${num(all - run)} of them waiting in Slurm`),
      },
      {
        caption: `${count(idleNodes ?? 0)} of ${count(nodes ?? 0)} nodes idle`,
        data: { ...window, scheduled: inSlurm("nodes", nodes), measured: inSlurm("idleNodes", idleNodes), total: nodes ?? 0 },
        label: "Idle nodes over time",
        format: (n) => plural(n, "node"),
        read: (all, idle) => (all === null || idle === null ? "nodes not known" : `${count(idle)} of ${plural(all, "node")} idle`),
      },
    ];
  } else {
    charts = [
      {
        ...coresOf,
        data: { ...window, scheduled: values("usedCores"), measured: values("load1"), total: m.capacity.cores },
        label: "Cores scheduled and load over time",
        read: (scheduled, load) => said(scheduled !== null && `${amount(scheduled)} scheduled`, load === null ? "load not measured" : `load ${num(load)}`),
      },
      {
        caption: memoryShare(m.scheduledMemoryMb, m.capacity.memoryMb),
        data: { ...window, scheduled: values("scheduledMemoryMb"), measured: values("memoryInUseMb"), total: m.capacity.memoryMb },
        label: "Memory scheduled and in use over time",
        format: memory,
        read: (scheduled, used) => said(scheduled !== null && `${memory(scheduled)} scheduled`, used === null ? "use not measured" : `${memory(used)} in use`),
      },
    ];
  }
  return charts.filter((c) => c.data.total > 0);
}
