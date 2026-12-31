import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { cacheScope } from "../src/executor/scripts.ts";
import type { Target } from "../src/executor/types.ts";
import { InputDelivery, inputDir } from "../src/inputs.ts";
import { tempDir } from "./helpers.ts";
import { LocalExecutor } from "./local-executor.ts";

it("shares verified uploads across partitions, keeps separate copies and isolates users, credentials and storage", async () => {
  const dataDir = tempDir();
  const executor = new LocalExecutor();
  const delivery = new InputDelivery(dataDir, executor, []);
  const target: Target = {
    host: "login", port: null, user: "ada", keyPath: "/alice/key", workDir: "slaim",
    transfer: { host: "data", port: null, owner: "alice", cluster: "hpc", limit: 1 },
    slurm: { partition: "short", setup: "sbatch() { :; }", account: null, sbatchArgs: null },
  };
  const second = { ...target, slurm: { ...target.slurm!, partition: "long" } };
  const send = (t: Target, id: number, content = "sim") => {
    const job = { id, user: t.transfer!.owner };
    const dir = inputDir(dataDir, job);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "src"), content);
    return delivery.deliver(t, job, { program: "src" });
  };
  const checks = vi.spyOn(executor, "missingInputs");
  const uploads = vi.spyOn(executor, "putInput");
  const [first, other] = await Promise.all([send(target, 1), send(second, 2)]);
  expect(first).toEqual(other);
  expect(checks).toHaveBeenCalledTimes(1);
  expect(uploads).toHaveBeenCalledTimes(1);
  await executor.startTask(target, { runDir: "a", command: "true", env: {}, inputs: first });
  writeFileSync(executor.dir("a/program"), "changed");
  await executor.startTask(second, { runDir: "b", command: "true", env: {}, inputs: other });
  expect(readFileSync(executor.dir("b/program"), "utf8")).toBe("sim");
  await send(second, 3);
  expect(uploads).toHaveBeenCalledTimes(1);

  const hash = first[0]!.hash;
  const path = executor.dir(`cache/${cacheScope(target)}/${hash}`);
  writeFileSync(path, "bad");
  await send(second, 4);
  expect(readFileSync(path, "utf8")).toBe("sim");
  expect(uploads).toHaveBeenCalledTimes(2);

  const t = target.transfer!;
  await Promise.all([
    send({ ...target, transfer: { ...t, owner: "bob" } }, 5),
    send({ ...target, keyPath: "/alice/another-key" }, 6),
    send({ ...target, workDir: "other" }, 7),
    send({ ...target, transfer: { ...t, cluster: "elsewhere" } }, 8),
    send(target, 9, "new"),
  ]);
  expect(uploads).toHaveBeenCalledTimes(7);
  await expect(executor.putInput(target, { hash, size: 3 }, Readable.from(["bad"]), new AbortController().signal)).rejects.toThrow("wrong SHA-256");
  expect(readFileSync(path, "utf8")).toBe("sim");
});
