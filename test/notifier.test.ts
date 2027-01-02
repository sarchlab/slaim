import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dir, job, newJob, startOn, testCluster, type TestCluster } from "./helpers.ts";
import { startMailServer } from "./mail-server.ts";
import { call, say, scripted } from "./model.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOTIFICATIONS = "/api/notifications";
const WEBHOOK = `${NOTIFICATIONS}/webhook`;
const MAIL = `${NOTIFICATIONS}/mail`;
const MAIL_SETTINGS = "/api/admin/settings/mail";

/** What to undo after a test. */
const endings: (() => unknown)[] = [];
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(async () => {
  for (const end of endings.splice(0).reverse()) await end();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

function cluster(options: Parameters<typeof testCluster>[0] = {}): TestCluster {
  const c = testCluster(options);
  endings.push(() => c.slaim.stop());
  return c;
}
/** Tells everybody what is due now. */
async function tell(c: TestCluster) {
  c.slaim.notifier.look();
  await c.slaim.notifier.settled();
}
const view = async (c: TestCluster, user = "alice") => (await c.api(user, "GET", NOTIFICATIONS)).body;

/** A service of a user's, which keeps what it was sent. `status` is what it answers. */
async function startService() {
  const service = { url: "", status: 200, before: () => {}, calls: [] as { headers: Record<string, string>; text: string; body: any }[] };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    service.calls.push({ headers: req.headers as Record<string, string>, text, body: JSON.parse(text) });
    service.before();
    res.writeHead(service.status, { location: "/elsewhere" }).end("thank you");
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  endings.push(() => (server.closeAllConnections(), new Promise((closed) => server.close(closed))));
  service.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/slaim`;
  return service;
}
/** As the Standard Webhooks have a receiver do it. */
const signed = (secret: string, { headers, text }: { headers: Record<string, string>; text: string }) =>
  `v1,${createHmac("sha256", Buffer.from(secret.split("_")[1]!, "base64")).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${text}`).digest("base64")}` === headers["webhook-signature"];

/** A new job's session. */
const jobSession = (c: TestCluster, over: Parameters<typeof newJob>[1]) => c.slaim.store.getJob(c.slaim.store.createJob(newJob(1, over)))!.sessionId;
const session = (c: TestCluster, text: string, user = "alice") => c.slaim.store.startSession(user, { text, token: null }).sessionId;
const asAgent = (c: TestCluster, sessionId: number, text: string, over: { question?: boolean; needsAction?: boolean } = {}) => c.slaim.store.addMessage(sessionId, { text, ...over });

describe("a webhook", () => {
  /** With alice's webhook and her job 1, which has one task, in session 1. */
  async function hooked(options: Parameters<typeof testCluster>[0] = {}) {
    const c = cluster(options);
    const service = await startService();
    const { status, body } = await c.api("alice", "PUT", WEBHOOK, { url: service.url });
    expect(status).toBe(200);
    c.slaim.store.createJob(newJob(1, { name: "sweep" }));
    return { c, service, secret: body.secret as string, store: c.slaim.store };
  }

  it("is told what the policy agent writes to its user, signed, and nothing else", async () => {
    const { c, service, secret, store } = await hooked();
    expect(secret).toMatch(/^whsec_[\w+/]{43}=$/);
    expect(await view(c)).toEqual({ webhook: { url: service.url, deliveredAt: null, error: null, waiting: 0 }, mail: null });
    store.addMessage(1, { author: "alice", text: "hello" });
    asAgent(c, jobSession(c, { user: "bob" }), "to bob");
    const sessionId = session(c, "keep off m1", "ALICE");
    const at = Date.now();
    asAgent(c, 1, "m1 lacks c++filt", { needsAction: true });
    asAgent(c, sessionId, "Until when?", { question: true });
    await tell(c);
    expect(service.calls.map((x) => x.body)).toEqual([
      { type: "message", timestamp: new Date(at).toISOString(), data: { id: expect.any(Number), sessionId: 1, jobId: 1, jobName: "sweep", text: "m1 lacks c++filt", question: false, needsAction: true, at, url: "http://head.test/jobs/1" } },
      { type: "message", timestamp: expect.any(String), data: { id: expect.any(Number), sessionId, jobId: null, jobName: null, text: "Until when?", question: true, needsAction: false, at: expect.any(Number), url: `http://head.test/agent/sessions/${sessionId}` } },
    ]);
    expect(service.calls.every((x) => signed(secret, x))).toBe(true);
    expect(signed(`whsec_${Buffer.from("another").toString("base64")}`, service.calls[0]!)).toBe(false);
    expect(await view(c)).toMatchObject({ webhook: { deliveredAt: expect.any(Number), error: null, waiting: 0 } });
    await tell(c);
    expect(service.calls).toHaveLength(2);
  });

  it("is told the end of a job once, however it ends", async () => {
    const { c, service, store } = await hooked();
    store.addMachine({ name: "m1", host: "m1", port: null, sshUser: "slaim", workDir: "slaim", labels: [], capCores: null, capMemoryMb: null, capGpus: null });
    const create = (n: number, over = {}) => store.createJob(newJob(n, over));
    const tasks = (jobId: number) => store.listTasks({ jobId, limit: -1 });
    const [one] = tasks(1);
    startOn(store, one!, "m1");
    store.finishTask(one!.id, 0);
    store.finishTask(one!.id, 0);
    // That shows the job as cancelled, but it ended as it did.
    store.cancelJob(1);
    store.closeJob(1);

    const mixed = create(3);
    const [a, b, d] = tasks(mixed);
    for (const t of [a!, b!]) startOn(store, t, "m1");
    store.finishTask(a!.id, 1);
    store.cancelTask(d!.id);
    await tell(c);
    expect(service.calls).toHaveLength(1);
    store.failUnstarted(store.getTask(b!.id)!, "no input file");

    const cancelled = create(2);
    store.cancelJob(cancelled);
    store.cancelJob(cancelled);
    const open = create(1, { acceptsTasks: true });
    store.cancelTask(tasks(open)[0]!.id);
    await tell(c);
    expect(service.calls).toHaveLength(3);
    store.closeJob(open);
    store.closeJob(open);
    store.cancelJob(create(1, { user: "bob" }));
    await tell(c);
    expect(service.calls.map(({ body: { type, data } }) => [type, data.id, data.state, data.taskCounts])).toEqual([
      ["job.ended", 1, "succeeded", { succeeded: 1 }],
      ["job.ended", mixed, "failed", { failed: 2, cancelled: 1 }],
      ["job.ended", cancelled, "cancelled", { cancelled: 2 }],
      ["job.ended", open, "cancelled", { cancelled: 1 }],
    ]);
    expect(service.calls[0]!.body.data).toMatchObject({ name: "sweep", sessionId: 1, url: "http://head.test/jobs/1" });
  });

  it("that fails is called again after longer and longer pauses, with the same things in the same order", async () => {
    const { c, service, secret } = await hooked();
    service.status = 500;
    asAgent(c, 1, "first");
    asAgent(c, 1, "second");
    const calls = () => service.calls.map((x) => x.body.data.text);
    await tell(c);
    expect(calls()).toEqual(["first"]);
    expect((await view(c)).webhook).toMatchObject({ error: "it answered 500", deliveredAt: null, waiting: 2 });
    for (const [pause, n] of [[MINUTE - 1, 1], [1, 2], [2 * MINUTE - 1, 2], [1, 3]] as const) {
      later(pause);
      await tell(c);
      expect(calls()).toHaveLength(n);
    }
    service.status = 302;
    later(HOUR);
    await tell(c);
    expect((await view(c)).webhook.error).toBe("it answered 302: Slaim does not follow redirects");
    service.status = 204;
    later(HOUR);
    await tell(c);
    expect(calls()).toEqual(["first", "first", "first", "first", "first", "second"]);
    const ids = service.calls.map((x) => x.headers["webhook-id"]);
    expect(new Set(ids.slice(0, 5)).size).toBe(1);
    expect(ids[5]).not.toBe(ids[0]);
    expect(new Set(service.calls.map((x) => x.headers["webhook-timestamp"])).size).toBe(5);
    expect(service.calls.every((x) => signed(secret, x))).toBe(true);
    expect((await view(c)).webhook).toMatchObject({ error: null, waiting: 0 });
    // All is well again: the next failure is followed by a short pause.
    service.status = 500;
    asAgent(c, 1, "third");
    await tell(c);
    later(MINUTE);
    await tell(c);
    expect(calls().slice(6)).toEqual(["third", "third"]);
  });

  it("gets a last attempt for what is older than a day, which is then dropped, and not what is newer", async () => {
    const { c, service } = await hooked();
    service.status = 500;
    asAgent(c, 1, "old");
    later(25 * HOUR);
    asAgent(c, 1, "new");
    await tell(c);
    expect(service.calls.map((x) => x.body.data.text)).toEqual(["old"]);
    expect((await view(c)).webhook.waiting).toBe(1);
  });

  it("still gets after a restart what it was not told before", async () => {
    const { c, service } = await hooked();
    asAgent(c, 1, "just before");
    await c.slaim.stop();
    endings.shift();
    const again = cluster({ dataDir: c.dataDir });
    await tell(again);
    expect(service.calls.map((x) => x.body.data.text)).toEqual(["just before"]);
  });

  it("can be set anew, and then gets what waited at once, signed with the new secret; removed, it gets nothing", async () => {
    const { c, service, secret } = await hooked();
    service.status = 401;
    asAgent(c, 1, "first");
    await tell(c);
    const other = await startService();
    const { body } = await c.api("alice", "PUT", WEBHOOK, { url: other.url });
    expect(body).toMatchObject({ webhook: { url: other.url, error: null, waiting: 1 }, secret: expect.stringMatching(/^whsec_/) });
    expect(body.secret).not.toBe(secret);
    await tell(c);
    expect(other.calls.map((x) => signed(body.secret, x))).toEqual([true]);
    expect(JSON.stringify(await view(c))).not.toContain("whsec_");
    asAgent(c, 1, "second");
    expect((await c.api("alice", "DELETE", WEBHOOK)).body).toEqual({ webhook: null, mail: null });
    await c.api("alice", "PUT", WEBHOOK, { url: other.url });
    await tell(c);
    expect(other.calls).toHaveLength(1);
  });

  it("that is replaced during a call leaves what was sent to the one that comes after it", async () => {
    const { c, service } = await hooked();
    const other = await startService();
    for (const status of [200, 500]) {
      await c.api("alice", "PUT", WEBHOOK, { url: service.url });
      service.status = status;
      service.before = () => void c.slaim.notifier.setWebhook("alice", other.url);
      asAgent(c, 1, `answered ${status}`);
      await tell(c);
    }
    expect(other.calls.map((x) => x.body.data.text)).toEqual(["answered 200", "answered 500"]);
    expect((await view(c)).webhook).toMatchObject({ url: other.url, error: null, waiting: 0 });
  });

  it("is sent a test on demand, which tells why it does not work, and ends the pause", async () => {
    const { c, service, secret } = await hooked();
    const test = (user = "alice") => c.api(user, "POST", `${WEBHOOK}/test`);
    expect((await test()).body).toEqual({ ok: true });
    expect(service.calls[0]!.body).toEqual({ type: "test", timestamp: expect.any(String), data: { text: "This is a test from Slaim." } });
    expect(signed(secret, service.calls[0]!)).toBe(true);
    service.status = 500;
    asAgent(c, 1, "first");
    await tell(c);
    expect((await test()).body).toEqual({ ok: false, error: "it answered 500" });
    service.status = 200;
    await tell(c);
    expect(service.calls).toHaveLength(3);
    await test();
    await tell(c);
    expect(service.calls.at(-1)!.body.data.text).toBe("first");
    expect((await test("bob")).status).toBe(404);
  });

  it("that cannot be reached is not in the way of another user's", async () => {
    const { c, service } = await hooked();
    await c.api("bob", "PUT", WEBHOOK, { url: "http://127.0.0.1:1/" });
    asAgent(c, jobSession(c, { user: "bob" }), "to bob");
    asAgent(c, 1, "to alice");
    await tell(c);
    expect(service.calls).toHaveLength(1);
    expect((await view(c, "bob")).webhook.error).toContain("ECONNREFUSED");
  });

  it("must be at a public https address", async () => {
    const c = cluster();
    c.slaim.notifier["outside"]["anywhere"] = false;
    for (const url of ["http://example.com/", "ftp://example.com", "example.com", "https://me:pw@example.com/", ""]) {
      expect((await c.api("alice", "PUT", WEBHOOK, { url })).status, url).toBe(400);
    }
    expect(await view(c)).toEqual({ webhook: null, mail: null });
  });

  it("goes with its user", async () => {
    const { c, service } = await hooked();
    asAgent(c, 1, "first");
    expect((await c.api("admin", "DELETE", "/api/admin/users/alice")).status).toBe(200);
    await tell(c);
    expect(service.calls).toEqual([]);
    expect(c.slaim.store.toTell("webhook")).toEqual([]);
  });
});

describe("mail", () => {
  const ADDRESS = "alice@example.com";
  /** With a mail server and alice's job 1. */
  async function withServer(options: Parameters<typeof testCluster>[0] = {}) {
    const c = cluster(options);
    const server = await startMailServer();
    endings.push(server.close);
    expect((await c.api("admin", "PUT", MAIL_SETTINGS, { host: "127.0.0.1", port: server.port, from: "slaim@example.com" })).status).toBe(200);
    c.slaim.store.createJob(newJob(1, { name: "sweep" }));
    return { c, server, store: c.slaim.store };
  }
  const codeIn = (text: string) => /account\?confirm=(\S+)/.exec(text)![1]!;
  /** The same, and alice's address is confirmed. */
  async function confirmed(options: Parameters<typeof testCluster>[0] = {}) {
    const all = await withServer(options);
    await all.c.api("alice", "PUT", MAIL, { address: ADDRESS });
    expect((await all.c.api("alice", "POST", `${MAIL}/confirm`, { code: codeIn(all.server.mails.pop()!.text) })).body.mail).toEqual({ address: ADDRESS, asked: null, error: null });
    return all;
  }

  it("is not on offer without a server", async () => {
    const c = cluster();
    expect((await view(c)).mail).toBeNull();
    expect((await c.api("alice", "PUT", MAIL, { address: ADDRESS })).status).toBe(409);
  });

  it("goes to an address only once its user has come back with the code that was sent there, within a day", async () => {
    const { c, server } = await withServer();
    const ask = (address: string, user = "alice") => c.api(user, "PUT", MAIL, { address });
    const confirm = (code: string, user = "alice") => c.api(user, "POST", `${MAIL}/confirm`, { code });
    expect((await ask("no address")).status).toBe(400);
    expect((await ask("a@example.com, b@example.com")).status).toBe(400);
    expect((await ask(ADDRESS)).body.mail).toEqual({ address: null, asked: ADDRESS, error: null });
    expect(server.mails).toEqual([{ from: "slaim@example.com", to: ADDRESS, subject: "Confirm your address for Slaim", text: expect.stringContaining("alice on http://head.test wants") }]);
    const first = codeIn(server.mails[0]!.text);
    asAgent(c, 1, "do something", { needsAction: true });
    later(HOUR);
    await tell(c);
    expect(server.mails).toHaveLength(1);

    expect((await confirm(first, "bob")).status).toBe(409);
    expect((await confirm("")).status).toBe(409);
    later(24 * HOUR);
    expect((await confirm(first)).status).toBe(409);
    await ask("other@example.com");
    await ask(ADDRESS);
    const [, other, last] = server.mails.map((m) => codeIn(m.text));
    expect((await confirm(other!)).status).toBe(409);
    expect((await confirm(last!)).body.mail).toEqual({ address: ADDRESS, asked: null, error: null });
    expect((await confirm(last!)).status).toBe(409);

    // Until another one is confirmed, mail goes where it went.
    expect((await ask("new@example.com")).body.mail).toEqual({ address: ADDRESS, asked: "new@example.com", error: null });
    for (let i = 0; i < 2; i++) expect((await ask("new@example.com")).status).toBe(200);
    expect((await ask("new@example.com")).status).toBe(429);
    expect((await ask("bob@example.com", "bob")).status).toBe(200);
    later(HOUR + 1);
    expect((await ask("new@example.com")).status).toBe(200);
  });

  it("goes out for a question without a reply after 10 minutes, and for what needs somebody after one; for nothing else", async () => {
    const { c, server, store } = await confirmed();
    const sessionId = session(c, "keep off m1");
    asAgent(c, 1, "all is well");
    asAgent(c, sessionId, "Until when?\nAnd why?", { question: true });
    later(10 * MINUTE - 1);
    await tell(c);
    expect(server.mails).toEqual([]);
    later(1);
    await tell(c);
    expect(server.mails).toEqual([{ from: "slaim@example.com", to: ADDRESS, subject: `Slaim asks about session ${sessionId}`, text: expect.any(String) }]);
    expect(server.mails[0]!.text.split("\n\n---\n\n")).toEqual([
      `Question about session ${sessionId}:\n\nUntil when?\nAnd why?\n\nAnswer it at http://head.test/agent/sessions/${sessionId}`,
      expect.stringContaining("http://head.test/account"),
    ]);
    later(HOUR);
    asAgent(c, 1, "m1 lacks c++filt", { needsAction: true });
    later(MINUTE - 1);
    await tell(c);
    expect(server.mails).toHaveLength(1);
    later(1);
    await tell(c);
    expect(server.mails[1]).toMatchObject({ subject: "Slaim needs you for job 1 “sweep”", text: expect.stringContaining("Message about job 1 “sweep”:\n\nm1 lacks c++filt\n\nSee it at http://head.test/jobs/1") });
    await tell(c);
    expect(server.mails).toHaveLength(2);
    expect(store.toTell("mail")).toEqual([]);
  });

  it("comes once in 10 minutes at most, with all that is due, and not with what somebody has replied to", async () => {
    const { c, server, store } = await confirmed();
    const sessions = Array.from({ length: 4 }, (_, i) => session(c, `wish ${i}`));
    asAgent(c, 1, "one", { needsAction: true });
    asAgent(c, sessions[0]!, "two", { needsAction: true });
    later(MINUTE);
    await tell(c);
    expect(server.mails.map((m) => m.subject)).toEqual(["2 messages from Slaim need you"]);
    asAgent(c, 1, "three", { needsAction: true });
    asAgent(c, sessions[1]!, "four?", { question: true });
    asAgent(c, sessions[2]!, "five", { needsAction: true });
    asAgent(c, sessions[3]!, "six?", { question: true });
    later(5 * MINUTE);
    await tell(c);
    expect(server.mails).toHaveLength(1);
    store.addMessage(sessions[2]!, { author: "alice", text: "done" });
    store.endSession(sessions[3]!, "withdrawn", "x");
    later(5 * MINUTE);
    await tell(c);
    const text = server.mails[1]!.text;
    expect(["three", "four?", "five", "six?"].filter((t) => text.includes(t))).toEqual(["three", "four?"]);
    expect(store.toTell("mail")).toEqual([]);
  });

  it("treats a question as one, also if it is marked as well, and is not sent sooner by confirming an address again", async () => {
    const { c, server, store } = await confirmed();
    const [first, second] = [session(c, "wish 1"), session(c, "wish 2")];
    asAgent(c, first, "one?", { question: true, needsAction: true });
    asAgent(c, second, "two?", { question: true, needsAction: true });
    later(5 * MINUTE);
    await tell(c);
    expect(server.mails).toEqual([]);
    store.endSession(first, "withdrawn", "x");
    later(5 * MINUTE);
    await tell(c);
    expect(server.mails.map((m) => m.subject)).toEqual([`Slaim asks about session ${second}`]);
    await c.api("alice", "PUT", MAIL, { address: ADDRESS });
    await c.api("alice", "POST", `${MAIL}/confirm`, { code: codeIn(server.mails.pop()!.text) });
    asAgent(c, 1, "three", { needsAction: true });
    later(MINUTE);
    await tell(c);
    expect(server.mails).toHaveLength(1);
    later(9 * MINUTE);
    await tell(c);
    expect(server.mails).toHaveLength(2);
  });

  it("is cut where messages are long or many, and a name cannot break its subject", async () => {
    const { c, server } = await confirmed();
    asAgent(c, jobSession(c, { name: "a\r\nBcc: eve@example.com" }), "x".repeat(4000), { needsAction: true });
    later(MINUTE);
    await tell(c);
    expect(server.mails[0]!.subject).toMatch(/^Slaim needs you for job 2 “a Bcc: eve@example.com”$/);
    expect(server.mails[0]!.text).toContain(`${"x".repeat(1500)}…\n`);
    for (let i = 0; i < 23; i++) asAgent(c, 1, `message ${i}`, { needsAction: true });
    later(HOUR);
    await tell(c);
    expect(server.mails[1]!.text).toContain("message 19\n");
    expect(server.mails[1]!.text).not.toContain("message 20\n");
    expect(server.mails[1]!.text).toContain("3 more are on the website: http://head.test");
  });

  it("waits while the server fails, for everybody, and the admins see why; what is a day old is then dropped", async () => {
    const { c, server } = await confirmed();
    const status = async () => (await c.api("admin", "GET", "/api/admin/settings")).body.mailStatus;
    asAgent(c, 1, "one", { needsAction: true });
    later(MINUTE);
    server.refuse["MAIL FROM"] = "550 sender not verified";
    await tell(c);
    expect(await status()).toEqual({ sentAt: expect.any(Number), error: expect.stringContaining("550 sender not verified") });
    expect((await view(c)).mail.error).toBeNull();
    delete server.refuse["MAIL FROM"];
    await tell(c);
    expect(server.mails).toEqual([]);
    later(MINUTE);
    await tell(c);
    expect(server.mails).toHaveLength(1);
    expect(await status()).toEqual({ sentAt: Date.now(), error: null });

    later(HOUR);
    asAgent(c, 1, "two", { needsAction: true });
    later(25 * HOUR);
    asAgent(c, 1, "three", { needsAction: true });
    server.refuse["DATA"] = "451 try later";
    await tell(c);
    delete server.refuse["DATA"];
    // A test that goes through ends the pause.
    expect((await c.api("admin", "POST", `${MAIL_SETTINGS}/test`, { to: "admin@example.com" })).body).toEqual({ ok: true });
    later(MINUTE);
    await tell(c);
    expect(server.mails.slice(1).map((m) => [m.to, m.text.includes("two"), m.text.includes("three")])).toEqual([["admin@example.com", false, false], [ADDRESS, false, true]]);
  });

  it("that the server does not take for one address is told that user, and the others' goes on", async () => {
    const { c, server, store } = await confirmed();
    await c.api("bob", "PUT", MAIL, { address: "bob@example.com" });
    await c.api("bob", "POST", `${MAIL}/confirm`, { code: codeIn(server.mails.pop()!.text) });
    server.refuse[`RCPT TO:<${ADDRESS}>`] = "550 no such mailbox";
    asAgent(c, 1, "one", { needsAction: true });
    asAgent(c, jobSession(c, { user: "bob" }), "two", { needsAction: true });
    later(MINUTE);
    await tell(c);
    expect(server.mails.map((m) => m.to)).toEqual(["bob@example.com"]);
    expect((await view(c)).mail.error).toContain("550 no such mailbox");
    expect((await c.api("admin", "GET", "/api/admin/settings")).body.mailStatus.error).toBeNull();
    expect(store.toTell("mail")).toEqual([]);
    // Nor is one confirmed that cannot be reached. A link that was sent before stays good.
    await c.api("alice", "PUT", MAIL, { address: "new@example.com" });
    server.refuse["RCPT TO:<x@"] = "550 no such mailbox";
    expect(await c.api("alice", "PUT", MAIL, { address: "x@example.com" })).toMatchObject({ status: 502, body: { error: expect.stringContaining("550 no such mailbox") } });
    expect((await c.api("alice", "POST", `${MAIL}/confirm`, { code: codeIn(server.mails.pop()!.text) })).body.mail).toMatchObject({ address: "new@example.com", asked: null });
  });

  it("tells a user only that the server fails, and the admins why, without the password in any form", async () => {
    const { c, server } = await withServer();
    c.slaim.settings.update("mail", { username: "me", password: "smtp-key-0123456789" }, "admin");
    const encoded = ["smtp-key-0123456789", "\0me\0smtp-key-0123456789"].map((x) => Buffer.from(x).toString("base64"));
    server.refuse["EHLO"] = `554 not for ${encoded.join(" or ")}`;
    server.refuse["HELO"] = server.refuse["EHLO"]!;
    const { status, body } = await c.api("alice", "PUT", MAIL, { address: ADDRESS });
    expect([status, body.error]).toEqual([502, "the mail could not be sent: the mail server does not work: an admin sees why on the Admin page"]);
    expect((await view(c)).mail).toEqual({ address: null, asked: null, error: null });
    const { error } = (await c.api("admin", "GET", "/api/admin/settings")).body.mailStatus;
    expect(error).toContain("554 not for [API key] or [API key]");
  });

  it("stops once the user removes the address, or the admin the server; nothing is sent later about the time between", async () => {
    const { c, server, store } = await confirmed();
    asAgent(c, 1, "one", { needsAction: true });
    await c.api("alice", "DELETE", MAIL);
    expect(store.toTell("mail")).toEqual([]);
    asAgent(c, 1, "two", { needsAction: true });
    expect(store.toTell("mail")).toEqual([]);
    await c.api("alice", "PUT", MAIL, { address: ADDRESS });
    await c.api("alice", "POST", `${MAIL}/confirm`, { code: codeIn(server.mails.pop()!.text) });
    asAgent(c, 1, "three", { needsAction: true });
    await c.api("admin", "PUT", MAIL_SETTINGS, { host: null, port: null, from: null });
    expect((await view(c)).mail).toBeNull();
    await tell(c);
    await c.api("admin", "PUT", MAIL_SETTINGS, { host: "127.0.0.1", port: server.port, from: "slaim@example.com" });
    later(HOUR);
    await tell(c);
    expect(server.mails).toEqual([]);
    expect((await view(c)).mail.address).toBe(ADDRESS);
  });

  it("never gives the password to a server without encryption, nor shows it", async () => {
    const { c, server } = await withServer();
    const password = "smtp-key-0123456789";
    const put = (body: object) => c.api("admin", "PUT", MAIL_SETTINGS, body);
    const saved = await put({ username: "me", password });
    expect(saved.body.mail).toEqual({ host: "127.0.0.1", port: server.port, from: "slaim@example.com", username: "me", hasPassword: true });
    server.said.length = 0;
    const { body } = await c.api("admin", "POST", `${MAIL_SETTINGS}/test`, { to: "admin@example.com" });
    expect(body).toEqual({ ok: false, error: expect.stringMatching(/STARTTLS/) });
    expect(server.mails).toEqual([]);
    expect(server.said.some((line) => line.startsWith("AUTH"))).toBe(false);
    const audit = (await c.api("admin", "GET", "/api/admin/audit")).body;
    expect(audit.find((e: any) => e.key === "mail.password")).toMatchObject({ oldValue: "(not set)", newValue: "****" });
    expect(JSON.stringify([saved.body, audit])).not.toContain(password);
  });
});

describe("the mail server's settings", () => {
  it("are taken only as a whole, and keep the password only for the same server", async () => {
    const c = cluster();
    const put = (body: object) => c.api("admin", "PUT", MAIL_SETTINGS, body);
    const whole = { host: "smtp.example.com", from: "slaim@example.com", username: "me", password: "key" };
    for (const body of [{ host: "smtp.example.com" }, { from: whole.from }, { ...whole, password: undefined }, { ...whole, username: undefined }, { ...whole, from: "slaim" }, { ...whole, port: 0 }, { ...whole, host: "smtp.example.com/x" }]) {
      expect((await put(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await put(whole)).body.mail).toEqual({ host: whole.host, port: 587, from: whole.from, username: "me", hasPassword: true });
    expect((await put({ host: whole.host, port: 465, username: "you", from: "other@example.com" })).body.mail).toMatchObject({ port: 465, username: "you", hasPassword: true });
    expect(await put({ host: "smtp.example.org" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("password") } });
    expect(c.slaim.settings.get("mail")).toMatchObject({ host: whole.host, password: "key" });
    expect((await put({ host: "smtp.example.org", username: null })).body.mail).toMatchObject({ host: "smtp.example.org", hasPassword: false });
    expect((await put({ host: null, port: null, username: null, password: null, from: null })).body.mail).toEqual({ port: 587, hasPassword: false });
    expect((await c.api("alice", "PUT", MAIL_SETTINGS, whole)).status).toBe(403);
    expect((await c.api("alice", "POST", `${MAIL_SETTINGS}/test`, { to: "a@example.com" })).status).toBe(403);
  });
});

describe("the policy agent", () => {
  it("marks a message that somebody has to act on, which shows in the API and in its later runs", async () => {
    const send = { sessionId: 1, text: "m1 lacks c++filt", question: false, needsAction: true };
    const model = scripted(call(["send_message", send]), say("Told."), say("Nothing."));
    const c = cluster({ model });
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.settle();
    const messages = (await c.api("alice", "GET", "/api/messages")).body;
    expect(messages.map((m: any) => [m.author, m.question, m.needsAction])).toEqual([[null, false, true]]);
    await c.api("alice", "POST", "/api/sessions/1/messages", { text: "thanks" });
    await c.settle();
    expect(JSON.stringify(model.doGenerateCalls.at(-1)!.prompt)).toMatch(/needsAction\W+true/);
  });
});

it("serves the page that tells how to write a receiver", async () => {
  const c = cluster();
  expect((await c.api(null, "GET", "/notifications.md")).body).toContain("webhook-signature");
});
