import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testCluster, type TestCluster } from "./helpers.ts";

const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const path = (data: string) => "/api/artifacts/" + digest(data);
const length = (data: string) => ({ "content-length": String(Buffer.byteLength(data)) });
let c: TestCluster;
beforeEach(() => {
  c = testCluster();
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(async () => {
  await c.slaim.stop();
  vi.useRealTimers();
});
const put = (user: string, data: string) => c.api(user, "PUT", path(data), data, length(data));
const head = (user: string, data: string) => c.api(user, "HEAD", path(data));
const blobs = () => join(c.dataDir, "artifacts");
const DAY = 86400000;

describe("reusable task source inputs", () => {
  it("gives CI a revocable upload token without account or job access", async () => {
    const { id, token } = (await c.api("alice", "POST", "/api/tokens", { name: "CI", kind: "upload" })).body;
    const auth = { authorization: "Bearer " + token };
    expect(JSON.stringify((await c.api("alice", "GET", "/api/tokens")).body)).not.toContain(token);
    const data = "binary\0example";
    const url = path(data);
    expect((await c.api(null, "HEAD", url, undefined, auth)).status).toBe(404);
    expect(await c.api(null, "PUT", url, data, { ...auth, ...length(data) })).toMatchObject({ status: 201, body: { sha256: digest(data), size: data.length } });
    const hit = await c.api(null, "HEAD", url, undefined, auth);
    expect(hit.status).toBe(200);
    expect(hit.headers.get("etag")).toBe('"' + digest(data) + '"');
    expect(hit.headers.get("content-length")).toBe(String(data.length));
    for (const [method, p] of [["POST", "/api/jobs"], ["POST", "/api/tokens"], ["GET", "/api/me"], ["GET", "/api/jobs/1/inputs/foo"]] as const) {
      expect((await c.api(null, method, p, undefined, auth)).status).toBe(401);
    }
    expect((await c.api("alice", "GET", url)).status).toBe(405);
    await c.api("alice", "DELETE", "/api/tokens/" + id);
    expect((await c.api(null, "HEAD", url, undefined, auth)).status).toBe(401);
    expect((await head("alice", data)).status).toBe(200);
  });

  it("checks the actual bytes including on a retry and never publishes a partial file", async () => {
    const url = path("abc");
    expect((await c.api("alice", "PUT", url, "abc")).status).toBe(411);
    for (const data of ["ab", "abcd", "xyz"]) expect((await c.api("alice", "PUT", url, data, length("abc"))).status).toBe(400);
    expect((await c.api("alice", "PUT", url.toUpperCase().replace("/API/ARTIFACTS", "/api/artifacts"), "abc", length("abc"))).status).toBe(400);
    expect(readdirSync(blobs())).toEqual([]);
    await put("alice", "abc");
    expect((await c.api("alice", "PUT", url, "xyz", length("xyz"))).status).toBe(400);
    expect(readFileSync(join(blobs(), digest("abc")), "utf8")).toBe("abc");
    expect((await put("alice", "")).status).toBe(201);
  });

  it("charges each owner once, even with concurrent writers, and limits only new bytes", async () => {
    const url = "/api/admin/users/alice";
    expect((await c.api("bob", "PUT", url, { artifactQuotaBytes: 4 })).status).toBe(403);
    expect((await c.api("admin", "PUT", url, { artifactQuotaBytes: -1 })).status).toBe(400);
    expect((await c.api("admin", "PUT", url, { artifactQuotaBytes: 4 })).body).toMatchObject({ artifactQuotaBytes: 4, artifactBytes: 0 });
    await head("alice", "abc");
    const results = await Promise.all([put("alice", "abc"), put("alice", "abc"), put("alice", "def")]);
    expect(results.map((r) => r.status)).toEqual([201, 200, 413]);
    expect((await head("bob", "abc")).status).toBe(404);
    expect((await head("admin", "abc")).status).toBe(404);
    expect((await put("bob", "abc")).status).toBe(201);
    expect(readdirSync(blobs())).toEqual([digest("abc")]);
    const users = (await c.api("admin", "GET", "/api/admin/users")).body;
    expect(users).toContainEqual(expect.objectContaining({ login: "bob", artifactBytes: 3, artifactQuotaBytes: 50 * 1024 ** 3 }));
    expect(users).toContainEqual(expect.objectContaining({ login: "alice", artifactBytes: 3, artifactQuotaBytes: 4 }));
    await c.api("admin", "PUT", url, { artifactQuotaBytes: 0 });
    expect((await put("alice", "abc")).status).toBe(200);
    expect((await put("alice", "z")).status).toBe(413);
  });

  it("does not let a user who was removed back in when their quota is changed", async () => {
    expect((await c.api("admin", "DELETE", "/api/admin/users/alice")).status).toBe(200);
    expect((await c.api("admin", "PUT", "/api/admin/users/alice", { artifactQuotaBytes: 4 })).status).toBe(404);
    expect(c.slaim.store.getUser("alice")).toBeUndefined();
    expect((await c.api("admin", "PUT", "/api/admin/users/alice", {})).status).toBe(200); // to add them is another thing
    expect(c.slaim.store.artifactUsage("alice").artifactQuotaBytes).toBe(50 * 1024 ** 3);
  });

  it("allows a new upload that exactly fits while a duplicate upload is still streaming", async () => {
    await c.api("admin", "PUT", "/api/admin/users/alice", { artifactQuotaBytes: 6 });
    await put("alice", "abc");
    const { token } = (await c.api("alice", "POST", "/api/tokens", { name: "CI", kind: "upload" })).body;
    let start!: (controller: ReadableStreamDefaultController<Uint8Array>) => void;
    const reading = new Promise<ReadableStreamDefaultController<Uint8Array>>((ready) => { start = ready; });
    // No prefetch. The first pull means the duplicate holds its reservation.
    const body = new ReadableStream<Uint8Array>({ pull: start }, { highWaterMark: 0 });
    const duplicate = c.slaim.app.request(path("abc"), {
      method: "PUT", headers: { authorization: "Bearer " + token, ...length("abc") }, body, duplex: "half",
    } as RequestInit);
    const send = await reading;
    const next = await put("alice", "def");
    send.enqueue(new TextEncoder().encode("abc"));
    send.close();
    expect((await duplicate).status).toBe(200);
    expect(next.status).toBe(201);
    expect(c.slaim.store.artifactUsage("alice").artifactBytes).toBe(6);
  });

  it("expires the owners independently, survives restart and cleans incomplete and orphan files", async () => {
    await put("alice", "abc");
    await put("bob", "abc");
    writeFileSync(join(blobs(), digest("x")), "x");
    writeFileSync(join(blobs(), "0".repeat(32) + ".part"), "");
    vi.setSystemTime(Date.now() + 29 * DAY);
    await head("alice", "abc");
    await c.slaim.stop();
    c = testCluster({ dataDir: c.dataDir });
    vi.setSystemTime(Date.now() + 2 * DAY);
    c.slaim.sources.look();
    expect((await head("bob", "abc")).status).toBe(404);
    expect((await head("alice", "abc")).status).toBe(200);
    expect(readdirSync(blobs())).toEqual([digest("abc")]);
    vi.setSystemTime(Date.now() + 30 * DAY);
    c.slaim.sources.look();
    expect(readdirSync(blobs())).toEqual([]);
  });

  it("keeps unused files for as many days as an admin says, also those that are there already", async () => {
    const url = "/api/admin/settings/artifacts";
    expect((await c.api("alice", "PUT", url, { retentionDays: 90 })).status).toBe(403);
    for (const retentionDays of [0, -1, "90"]) expect((await c.api("admin", "PUT", url, { retentionDays })).status).toBe(400);
    await put("alice", "abc");
    expect((await c.api("admin", "PUT", url, { retentionDays: 90 })).body.artifacts).toEqual({ retentionDays: 90 });
    vi.setSystemTime(Date.now() + 80 * DAY);
    c.slaim.sources.look();
    expect(readdirSync(blobs())).toEqual([digest("abc")]);
    await put("alice", "def");
    await c.api("admin", "PUT", url, { retentionDays: 7 });
    vi.setSystemTime(Date.now() + 6 * DAY);
    c.slaim.sources.look();
    expect(readdirSync(blobs())).toEqual([digest("def")]);
    expect((await c.api("admin", "GET", "/api/admin/audit")).body[0]).toMatchObject({ user: "admin", key: "artifacts.retentionDays", oldValue: "90", newValue: "7" });
  });
});
