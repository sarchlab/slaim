import { z } from "zod";
import type { Store } from "./db.ts";
import type { Prices } from "./policy/prices.ts";

/**
 * The settings admins edit in the Admin console. They live in the database
 * (the `params` table, one row per section) and are read where they are
 * used, so a change applies without a restart.
 */

/** An account name on a worker. */
export const sshUserSchema = z.string().regex(/^[a-z_][a-z0-9_-]*$/, "not an account name");

/** A directory on a worker, relative to the SSH user's home. */
export const workDirSchema = z
  .string()
  .regex(/^[\w.-]+(\/[\w.-]+)*$/, "must be a relative path of letters, digits, '.', '_' and '-'")
  .refine((p) => p.split("/").every((s) => s !== "." && s !== ".."), { message: "must not contain . or .. segments" });

/** That of a partition of a Slurm cluster: relative to the home of each account, or an absolute path with `{user}` for the account's username (see `targetFor`). */
export const partitionWorkDirSchema = z
  .string()
  .refine((p) => !p.startsWith("/") || p.includes("{user}"), {
    message: "an absolute path must contain {user}, where Slaim puts the username of each account: without it all accounts would share one directory",
    abort: true,
  })
  .refine((p) => workDirSchema.safeParse(p.startsWith("/") ? p.slice(1).replaceAll("{user}", "user") : p).success, {
    message: "must be a path of letters, digits, '.', '_' and '-' without . or .. segments, relative to the homes or absolute with {user} in it",
  });

/**
 * Keys are blanked out of what is stored and shown. A shorter one would take
 * ordinary words with it, and one that JSON writes differently would be missed
 * in encoded text. All of it can stand in an HTTP header.
 */
