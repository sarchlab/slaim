import { expect, test, vi } from "vitest";
import { SAMPLE_MS } from "../api/hooks.ts";
import type { Machine, MachineHistory } from "../api/types.ts";
import { busy, partition } from "../test/machines.ts";
import { chartsOf } from "./machine.tsx";

/** The first chart, of the cores, and the second one, of the memory or all cores of the partition. */
const over = (m: Machine, history?: MachineHistory) => {
  const [first, second] = chartsOf(m, history, 6);
  return { cores: first!, other: second! };
};

test("a machine's use ends with what is so now, also when the head's clock is ahead", () => {
  const now = 1_800_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const history = {
      at: [now - SAMPLE_MS, now, now + SAMPLE_MS],
      machines: { "marin-1": { usedCores: [5, 6, 7], load1: [1, null, 3], scheduledMemoryMb: [10, 20, 30], memoryInUseMb: [1, 2, 3] } },
    };
    const m = busy(); // 2 cores and 20,480 MB scheduled, load 4.38, 18,432 MB in use
    const { cores, other: memory } = over(m, history);
    expect(cores.data).toMatchObject({ times: [now - SAMPLE_MS, now], scheduled: [5, 2], measured: [1, 4.38], from: now - 6 * 3_600_000, to: now, total: 8 });
    expect(memory.data).toMatchObject({ times: [now - SAMPLE_MS, now], scheduled: [10, 20_480], measured: [1, 18_432], to: now, total: 24_576 });
    // Without history, or without any of this machine, now is all there is.
    for (const none of [undefined, { at: history.at, machines: {} }]) expect(over(m, none).cores.data).toMatchObject({ times: [now], scheduled: [2], measured: [4.38] });
    // Nor is a name that every object answers to taken for samples.
    for (const name of ["constructor", "toString", "__proto__"]) expect(over(busy({ name }), { at: history.at, machines: {} }).cores.data).toMatchObject({ times: [now], scheduled: [2], measured: [4.38] });
  } finally {
    clock.mockRestore();
  }
});

test("a partition's cores are told by whether they run or wait in Slurm, and all those of the partition by whether anybody has them", () => {
  const now = 1_800_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const history = {
      at: [now - 2 * SAMPLE_MS, now - SAMPLE_MS],
      machines: { cluster: { usedCores: [6, 8], load1: [null, null], scheduledMemoryMb: [1, 1], memoryInUseMb: [null, null], partition: { waitingCores: [6, 2], takenCores: [null, 980] } } },
    };
    const { cores, other: all } = over(partition(), history); // 12 of 64 cores, 4 of them waiting; 276 of 1280 free
    expect(cores.data).toMatchObject({ scheduled: [6, 8, 12], measured: [0, 6, 8], total: 64 });
    expect(all.data).toMatchObject({ scheduled: [null, null, null], measured: [null, 980, 1004], total: 1280 });
    expect([cores.caption, all.caption]).toEqual(["Slaim 12 / 64", "all 1,004 / 1,280"]);
    expect([cores.read(12, 8), cores.read(8, 8), cores.read(1, 0)]).toEqual(["12 cores scheduled, 4 of them waiting in Slurm", "8 cores scheduled", "1 core scheduled, 1 of them waiting in Slurm"]);
    expect([all.read(null, 1004), all.read(null, null)]).toEqual(["1,004 of 1,280 cores taken", "not known what was taken"]);
    // Out of reach, nothing is known of what is taken there, nor if Slurm does not say.
    const { slurm } = partition();
    expect(chartsOf(partition({ status: "unreachable" }), history, 6)).toHaveLength(1);
    expect(chartsOf(partition({ slurm: { ...slurm!, size: { ...slurm!.size!, freeCores: null } } }), history, 6)).toHaveLength(1);
  } finally {
    clock.mockRestore();
  }
});
