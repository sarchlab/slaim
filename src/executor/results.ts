import { randomBytes } from "node:crypto";
import { addAbortSignal, type Readable } from "node:stream";
import { sq, taskRoot } from "./scripts.ts";

/** A declared result of one attempt. The head keeps these in order, never trusting a remote path or task ID. */
export interface ResultRequest {
  runDir: string;
  name: string;
}

export type ResultFile = Buffer | "missing" | "large" | "retry";

export const READ_MS = 2 * 60_000;
export const MAX_FILES = 64;
export const MAX_RESULT_BYTES = 4 * 1024 * 1024;

/**
 * Stop before the first file that would overflow the batch. A missing file
 * and one too large even on its own cost just a header each. Limit each read
 * to its announced size and require the command's own trailer immediately
 * afterwards: if a file shrinks, bytes of the next must not pass for its own.
 */
function script(workDir: string, files: ResultRequest[], tag: string): string {
  return `
echo ready
room=${MAX_RESULT_BYTES}
send() {
  if [ ! -f "$2" ]; then echo "$1 missing"; return; fi
  bytes=$(wc -c < "$2") || { echo "$1 retry"; return; }
  n=$((bytes + 0))
  if [ "$n" -gt ${MAX_RESULT_BYTES} ]; then echo "$1 large"; return; fi
  if [ "$n" -gt "$room" ]; then echo "$1 next"; exit 0; fi
  room=$((room - n))
  echo "$1 $n"
  if [ "$n" -gt 0 ]; then head -c "$n" < "$2" || exit 1; fi
  echo "${tag}"
}
${files.map(({ runDir, name }, i) => `send ${i} ${taskRoot(workDir)}/${sq(runDir)}/${sq(name)}`).join("\n")}
`.trim();
}

/** Returns a nonempty prefix. Only the interrupted file is retried if a stream breaks in a frame. */
export async function readBatch(
  workDir: string,
  files: ResultRequest[],
  signal: AbortSignal,
  stream: (script: string) => Promise<Readable>,
): Promise<ResultFile[]> {
  if (!files.length || files.length > MAX_FILES) throw new Error("invalid number of result files");
  const tag = randomBytes(16).toString("hex");
  const trailer = Buffer.from(`${tag}\n`);
  const chunks: Buffer[] = [];
  let size = 0;
  // Bound framing overhead too, even on malformed output.
  const limit = MAX_RESULT_BYTES + files.length * 64;
  try {
    signal.throwIfAborted();
    const opened = await stream(script(workDir, files, tag));
    // Time waiting behind transfers (possibly long uploads) is not read time.
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]);
    for await (const chunk of addAbortSignal(deadline, opened)) {
      size += chunk.length;
      if (size > limit) break;
      chunks.push(chunk);
    }
  } catch {
    // A completed frame still counts even if ssh subsequently fails or times out.
    // The caller separately suppresses all reporting on head shutdown.
  }
  const data = Buffer.concat(chunks);
  const results: ResultFile[] = [];
  // Distinguish an unavailable host from a first file that hung during stat.
  const ready = Buffer.from("ready\n");
  if (!ready.equals(data.subarray(0, ready.length))) return files.map(() => "retry");
  let at = ready.length;
  for (let i = 0; i < files.length; i++) {
    const end = data.indexOf(10, at);
    if (end === -1 || end - at > 20) break;
    const [index, status, extra] = data.toString("utf8", at, end).split(" ");
    if (index !== String(i) || !status || extra !== undefined) break;
    at = end + 1;
    if (status === "next" && i > 0) return results;
    if (status === "missing" || status === "large" || status === "retry") {
      results.push(status);
      continue;
    }
    if (!/^\d+$/.test(status)) break;
    const bytes = Number(status);
    const after = at + bytes;
    if (bytes > MAX_RESULT_BYTES || !trailer.equals(data.subarray(after, after + trailer.length))) break;
    results.push(data.subarray(at, after));
    at = after + trailer.length;
  }
  if (results.length < files.length) {
    results.push("retry");
  }
  return results;
}