export const API_KEY = /^[!#-&(-[\]-~]{8,}$/;
export const API_KEY_FORM = "at least 8 characters, all of them ASCII and none a space, a quote or a backslash";

const modelName = z.string({ error: ({ input }) => (input === undefined ? "a model is required for this provider" : undefined) }).min(1);
const price = z.number().nonnegative();
/** What the provider charges, in US dollars per million tokens. Without it slaim goes by OpenAI's list prices, as far as it knows them (see policy/prices.ts). */
const prices = z.strictObject({ input: price, cachedInput: price.optional(), cacheWrite: price.optional(), output: price }).optional();
/** The model that writes the briefings on waiting tasks, at the same provider: see `briefingModel` in policy/model.ts for the default. */
const small = { briefingModel: z.string().min(1).optional() };
/** What only a provider that is paid with a key has. */
const keyed = {
  /** Another server that speaks the provider's API, e.g. an OpenAI-compatible one. */
  baseURL: z.url().optional(),
  /** Never sent back to a client: see `modelView`. */
  apiKey: z
    .string({ error: ({ input }) => (input === undefined ? "an API key is needed, and again with every change of the provider or base URL" : undefined) })
    .regex(API_KEY, `an API key has ${API_KEY_FORM}`),
};
/** Where a model for the policy agent is and how to reach it. */
const modelSchema = z.discriminatedUnion("provider", [
  /** `model` defaults to gpt-6.2-sol. */
  z.strictObject({ provider: z.literal("openai"), model: modelName.optional(), ...small, prices, ...keyed }),
  z.strictObject({ provider: z.literal("anthropic"), model: modelName, ...small, prices, ...keyed }),
  /** OpenAI's API, paid from the subscription of a ChatGPT account that somebody signed in to: `account` is its ID (see policy/chatgpt.ts). Its tokens go to OpenAI only. */
  z.strictObject({ provider: z.literal("chatgpt"), model: modelName.optional(), ...small, prices, account: z.string() }),
]);
export type ModelSettings = z.infer<typeof modelSchema>;
/** One of the policy agent's models. The `id` is not used again, so that a page from before a change never means another model. */
export type AgentModel = ModelSettings & { id: number };
/** The models as stored, in a row of `params` of their own, in the order they are tried in. */
interface ModelList {
  lastId: number;
  models: AgentModel[];
}

const schemas = {
  ssh: z.strictObject({
    /** Service account of newly added machines; also what the join script creates. */
    user: sshUserSchema.default("slaim"),
    /** Work directory of newly added machines. */
    workDir: workDirSchema.default("slaim"),
    /** Extra arguments for every ssh invocation, e.g. ["-o", "StrictHostKeyChecking=no"]. */
    extraArgs: z.array(z.string().min(1)).default([]),
  }),
  monitor: z.strictObject({
    pollIntervalSeconds: z.number().positive().default(10),
    /** The same for each user's tasks on a partition of a Slurm cluster: every question is work for the cluster's own scheduler. */
    slurmPollSeconds: z.number().positive().default(60),
    /** Consecutive failed polls before a worker counts as unreachable and its tasks as lost. */
    unreachableAfterPolls: z.number().int().positive().default(3),
    /** A job with pending tasks and no task start for this long wakes the policy agent. */
    longWaitMinutes: z.number().positive().default(60),
    /** How often a machine on which a task start failed is probed again; and a user's account on a Slurm cluster that did not work, and what each partition there is. */
    reprobeMinutes: z.number().positive().default(5),
  }),
  /** The policy agent's runs; its models are a list of their own. */
  agent: z.strictObject({
    maxSteps: z.number().int().positive().default(20),
    /** For what happens all the time, tasks that finish above all, a run begins no sooner than this after the last one began. */
    wakeMinutes: z.number().min(1).max(24 * 60).default(10),
  }),
  /** The mail server that slaim sends through. Without one it sends no mail. */
  mail: z
    .strictObject({
      host: z.string().regex(/^[\w.:][\w.:-]*$/, "not a server's name or address").optional(),
      port: z.number().int().min(1).max(65535).default(587),
      username: z.string().min(1).optional(),
      /** Never sent back to a client: see `mailView`. */
      password: z.string().min(1).optional(),
      /** The address that mail comes from. */
      from: z.email("not a mail address").optional(),
    })
    .superRefine(({ host, username, password, from }, ctx) => {
      const needed = (field: string, message: string) => ctx.addIssue({ code: "custom", path: [field], message });
      if (host === undefined) {
        if (username !== undefined || password !== undefined || from !== undefined) needed("host", "is needed: the server that sends the mail");
        return;
      }
      if (from === undefined) needed("from", "is needed: the address that mail comes from");
      if (username !== undefined && password === undefined) needed("password", "is needed with a username, and again with every change of the server");
      if (username === undefined && password !== undefined) needed("username", "is needed with a password");
    }),
};

export type Section = keyof typeof schemas;
export type SettingsMap = { [K in Section]: z.infer<(typeof schemas)[K]> };

export const isSection = (name: string): name is Section => Object.hasOwn(schemas, name);

/** An API key as it may be shown: its last four characters, if it is long enough for that to give nothing away. */
export const maskKey = (key: string) => `****${key.length >= 12 ? key.slice(-4) : ""}`;

/** One of the agent's models as the API returns it: the key is write-only. */
export interface AgentModelView {
  id: number;
  provider: AgentModel["provider"];
  model?: string | undefined;
  briefingModel?: string | undefined;
  baseURL?: string | undefined;
  prices?: Prices | undefined;
  /** The ID of its ChatGPT account, if it is on a subscription. */
  account?: string | undefined;
  /** Null for a ChatGPT subscription, which has no key; the others always have one. */
  apiKeyHint: string | null;
}

function modelView(model: AgentModel): AgentModelView {
  const { apiKey, ...rest } = { apiKey: undefined, ...model };
  return { ...rest, apiKeyHint: apiKey === undefined ? null : maskKey(apiKey) };
}

export type MailSettings = SettingsMap["mail"];
/** The mail server as the API returns it: the password is write-only. */
export interface MailView extends Omit<MailSettings, "password"> {
  hasPassword: boolean;
}

const mailView = ({ password, ...rest }: MailSettings): MailView => ({ ...rest, hasPassword: password !== undefined });

/** All settings, as `GET /api/admin/settings` returns them. */
export interface SettingsView extends Omit<SettingsMap, "mail"> {
  mail: MailView;
  /** In the order the agent tries them in. */
  agentModels: AgentModelView[];
}

const shown = (key: string, value: unknown): string =>
  value === undefined ? "(not set)" : key === "apiKey" ? maskKey(String(value)) : key === "password" ? "****" : JSON.stringify(value);

/**
 * Writes one audit entry per field that differs between `before` and
 * `after`; the entry's key is `<prefix>.<field>`.
 */
export function auditChanges(store: Store, user: string, prefix: string, before: Record<string, unknown>, after: Record<string, unknown>): void {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    store.addAudit(user, `${prefix}.${key}`, shown(key, before[key]), shown(key, after[key]));
  }
}

