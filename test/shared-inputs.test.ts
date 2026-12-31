import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { cacheScope } from "../src/executor/scripts.ts";
import type { Target } from "../src/executor/types.ts";
import { InputDelivery, inputDir } from "../src/inputs.ts";
import { tempDir } from "./helpers.ts";
import { LocalExecutor } from "./local-executor.ts";

/** Count remote hashes regardless of which digest tool is installed. */
class CountingExecutor extends LocalExecutor {
  constructor() {
    super();
    writeFileSync(join(this.home, "sha256sum"), `#!/bin/sh
echo digest >> "$HOME/digests"
PATH="\${PATH#*:}"
if command -v sha256sum >/dev/null; then exec sha256sum; else exec shasum -a 256; fi
`, { mode: 0o755 });
  }

  protected override argv(target: Target, args: string[] = [], command = "sh"): string[] {
    return super.argv(target, args, `PATH="$HOME:$PATH"; ${command}`);
  }

  hashes(): number {
    return readFileSync(join(this.home, "digests"), "utf8").trim().split("\n").length;
  }
}

function setup() {
  const dataDir = tempDir();
  const executor = new CountingExecutor();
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
  return { executor, target, second, send };
}

it("shares verified uploads across partitions without hashing each hit, and isolates users, credentials and storage", async () => {
  const { executor, target, second, send } = setup();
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
  expect(executor.hashes()).toBe(1);
  await send(second, 3);
  await send(target, 3);
  expect(executor.hashes()).toBe(1);
  expect(uploads).toHaveBeenCalledTimes(1);

  const t = target.transfer!;
  await Promise.all([
    send({ ...target, transfer: { ...t, owner: "bob" } }, 5),
    send({ ...target, keyPath: "/alice/another-key" }, 6),
    send({ ...target, workDir: "other" }, 7),
    send({ ...target, transfer: { ...t, cluster: "elsewhere" } }, 8),
    send(target, 9, "new"),
  ]);
  expect(uploads).toHaveBeenCalledTimes(6);
});

it("rejects changed content, unverified replacements and symlinks without replacing a valid file on upload failure", async () => {
  const { executor, target, second, send } = setup();
  const first = await send(target, 1);
  const hash = first[0]!.hash;
  const path = executor.dir(`cache/${cacheScope(target)}/${hash}`);
  writeFileSync(path, "bad");
  await send(second, 4);
  expect(readFileSync(path, "utf8")).toBe("sim");
  expect(executor.hashes()).toBe(2);

  // Between the two renames, even a file of the same length and timestamp
  // must not be accepted with the previous inode's verification record.
  const marker = `${path}.verified`;
  const file = { hash, size: 3 };
  const signal = new AbortController().signal;
  const missing = () => executor.missingInputs(target, [file], signal);
  writeFileSync(`${path}.new`, "bad");
  execFileSync("touch", ["-r", path, `${path}.new`]);
  renameSync(`${path}.new`, path);
  expect(await missing()).toEqual([hash]);
  await send(target, 4);
  expect(await missing()).toEqual([]);
  renameSync(path, `${path}.old`);
  symlinkSync(`${path}.old`, path);
  expect(await missing()).toEqual([hash]);
  renameSync(`${path}.old`, path);
  expect(await missing()).toEqual([]);
  renameSync(marker, `${marker}.old`);
  expect(await missing()).toEqual([hash]);
  symlinkSync(`${marker}.old`, marker);
  expect(await missing()).toEqual([hash]);
  renameSync(`${marker}.old`, marker);
  expect(await missing()).toEqual([]);
  expect(await executor.missingInputs(target, [{ hash, size: 2 }], signal)).toEqual([hash]);

  await expect(executor.putInput(target, { hash, size: 3 }, Readable.from(["bad"]), new AbortController().signal)).rejects.toThrow("wrong SHA-256");
  expect(readFileSync(path, "utf8")).toBe("sim");
});

it("expires unused scoped files, verification records and interrupted uploads", async () => {
  const { executor, target, send } = setup();
  const hash = (await send(target, 1))[0]!.hash;
  const path = executor.dir(`cache/${cacheScope(target)}/${hash}`);
  const marker = `${path}.verified`;
  const dir = executor.dir(`cache/${cacheScope(target)}`);
  const part = `${path}.0123456789abcdef.part`;
  for (const p of [part, `${part}.verified`]) writeFileSync(p, "interrupted");
  for (const p of [part, `${part}.verified`, path, marker]) utimesSync(p, 1, 1);
  await send(target, 10, "extra");
  expect(readdirSync(dir).filter((name) => name.startsWith(hash))).toEqual([]);
});
