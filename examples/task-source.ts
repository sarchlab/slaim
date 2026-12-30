/**
 * A task source in one file: a pool of tasks from which Slaim fetches work.
 * docs/task-sources.md says what the four calls are and what matters in them.
 *
 *     TOKEN=a-long-random-secret node examples/task-source.ts    # http://127.0.0.1:8421
 *
 * It needs Node.js 24 and nothing else. The pool is the SQLite file pool.db;
 * a new one gets some tasks to begin with.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";

/** How often a task is tried before it counts as failed. Slaim never tries a failed run again: that is up to the source. */
const MAX_TRIES = 3;

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

/** The program that the tasks run. */
const PROGRAM = `awk -v below="$1" 'BEGIN {
  for (n = 2; n < below; n++) {
    prime = 1
    for (d = 2; d * d <= n; d++) if (n % d == 0) { prime = 0; break }
    count += prime
  }
  printf "{ \\"below\\": %d, \\"primes\\": %d }\\n", below, count
}' > result.json
`;

/** The jobs that the tasks belong to, by key. A new version of the program gets a new key, as a job's files cannot change. */
const JOBS = {
  "primes-v1": {
    name: "Count primes",
    intent: "Each task counts the prime numbers below some number. They are short, and none is urgent.",
    files: { "primes.sh": sha256(PROGRAM) },
  },
};

/** The files that the jobs name, by SHA-256. */
const ARTIFACTS = { [sha256(PROGRAM)]: PROGRAM };

/** What a task is to do, as Slaim is told in a run. */
interface Work {
  command: string;
  resources: { cores: number; memoryMb: number };
  /** The job's file by its name in the task's directory. */
  inputs?: Record<string, string>;
  /** The files to be sent back. */
  results?: string[];
}

interface Report {
  id: string;
  outcome: "succeeded" | "failed" | "cancelled" | "refused";
  error: string | null;
  url: string | null;
  files: Record<string, string>;
  /** Why files that were to be sent back are not among them. */
  missing: Record<string, string>;
}

