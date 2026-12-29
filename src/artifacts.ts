import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HTTPException } from "hono/http-exception";
import type { Store } from "./db.ts";
import type { SettingsMap } from "./settings.ts";

export const SHA256 = /^[0-9a-f]{64}$/;
const DAY = 24 * 60 * 60 * 1000;

/** Immutable job inputs. Only the head opens a blob, after checking ownership or a job binding. */
export class Artifacts {
  private dir: string;
  private store: Store;
  private options: () => SettingsMap["artifacts"];
  /** Quota reservations for new bytes only. A retry of a digest waits for the original. */
  private pending = new Map<string, { user: string; reserved: number; staged: string; done: Promise<void> }>();

  constructor(store: Store, dataDir: string, options: () => SettingsMap["artifacts"]) {
    this.store = store;
    this.options = options;
    this.dir = join(dataDir, "artifacts");
    mkdirSync(this.dir, { mode: 0o700, recursive: true });
  }

  private file(sha256: string): string {
    if (!SHA256.test(sha256)) throw new Error("invalid artifact digest");
    return join(this.dir, sha256);
  }

  /** Private to InputDelivery. No digest in a task's own input paths can select a blob. */
  input(jobId: number, path: string): { file: string; sha256: string } | undefined {
    const sha256 = this.store.artifactInput(jobId, path);
    return sha256 ? { file: this.file(sha256), sha256 } : undefined;
  }

  size(user: string, sha256: string): number | undefined {
    const size = this.store.artifactSize(user, sha256);
    if (size === undefined) return;
    const stat = statSync(this.file(sha256), { throwIfNoEntry: false });
    return stat?.isFile() && stat.size === size ? size : undefined;
  }

  /** On startup and periodically. A crash can leave an unfinished upload or a complete, unowned blob. */
  clean(): void {
    const keep = this.store.pruneArtifacts(Date.now() - this.options().retentionDays * DAY);
    for (const { staged } of this.pending.values()) keep.add(staged);
    for (const name of readdirSync(this.dir)) {
      if (!keep.has(name) && (SHA256.test(name) || /^[a-f0-9]{32}\.part$/.test(name))) rmSync(join(this.dir, name), { force: true });
    }
  }

  private checkQuota(user: string, size: number, reserved: number): void {
    const { artifactBytes, artifactQuotaBytes } = this.store.artifactUsage(user);
    if (size + reserved > artifactQuotaBytes - artifactBytes) throw new HTTPException(413, { message: "artifact quota exceeded" });
  }

  async put(user: string, sha256: string, req: Request, authorized: () => boolean): Promise<{ size: number; created: boolean }> {
    const length = req.headers.get("content-length");
    if (length === null) throw new HTTPException(411, { message: "Content-Length required" });
    const size = Number(length);
    if (!/^\d+$/.test(length) || !Number.isSafeInteger(size)) throw new HTTPException(400, { message: "invalid Content-Length" });
    const key = user + ":" + sha256;
    while (this.pending.has(key)) await this.pending.get(key)!.done;
    const existing = this.store.artifactSize(user, sha256);
    if (existing !== undefined && existing !== size) throw new HTTPException(400, { message: "wrong length for this SHA-256" });
    if (existing === undefined) {
      let reserved = 0;
      for (const pending of this.pending.values()) if (pending.user === user) reserved += pending.reserved;
      this.checkQuota(user, size, reserved);
    }
    const staged = randomBytes(16).toString("hex") + ".part";
    const file = join(this.dir, staged);
    let resolve!: () => void;
    const done = new Promise<void>((ready) => { resolve = ready; });
    this.pending.set(key, { user, reserved: existing === undefined ? size : 0, staged, done });
    try {
      await receive(req, file, sha256, size);
      return this.store.transaction(() => {
        // Either the quota or the credential could have changed while the body came in.
        if (!authorized()) throw new HTTPException(401, { message: "invalid token" });
        const created = this.store.artifactSize(user, sha256) === undefined;
        if (created) this.checkQuota(user, size, 0);
        // The same digest always names the same verified bytes, even across owners.
        renameSync(file, this.file(sha256));
        this.store.recordArtifact(user, sha256, size);
        return { size, created };
      });
    } finally {
      this.pending.delete(key);
      resolve();
      rmSync(file, { force: true });
    }
  }
}

async function receive(req: Request, file: string, sha256: string, size: number): Promise<void> {
  const hash = createHash("sha256");
  let bytes = 0;
  const verify = new Transform({
    transform(chunk: Buffer, _, done) {
      bytes += chunk.length;
      if (bytes > size) return done(new Error("too many bytes"));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(req.body ? Readable.fromWeb(req.body as never) : Readable.from([]), verify, createWriteStream(file, { flags: "wx", mode: 0o600 }));
  } catch {
    throw new HTTPException(400, { message: "could not receive artifact" });
  }
  if (bytes !== size || hash.digest("hex") !== sha256) throw new HTTPException(400, { message: "artifact length or SHA-256 mismatch" });
}
