/**
 * Tells users outside the website what happens: each through a webhook of
 * their own, and by mail if an admin has set up a mail server. What is still to
 * be told is in the database (`notices`), put there together with the message
 * or the end of the job it is about, so that nothing is lost when the head
 * stops. For users it is described in docs/notifications.md.
 */
import { createHmac, randomBytes } from "node:crypto";
import { createTransport } from "nodemailer";
import { hashToken, newSecret } from "./auth.ts";
import type { Channel, MailAddress, Message, Notice, Session, Store, Webhook } from "./db.ts";
import { Outside, reasonOf } from "./outside.ts";
import { Pauses } from "./pauses.ts";
import { redactor } from "./policy/redact.ts";
import type { MailSettings, Settings } from "./settings.ts";

/** How often it is looked whether somebody is to be told something. */
const LOOK_MS = 2000;
/** A webhook that takes longer to answer has failed. */
const ANSWER_MS = 10_000;
/** The pause after a failure: each in a row is twice as long as the one before, from the first to the last. */
const PAUSES_MS: [number, number] = [60_000, 3_600_000];
/** What is older than this when an attempt fails is not tried again. */
const GIVE_UP_MS = 24 * 3_600_000;
/** A question goes out by mail if nobody has answered it for this long. */
const QUESTION_MS = 10 * 60_000;
/** What else goes out by mail waits this long, for more that the same run of the policy agent may write. */
const GATHER_MS = 60_000;
/** A user gets no more than one mail in this time. */
const MAIL_GAP_MS = 10 * 60_000;
/** An address is to be confirmed within this time. */
const CONFIRM_MS = 24 * 3_600_000;
/** So many mails to confirm an address a user may ask for in an hour: they go to whatever address is entered. */
const CONFIRM_MAILS = 5;
/** Of a long message a mail has only so much. */
const MAIL_TEXT = 1500;
/** So many messages a mail has at most; it says how many more there are. */
const MAIL_MESSAGES = 20;

/** A mail server that does not answer, in place of nodemailer's own times, which are minutes. */
const SMTP_TIMES = { dnsTimeout: 10_000, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000 };
/** On this port TLS comes before all else; on the others it is asked for (STARTTLS). */
const TLS_PORT = 465;

export interface WebhookView extends Pick<Webhook, "url" | "deliveredAt" | "error"> {
  /** What it has not been told yet. */
  waiting: number;
}
/** What `GET /api/notifications` returns. */
export interface NotificationsView {
  webhook: WebhookView | null;
  /** Null: no admin has set up a mail server. */
  mail: Pick<MailAddress, "address" | "asked" | "error"> | null;
}
/** How sending went since the head started. */
export interface MailStatus {
  sentAt: number | null;
  error: string | null;
}

/** The user has asked for too many mails. */
export class TooManyMails extends Error {}

interface Mail {
  to: string;
  subject: string;
  text: string;
}

/** Why a mail did not go out. `refused`: the server takes none for this address, now or later; else all mail may fail. */
class MailError extends Error {
  refused: boolean;
  constructor(message: string, refused: boolean) {
    super(message);
    this.refused = refused;
  }
}

export class Notifier {
  private ctx: { store: Store; settings: Settings; publicUrl: string; anywhere: boolean };
  private outside: Outside;
  private timer: NodeJS.Timeout | null = null;
  private stopping = new AbortController();
  private pauses = new Pauses();
  /** By channel and user. */
  private underWay = new Map<string, Promise<void>>();
  /** When users asked for mails to confirm an address, in the last hour. */
  private asked = new Map<string, number[]>();
  mailStatus: MailStatus = { sentAt: null, error: null };

  /** `anywhere`: webhooks may be in the head's own network, and `http`. */
  constructor(ctx: { store: Store; settings: Settings; publicUrl: string; anywhere: boolean }) {
    this.ctx = ctx;
    this.outside = new Outside(ctx.anywhere);
  }

  start(): void {
    const look = () => {
      try {
        this.look();
      } catch (e) {
        console.error("looking after notifications failed:", e);
      }
    };
    this.timer = setInterval(look, LOOK_MS);
    look();
  }

  /** Resolves when nothing is under way. */
  async settled(): Promise<void> {
    while (this.underWay.size > 0) await Promise.all(this.underWay.values());
  }

  /** Nothing new is begun, and what is under way is broken off: it is tried again after the next start. */
  closing(): void {
    if (this.timer) clearInterval(this.timer);
    this.stopping.abort();
  }