export function taskSource(token: string, file: string, jobs: Record<string, object> = JOBS, artifacts: Record<string, string> = ARTIFACTS) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS task (
      id INTEGER PRIMARY KEY,
      job TEXT NOT NULL,                  -- a key of jobs
      work TEXT NOT NULL,                 -- JSON: Work
      state TEXT NOT NULL DEFAULT 'open', -- 'running' while Slaim has a run of it; at last 'done', 'failed' or 'cancelled'
      result TEXT                         -- JSON: the content of each file that came back
    );
    CREATE TABLE IF NOT EXISTS run (      -- one try at a task
      id TEXT PRIMARY KEY,                -- never used again
      task INTEGER NOT NULL REFERENCES task(id),
      state TEXT NOT NULL,                -- 'claimed' while Slaim has it; then the report's outcome, or 'lost'
      leaseUntil INTEGER NOT NULL,
      error TEXT,
      url TEXT                            -- the task's page in Slaim
    );
    CREATE INDEX IF NOT EXISTS run_task ON run(task);
  `);

  /** Makes all changes of a call or none, and writes them to disk before the call is answered. */
  function transaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  /** After a run that came to nothing the task is open for another one, unless it was tried often enough. */
  function openAgain(task: number) {
    db.prepare("UPDATE task SET state = CASE WHEN (SELECT count(*) FROM run WHERE task = ?1) < ?2 THEN 'open' ELSE 'failed' END WHERE id = ?1").run(task, MAX_TRIES);
  }

  const calls = {
    /** Gives out open tasks, each as a new run. Before that, it marks the runs as lost whose lease is over: only from then on they are not Slaim's any more. */
    claim({ max, leaseSeconds }: { max: number; leaseSeconds: number }) {
      const now = Date.now();
      const lost = db.prepare("UPDATE run SET state = 'lost' WHERE state = 'claimed' AND leaseUntil < ? RETURNING task").all(now) as { task: number }[];
      for (const { task } of lost) openAgain(task);
      const tasks = db.prepare("UPDATE task SET state = 'running' WHERE id IN (SELECT id FROM task WHERE state = 'open' ORDER BY id LIMIT ?) RETURNING id, job, work")
        .all(max) as { id: number; job: string; work: string }[];
      const runs = tasks.map(({ id: task, job, work }) => {
        const id = randomUUID();
        db.prepare("INSERT INTO run (id, task, state, leaseUntil) VALUES (?, ?, 'claimed', ?)").run(id, task, now + leaseSeconds * 1000);
        return { id, job, ...(JSON.parse(work) as Work) };
      });
      return { status: 200, body: { jobs: Object.fromEntries(runs.map(({ job }) => [job, jobs[job]])), runs } };
    },

    /** Keeps runs for Slaim, and names those that are not Slaim's any more. One whose lease is over is still Slaim's, as long as `claim` has not marked it as lost: why throw its work away? */
    renew({ leaseSeconds, runs }: { leaseSeconds: number; runs: { id: string }[] }) {
      const keep = db.prepare("UPDATE run SET leaseUntil = ? WHERE id = ? AND state = 'claimed'");
      const gone = runs.filter(({ id }) => keep.run(Date.now() + leaseSeconds * 1000, id).changes === 0).map(({ id }) => id);
      return { status: 200, body: { gone } };
    },

    /** Takes what came of a run. */
    report({ id, outcome, error, url, files, missing }: Report) {
      const run = db.prepare("SELECT task, state FROM run WHERE id = ?").get(id) as { task: number; state: string } | undefined;
      // Slaim did not get the answer the last time, and tells it again.
      if (run?.state === outcome) return { status: 200, body: {} };
      if (run?.state !== "claimed") return { status: 409, body: { error: "this run is not yours any more" } };
      const lacks = Object.entries(missing).map(([name, why]) => `${name}: ${why}`).join("\n");
      db.prepare("UPDATE run SET state = ?, error = ?, url = ? WHERE id = ?").run(outcome, error || lacks || null, url, id);
      // Without all of its results a task is not done, though its command went well. They are stored as text, which these are: other files would not survive that.
      if (outcome === "succeeded" && !lacks) {
        const result = Object.fromEntries(Object.entries(files).map(([name, base64]) => [name, Buffer.from(base64, "base64").toString()]));
        db.prepare("UPDATE task SET state = 'done', result = ? WHERE id = ?").run(JSON.stringify(result), run.task);
      } else if (outcome === "cancelled") {
        // Somebody cancelled it in Slaim: another run would only undo that.
        db.prepare("UPDATE task SET state = 'cancelled' WHERE id = ?").run(run.task);
      } else openAgain(run.task);
      return { status: 200, body: {} };
    },
  };

  const expected = Buffer.from(sha256(`Bearer ${token}`));
  const mayCall = (req: IncomingMessage) => timingSafeEqual(Buffer.from(sha256(req.headers.authorization ?? "")), expected);

  const server = createServer(async (req, res) => {
    const answer = (status: number, body: object) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      const call = req.url?.slice(1) ?? "";
      if (!mayCall(req)) return answer(401, { error: "wrong token" });
      const [, hash] = /^artifacts\/([0-9a-f]{64})$/.exec(call) ?? [];
      if (req.method === "GET" && hash) {
        const file = artifacts[hash];
        return file === undefined ? answer(404, { error: "no such file" }) : res.writeHead(200, { "content-type": "application/octet-stream" }).end(file);
      }
      if (req.method !== "POST" || !Object.hasOwn(calls, call)) return answer(404, { error: "no such call" });
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const { status, body: result } = transaction(() => calls[call as keyof typeof calls](body));
      if (call === "report") console.log(`run ${body.id}: ${body.outcome}${body.error ? `, ${body.error}` : ""}`);
      answer(status, result);
    } catch (e) {
      console.error(e);
      answer(500, { error: "something went wrong here" });
    }
  });

  return {
    server,
    db,
    add: (job: string, work: Work) => Number(db.prepare("INSERT INTO task (job, work) VALUES (?, ?)").run(job, JSON.stringify(work)).lastInsertRowid),
    /** Slaim learns of it when it next renews the run. */
    cancel: (task: number) =>
      transaction(() => {
        db.prepare("UPDATE run SET state = 'cancelled' WHERE task = ? AND state = 'claimed'").run(task);
        db.prepare("UPDATE task SET state = 'cancelled' WHERE id = ? AND state IN ('open', 'running')").run(task);
      }),
  };
}

if (import.meta.main) {
  const { TOKEN, PORT = "8421", POOL = "pool.db" } = process.env;
  if (!TOKEN) throw new Error("set TOKEN to a long random secret, and give Slaim the same");
  const source = taskSource(TOKEN, POOL);
  if (!source.db.prepare("SELECT 1 FROM task").get()) {
    for (let n = 1; n <= 100; n++) {
      source.add("primes-v1", {
        command: `sh primes.sh ${n * 10_000}`,
        resources: { cores: 1, memoryMb: 200 },
        inputs: { "primes.sh": "primes.sh" },
        results: ["result.json"],
      });
    }
  }
  source.server.listen(Number(PORT), "127.0.0.1", () => console.log(`A task source at http://127.0.0.1:${PORT}`));
}
