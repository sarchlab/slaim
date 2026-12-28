/** What a job and its tasks may be, however they come to slaim: through the API, or from a task source (see sources.ts). */
import { z } from "zod";
import type { Job, NewTask } from "./db.ts";
import { isRelativePath } from "./inputs.ts";
import { fingerprint } from "./scheduler.ts";

export const resourcesSchema = z.strictObject({
  cores: z.number().positive().optional(),
  memoryMb: z.number().positive().optional(),
  gpus: z.number().int().min(0).optional(),
  diskMb: z.number().min(0).optional(),
});

/**
 * Whether every machine can make a file of this name in a task's directory:
 * a start that cannot would count as the machine's failure, again and again.
 * There, slaim keeps `stdout`, `stderr` and `.slaim` for itself; macOS does
 * not tell upper from lower case.
 */
const isInputName = (name: string) =>
  isRelativePath(name) && name.split("/").every((s) => Buffer.byteLength(s) <= 255) && Buffer.byteLength(name) <= 1000 && !/^(stdout|stderr|\.slaim)(\/|$)/i.test(name);

/**
 * Says which two of these names cannot be those of two files in one
 * directory, and why; undefined if all can. macOS does not tell upper from
 * lower case: there, one of two such files would silently replace the other.
 */
export function clash(names: string[]): string | undefined {
  const known = new Map<string, string>();
  for (const name of names) {
    const same = known.get(name.toLowerCase());
    if (same !== undefined) return `${same} and ${name}: on macOS they are the same file`;
    known.set(name.toLowerCase(), name);
  }
  for (const name of names) {
    const parts = name.toLowerCase().split("/");
    for (let n = 1; n < parts.length; n++) {
      const file = known.get(parts.slice(0, n).join("/"));
      if (file !== undefined) return `${file} and ${name}: ${file} cannot be a file and a directory`;
    }
  }
  return undefined;
}

/** Files that slaim puts in a task's directory: the path of each among the job's uploads, by its name there. */
const inputsSchema = z.record(z.string(), z.string().refine(isRelativePath, "not a plain relative path"))
  .superRefine((inputs, ctx) => {
    for (const name of Object.keys(inputs).filter((n) => !isInputName(n))) {
      const message = 'not a name for an input file: it must be a plain relative path, of at most 255 bytes between slashes and 1000 in all, and not "stdout", "stderr" or ".slaim"';
      ctx.addIssue({ code: "custom", path: [name], message });
    }
  })
  .default({});

/** How long a task takes, as its owner expects: for planning only, it limits nothing. */
const estimateSchema = z.number().positive().optional();

export const taskSchema = z.strictObject({
  command: z.string().min(1),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).default({}),
  resources: resourcesSchema.default({}),
  estimateMinutes: estimateSchema,
  inputs: inputsSchema,
});

/** What is said of a job besides its tasks. */
export const aboutJobSchema = z.strictObject({
  name: z.string().max(200).default(""),
  intent: z.string().max(4000).default(""),
  constraints: z
    .strictObject({
      os: z.enum(["linux", "macos"]).optional(),
      arch: z.string().optional(),
      labels: z.array(z.string()).max(100).default([]),
    })
    .prefault({}),
});

export const jobSchema = z.strictObject({
  ...aboutJobSchema.shape,
  /** For the tasks that do not say otherwise, as are `estimateMinutes` and each name in `inputs`. */
  resources: resourcesSchema.default({}),
  estimateMinutes: estimateSchema,
  inputs: inputsSchema,
  hold: z.boolean().default(false),
  /** Tasks may be added later, until the job is closed; it may start without any. */
  open: z.boolean().default(false),
  tasks: z.array(taskSchema).default([]),
}).refine((j) => j.open || j.tasks.length > 0, { path: ["tasks"], message: "a job needs at least one task, unless it is open" });

export const batchSchema = z.strictObject({
  /** Chosen by the client and unique within the job: sending a batch again under its id adds nothing. */
  batchId: z.string().min(1).max(200)
    // SQLite stores half a surrogate pair as U+FFFD: different ids would become the same.
    .refine((s) => s.isWellFormed(), "must be valid Unicode, without lone surrogates"),
  tasks: z.array(taskSchema).min(1),
});

/** What a job has for those of its tasks that do not say otherwise. */
export type TaskDefaults = Pick<Job, "defaultResources" | "defaultEstimateMinutes" | "defaultInputs">;

/**
 * A submitted task as it is stored: each resource, the estimate, and each
 * input by its name, is the task's own, or else the job's default. Throws,
 * with what is wrong with it, if the task has no cores or memory, or inputs
 * that cannot stand side by side.
 */
export function newTask(task: z.infer<typeof taskSchema>, job: TaskDefaults): NewTask {
  const { command, env, resources, estimateMinutes = job.defaultEstimateMinutes, inputs: own } = task;
  const { cores, memoryMb, gpus = 0, diskMb = 0 } = { ...job.defaultResources, ...resources };
  if (cores === undefined || memoryMb === undefined) {
    const missing = [cores === undefined && "cores", memoryMb === undefined && "memoryMb"].filter(Boolean).join(" and ");
    throw new Error(`has no ${missing}: give it in the task's resources, or in the job's for all tasks`);
  }
  const inputs = { ...job.defaultInputs, ...own };
  const clashing = clash(Object.keys(inputs));
  if (clashing) throw new Error(`has the inputs ${clashing}`);
  return { command, env, cores, memoryMb, gpus, diskMb, estimateMinutes, inputs, fingerprint: fingerprint(command) };
}