  async stop(): Promise<void> {
    this.closing();
    await this.settled();
    await this.outside.close();
  }

  /** Begins to tell everybody what is due. */
  look(): void {
    if (this.stopping.signal.aborted) return;
    const { store } = this.ctx;
    for (const user of store.toTell("webhook")) this.track("webhook", user, () => this.callWebhook(user));
    if (!this.mailSettings()) store.dropNotices("mail", null);
    else if (this.pauses.isOver("mail")) for (const user of store.toTell("mail")) this.track("mail", user, () => this.writeMail(user));
  }

  /** One thing at a time for each channel of a user, and none during a pause. */
  private track(channel: Channel, user: string, work: () => Promise<void>): void {
    const key = `${channel}/${user}`;
    if (this.underWay.has(key) || !this.pauses.isOver(key)) return;
    const done = work()
      .catch((e) => {
        console.error(`telling ${user} by ${channel} failed:`, e);
        this.pauses.longer(key, PAUSES_MS);
      })
      .finally(() => this.underWay.delete(key));
    this.underWay.set(key, done);
  }

  // ---- what users set

  view(user: string): NotificationsView {
    const { store } = this.ctx;
    const hook = store.getWebhook(user);
    const mail = store.getMailAddress(user);
    return {
      webhook: hook ? { url: hook.url, deliveredAt: hook.deliveredAt, error: hook.error, waiting: store.countNotices("webhook", user) } : null,
      mail: this.mailSettings() ? { address: mail?.address ?? null, asked: mail?.asked ?? null, error: mail?.error ?? null } : null,
    };
  }

  /** Throws, with the reason, if the head does not go to this address. Returns the secret with which it signs from now on. */
  setWebhook(user: string, address: string): string {
    const url = this.outside.url(address).href;
    const secret = `whsec_${randomBytes(32).toString("base64")}`;
    this.ctx.store.setWebhook({ user, url, secret });
    this.pauses.end(`webhook/${user}`);
    return secret;
  }

  deleteWebhook(user: string): void {
    this.ctx.store.deleteWebhook(user);
  }

  /** Sends something without a meaning, to see whether it is taken; null if it is, else why not. What waits is then tried again at once. */
  async testWebhook(hook: Webhook): Promise<string | null> {
    const at = Date.now();
    const error = await this.post(hook, `test-${at}`, { type: "test", timestamp: new Date(at).toISOString(), data: { text: "This is a test from Slaim." } });
    if (error === null) this.pauses.end(`webhook/${hook.user}`);
    return error;
  }

  /** Sends a code to the address, which is the user's once they come back with it. Throws, with the reason, if that cannot be sent. */
  async askMailAddress(user: string, address: string): Promise<void> {
    const { store, publicUrl } = this.ctx;
    const key = user.toLowerCase();
    const asked = (this.asked.get(key) ?? []).filter((at) => at > Date.now() - 3_600_000);
    if (asked.length >= CONFIRM_MAILS) throw new TooManyMails(`you have asked for ${CONFIRM_MAILS} mails in an hour: try again later`);
    this.asked.set(key, [...asked, Date.now()]);
    const code = newSecret("mail");
    try {
      await this.send({
        to: address,
        subject: "Confirm your address for Slaim",
        text: [
          `${user} on ${publicUrl} wants to get Slaim's mail at this address. If that is you, open this link within a day, logged in as ${user}:`,
          `${publicUrl}/account?confirm=${code}`,
          "If it is not you, do nothing: no more mail comes.",
        ].join("\n\n"),
      });
    } catch (e) {
      // What else is wrong with the server is the admins' business.
      throw e instanceof MailError && e.refused ? e : new Error("the mail server does not work: an admin sees why on the Admin page");
    }
    // Only now: a link that was sent before stays good if this one was not.
    store.askMailAddress(user, address, hashToken(code));
  }

  confirmMailAddress(user: string, code: string): boolean {
    return this.ctx.store.confirmMailAddress(user, hashToken(code), Date.now() - CONFIRM_MS);
  }

  deleteMailAddress(user: string): void {
    this.ctx.store.deleteMailAddress(user);
  }

  // ---- what admins set

  /** The mail server; undefined if there is none, and so no mail. */
  private mailSettings(): (MailSettings & { host: string; from: string }) | undefined {
    const { host, from, ...rest } = this.ctx.settings.get("mail");
    return host === undefined || from === undefined ? undefined : { ...rest, host, from };
  }