/** One of the agent's models in the audit log: which one it is, and all of it. */
const modelLabel = ({ id, provider, model }: AgentModel) => `${id} (${provider}${model ? ` ${model}` : ""})`;
const modelSummary = ({ id: _, ...model }: AgentModel) => JSON.stringify("apiKey" in model ? { ...model, apiKey: maskKey(model.apiKey) } : model);

export class Settings {
  private store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** A section as stored, with defaults for what was never set. */
  get<K extends Section>(section: K): SettingsMap[K] {
    return schemas[section].parse(this.store.getParam(section) ?? {}) as SettingsMap[K];
  }

  view(): SettingsView {
    return { ssh: this.get("ssh"), monitor: this.get("monitor"), agent: this.get("agent"), mail: mailView(this.get("mail")), agentModels: this.agentModels().map(modelView) };
  }

  /**
   * Changes the given fields of a section; null unsets a field. The result
   * is validated as a whole (a ZodError says what is wrong), stored, and
   * every changed field is recorded in the audit log under `user`.
   */
  update<K extends Section>(section: K, changes: Record<string, unknown>, user: string): SettingsMap[K] {
    const before = this.get(section);
    const merged = Object.fromEntries(Object.entries({ ...before, ...changes }).filter(([, v]) => v !== null));
    // As with an API key: a password must not be sent to another server than it was entered for.
    if (section === "mail" && "host" in changes && changes.host !== before["host" as keyof typeof before] && !("password" in changes)) delete merged.password;
    const after = schemas[section].parse(merged) as SettingsMap[K];
    this.store.transaction(() => {
      this.store.setParam(section, after);
      auditChanges(this.store, user, section, before, after);
    });
    return after;
  }

  // ---- the policy agent's models; every change is one step on the list as it is then, and in the audit log

  /** In the order they are tried in. */
  agentModels(): AgentModel[] {
    return this.modelList().models;
  }

  private modelList(): ModelList {
    return (this.store.getParam("agentModels") as ModelList | undefined) ?? { lastId: 0, models: [] };
  }

  /** Adds a model at the end; a ZodError says what is wrong with it. */
  addModel(fields: unknown, user: string): void {
    const settings = modelSchema.parse(fields);
    this.store.transaction(() => {
      const { lastId, models } = this.modelList();
      const model = { id: lastId + 1, ...settings };
      this.store.setParam("agentModels", { lastId: model.id, models: [...models, model] });
      this.store.addAudit(user, `agentModels.${model.id}`, "(not set)", modelSummary(model));
    });
  }

  /**
   * Replaces all fields of a model. Without a ChatGPT account it keeps its
   * own; without an API key too, but only for the same provider and base URL:
   * a key must not be sent to another server than it was entered for. Returns
   * whether there is this model.
   */
  changeModel(id: number, fields: Record<string, unknown>, user: string): boolean {
    return this.replaceModel(id, (before) => {
      const sameServer = "apiKey" in before && fields.provider === before.provider && fields.baseURL === before.baseURL;
      const kept = sameServer ? { apiKey: before.apiKey } : before.provider === "chatgpt" ? { account: before.account } : {};
      const after = { id, ...modelSchema.parse({ ...kept, ...fields }) };
      auditChanges(this.store, user, `agentModels.${modelLabel(before)}`, before, after);
      return [after];
    });
  }

  /** Returns whether there was this model. */
  removeModel(id: number, user: string): boolean {
    return this.replaceModel(id, (before) => {
      this.store.addAudit(user, `agentModels.${id}`, modelSummary(before), "(not set)");
      return [];
    });
  }

  private replaceModel(id: number, by: (before: AgentModel) => AgentModel[]): boolean {
    return this.store.transaction(() => {
      const { lastId, models } = this.modelList();
      if (!models.some((m) => m.id === id)) return false;
      this.store.setParam("agentModels", { lastId, models: models.flatMap((m) => (m.id === id ? by(m) : [m])) });
      return true;
    });
  }

  /** Puts the models in this order. Returns false, and changes nothing, unless `ids` are those of all models there are now. */
  orderModels(ids: number[], user: string): boolean {
    return this.store.transaction(() => {
      const { lastId, models } = this.modelList();
      const ordered = ids.flatMap((id) => models.find((m) => m.id === id) ?? []);
      if (ids.length !== models.length || new Set(ordered).size !== models.length) return false;
      const [before, after] = [models, ordered].map((list) => list.map(modelLabel).join(", "));
      if (before !== after) {
        this.store.setParam("agentModels", { lastId, models: ordered });
        this.store.addAudit(user, "agentModels", before!, after!);
      }
      return true;
    });
  }
}
