import { addAbortSignal, type Readable } from "node:stream";
import type { SourceRun } from "./db.ts";
import { MAX_FILES, MAX_RESULT_BYTES, type ResultFile, type ResultRequest } from "./executor/results.ts";
import type { Executor, Target } from "./executor/types.ts";

/** One attempt, as it was when collection began. Files and the 4 MiB limit belong to this run alone. */
export interface Attempt {
  run: SourceRun;
  machine: string | null;
  finishedAt: number | null;
  dir: string;
  target?: Target | string | null;
  scope: string;
}

export class Report {
  attempt: Attempt;
  files: Record<string, string> = Object.create(null);
  missing: Record<string, string> = Object.create(null);
  room = MAX_RESULT_BYTES;
  retry = false;

  constructor(attempt: Attempt) {
    this.attempt = attempt;
  }

  add(name: string, content: ResultFile): void {
    if (content === "retry") {
      // Give the machine an hour to come back, while the run's lease is renewed.
      if (Date.now() - this.attempt.finishedAt! < 60 * 60_000) this.retry = true;
      else this.missing[name] = `the machine ${this.attempt.machine} could not be reached`;
    } else if (content === "missing") this.missing[name] = "there is no such file";
    else if (content === "large" || content.length > this.room) this.missing[name] = "too large: the files in a report have 4 MB at most, all together";
    else {
      this.files[name] = content.toString("base64");
      this.room -= content.length;
    }
  }
}

const READ_MS = 2 * 60_000;

/** What there is in a stream; null, and nothing more is read, if that is more than `most` bytes. */
export async function readAll(stream: Readable, most: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > most) return null; // leaving the loop closes the stream
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Standalone machines retain their individual file reads. */
export async function readOne(
  executor: Executor, attempt: Attempt, signal: AbortSignal,
): Promise<Report> {
  const report = new Report(attempt);
  const { target, run, dir } = attempt;
  if (target === undefined) return report;
  for (const name of run.results) {
    if (signal.aborted || report.retry) break;
    if (target === null) report.add(name, "retry");
    else if (typeof target === "string") report.missing[name] = target;
    else {
      try {
        const stream = await executor.readFile(target, dir, name);
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]);
        report.add(name, stream ? (await readAll(addAbortSignal(timeout, stream), report.room)) ?? "large" : "missing");
      } catch {
        report.add(name, "retry");
      }
    }
  }
  return report;
}

/**
 * One authorized storage context. Flush every snapshot immediately, even
 * a lone file. A command completes at most one batch and at its end at
 * most one report remains partly assembled. Wait for the ready reports
 * before reading more so a slow HTTP service cannot fill the head's memory.
 */
export async function collect(
  executor: Executor, target: Target, attempts: Attempt[], signal: AbortSignal,
  wanted: () => boolean, send: (report: Report) => Promise<void>,
): Promise<void> {
  let index = 0;
  let offset = 0;
  let report: Report | undefined;
  while (index < attempts.length && wanted()) {
    const files: ResultRequest[] = [];
    for (let i = index; i < attempts.length && files.length < MAX_FILES; i++) {
      const { dir, run } = attempts[i]!;
      for (let j = i === index ? offset : 0; j < run.results.length && files.length < MAX_FILES; j++) {
        files.push({ runDir: dir, name: run.results[j]! });
      }
    }
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]);
    const found = await executor.readResults(target, files, timeout).catch(() => files.map(() => "retry" as const));
    const ready: Promise<void>[] = [];
    for (const file of found) {
      report ??= new Report(attempts[index]!);
      const run = report.attempt.run;
      report.add(run.results[offset++]!, file);
      if (offset === run.results.length) {
        ready.push(send(report));
        index++;
        offset = 0;
        report = undefined;
      }
    }
    await Promise.all(ready);
  }
}