  /** The admin has changed the mail server: what waits is tried with it at once. */
  mailChanged(): void {
    this.mailStatus = { sentAt: null, error: null };
    this.pauses.endAll("mail");
  }

  /** Sends a mail without a meaning; throws, with the reason, if the server does not take it. */
  async testMail(to: string): Promise<void> {
    await this.send({ to, subject: "Test mail from Slaim", text: `This is a test. ${this.ctx.publicUrl} can send mail through this server.` });
    this.pauses.endAll("mail");
  }

  // ---- webhooks

  private async callWebhook(user: string): Promise<void> {
    const { store } = this.ctx;
    for (;;) {
      // Read anew each time: the user may have changed or removed it.
      const hook = store.getWebhook(user);
      const [notice] = store.notices("webhook", user, 1);
      if (!hook || !notice) return;
      const error = await this.post(hook, this.nameOf(notice), this.eventOf(notice));
      if (this.stopping.signal.aborted) return;
      // The user has set another one meanwhile, which is to be told all that waits.
      if (store.getWebhook(user)?.secret !== hook.secret) continue;
      if (error !== null) {
        store.dropNotices("webhook", user, Date.now() - GIVE_UP_MS);
        this.pauses.longer(`webhook/${user}`, PAUSES_MS);
        return;
      }
      store.deleteNotice(notice.id);
      this.pauses.end(`webhook/${user}`);
    }
  }

  /** The same for each attempt, and for nothing else, not even in another database, which counts through the same numbers. */
  private nameOf({ messageId, jobId, at }: Notice): string {
    return `${messageId === null ? `job-${jobId}` : `message-${messageId}`}-${at}`;
  }

  private eventOf({ messageId, jobId, ended, at }: Notice): object {
    const { store } = this.ctx;
    const timestamp = new Date(at).toISOString();
    if (messageId !== null) {
      const { id, sessionId, text, question, needsAction, at } = store.getMessage(messageId)!;
      const session = store.getSession(sessionId)!;
      return { type: "message", timestamp, data: { id, sessionId, jobId: session.jobId, jobName: session.jobName, text, question, needsAction, at, url: this.page(session) } };
    }
    const { id, name, sessionId } = store.getJob(jobId!)!;
    return { type: "job.ended", timestamp, data: { id, name, sessionId, ...JSON.parse(ended!), url: this.page({ id: sessionId, jobId: id }) } };
  }

  /**
   * Sends one event, signed as Standard Webhooks (standardwebhooks.com) has
   * it, and notes how that went; null if it was taken, else why not.
   */
  private async post(hook: Webhook, id: string, event: object): Promise<string | null> {
    const body = JSON.stringify(event);
    const at = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", Buffer.from(hook.secret.slice("whsec_".length), "base64")).update(`${id}.${at}.${body}`).digest("base64");
    const headers = { "content-type": "application/json", "user-agent": "slaim", "webhook-id": id, "webhook-timestamp": at, "webhook-signature": `v1,${signature}` };
    const tooLong = AbortSignal.timeout(ANSWER_MS);
    let error: string | null = null;
    try {
      const answer = await this.outside.send(this.outside.url(hook.url), { method: "POST", headers, body, signal: AbortSignal.any([this.stopping.signal, tooLong]) });
      const { statusCode } = answer;
      // What else it says is not read.
      answer.body.on("error", () => {}).destroy();
      if (statusCode >= 300 && statusCode < 400) error = `it answered ${statusCode}: Slaim does not follow redirects`;
      else if (statusCode < 200 || statusCode >= 400) error = `it answered ${statusCode}`;
    } catch (e) {
      error = tooLong.aborted ? `no answer within ${ANSWER_MS / 1000} s` : reasonOf(e).slice(0, 500);
    }
    if (!this.stopping.signal.aborted) this.ctx.store.noteWebhook(hook, error);
    return error;
  }

  // ---- mail

  /** One mail with all that is due for the user, if it is time for one. */
  private async writeMail(user: string): Promise<void> {
    const { store } = this.ctx;
    const to = store.getMailAddress(user);
    if (!to?.address || (to.sentAt ?? 0) > Date.now() - MAIL_GAP_MS) return;
    const due: { notice: Notice; message: Message; session: Session }[] = [];
    for (const notice of store.notices("mail", user)) {
      const message = store.getMessage(notice.messageId!)!;
      const session = store.getSession(message.sessionId)!;
      // Somebody has seen it, or nobody can answer any more.
      if (store.wroteSince(message) || (message.question && !session.awaitingReply)) store.deleteNotice(notice.id);
      else if (notice.at <= Date.now() - (message.question ? QUESTION_MS : GATHER_MS)) due.push({ notice, message, session });
    }
    if (due.length === 0) return;
    let refusal: string | null = null;
    try {
      await this.send({ to: to.address, ...this.mailOf(due) });
    } catch (e) {
      if (this.stopping.signal.aborted) return;
      if (!(e instanceof MailError && e.refused)) {
        store.dropNotices("mail", null, Date.now() - GIVE_UP_MS);
        this.pauses.longer("mail", PAUSES_MS);
        return;
      }
      // The user has confirmed another one meanwhile, to which it can go.
      if (store.getMailAddress(user)?.address !== to.address) return;
      // That is for its user to mend, so nobody else waits for it.
      refusal = e.message;
    }
    store.transaction(() => {
      store.noteMail(to, refusal);
      for (const { notice } of due) store.deleteNotice(notice.id);
    });
    this.pauses.end("mail");
  }

  private mailOf(due: { message: Message; session: Session }[]): Pick<Mail, "subject" | "text"> {
    const where = ({ id, jobId, jobName }: Session) => (jobId === null ? `session ${id}` : `job ${jobId}${jobName ? ` “${jobName}”` : ""}`);
    const [{ message, session }] = due as [(typeof due)[0]];
    const subject = due.length > 1 ? `${due.length} messages from Slaim need you` : message.question ? `Slaim asks about ${where(session)}` : `Slaim needs you for ${where(session)}`;
    const parts = due.slice(0, MAIL_MESSAGES).map(({ message, session }) => {
      const text = message.text.length > MAIL_TEXT ? `${message.text.slice(0, MAIL_TEXT)}…` : message.text;
      return `${message.question ? "Question" : "Message"} about ${where(session)}:\n\n${text}\n\n${message.question ? "Answer it" : "See it"} at ${this.page(session)}`;
    });
    if (due.length > MAIL_MESSAGES) parts.push(`${due.length - MAIL_MESSAGES} more are on the website: ${this.ctx.publicUrl}`);
    parts.push(`Answers to this mail are not read. Whether and where you get such mail you set at ${this.ctx.publicUrl}/account`);
    return { subject: subject.replace(/\s+/g, " ").slice(0, 200), text: parts.join("\n\n---\n\n") };
  }

  /** Gives one mail to the server; throws a `MailError` if that does not take it. */
  private async send({ to, subject, text }: Mail): Promise<void> {
    const settings = this.mailSettings();
    if (!settings) throw new MailError("no mail server is set up", false);
    const { host, port, username, password, from } = settings;
    const transport = createTransport({
      host, port, secure: port === TLS_PORT,
      // A password never goes over the network as it is.
      requireTLS: password !== undefined,
      ...(username !== undefined && { auth: { user: username, pass: password } }),
      ...SMTP_TIMES, disableFileAccess: true, disableUrlAccess: true,
    });
    const { signal } = this.stopping;
    let stop = () => {};
    const stopped = new Promise<never>((_, reject) => (stop = () => reject(new Error("Slaim is stopping"))));
    signal.addEventListener("abort", stop);
    try {
      await Promise.race([transport.sendMail({ from: { name: "Slaim", address: from }, to, subject, text, headers: { "auto-submitted": "auto-generated" } }), stopped]);
      this.mailStatus = { sentAt: Date.now(), error: null };
    } catch (e) {
      const { code, command, responseCode = 0 } = e as { code?: string; command?: string; responseCode?: number };
      const refused = code === "EENVELOPE" && command === "RCPT TO" && responseCode >= 500;
      // A server may repeat what it was sent, which is encoded.
      const sent = [password, password && Buffer.from(password).toString("base64"), password && Buffer.from(`\0${username}\0${password}`).toString("base64")];
      const error = redactor(sent)(reasonOf(e)).slice(0, 500);
      if (!refused) this.mailStatus = { ...this.mailStatus, error };
      throw new MailError(error, refused);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  private page = ({ id, jobId }: Pick<Session, "id" | "jobId">): string => `${this.ctx.publicUrl}/${jobId === null ? `agent/sessions/${id}` : `jobs/${jobId}`}`;
}
