# Task sources: let slaim fetch work from your service

slaim is a job scheduler: it runs shell commands on the machines of a small
cluster. Usually a person or their agent submits jobs to it. If you have a
service with work of its own, e.g. a website where people order computations, or
a nightly test run, slaim can fetch that work itself. You write three HTTP
calls. A slaim user enters your address and a token, and slaim takes as much as
its machines can use, and tells you what came of it.

You never have to know how busy the cluster is, or how to reach it. You need to
know nothing about slaim but what is on this page.

           your service                                slaim
      +--------------------+                  +---------------------+
      |                    | <--- claim ----- |                     |
      |  a pool of tasks   | <--- renew ----- |  runs them on its   |
      |                    | <--- report ---- |  machines           |
      +--------------------+                  +---------------------+

slaim always calls you, and you never call slaim. So your service must have a
public `https` address; slaim needs none.

Four words are used all the time:

- A **run** is one try at a piece of work: a command, and what it needs. Your
  service gives it an id. If it fails and you want another try, that is a new
  run with a new id.
- A **job** puts runs together that belong together: they have the same files,
  such as the program, and people see them as one thing in slaim.
- A **lease** is the time for which a run is slaim's. slaim keeps renewing it
  while it has the run. If a lease ends, slaim is gone or has lost the run, and
  you may give the work out again, as a new run.
- A **task** is what you call your own piece of work. slaim knows nothing of it.
  One task has one run if all goes well, and more if some fail.

There is a complete service in one short file, the
[example](https://github.com/syifan/slaim/blob/main/examples/task-source.ts). You may
copy it and start from there.

## 1. The life of a run

Say that your base address is `https://example.com/slaim`. slaim adds the name of
the call to it. Every call is a `POST` with a JSON body and with the token that
the user entered:

    POST /slaim/claim HTTP/1.1
    Host: example.com
    Authorization: Bearer a-long-random-secret
    Content-Type: application/json

**slaim asks for work.** It says how many runs it takes at most, and for how many
seconds they are to be its own:

```json
{ "max": 10, "leaseSeconds": 2700 }
```

You have one task to give. You store a new run for it, with the time when its
lease ends, and answer with status 200:

```json
{
  "jobs": {
    "primes-v1": {
      "name": "Count primes",
      "intent": "They are short, and none is urgent.",
      "constraints": { "os": "linux" },
      "files": {
        "bin/primes-linux-x86_64": {
          "url": "https://example.com/downloads/primes-v1-linux-x86_64",
          "sha256": "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae"
        },
        "bin/primes-linux-arm64": {
          "url": "https://example.com/downloads/primes-v1-linux-arm64",
          "sha256": "fcde2b2edba56bf408601fb721fe9b5c338d10ee429ea04fae5511b68fbf8fb9"
        }
      }
    }
  },
  "runs": [
    {
      "id": "6f1c0a52-7a35-4f43-9d8e-0a4c1a8f1c11",
      "job": "primes-v1",
      "command": "./primes --below 1000000 > result.json",
      "env": { "VERBOSE": "1" },
      "resources": { "cores": 1, "memoryMb": 500 },
      "estimateMinutes": 2,
      "inputs": { "primes": "bin/primes-{os}-{arch}" },
      "results": ["result.json"]
    }
  ]
}
```

slaim downloads the job's files and checks them. Then the run waits until a
machine has room for it. It starts in an empty directory with the files that
`inputs` names; here, the program for that machine's system, under the name
`primes`.

**slaim keeps the run.** Every 15 minutes it names all runs that it has:

```json
{ "leaseSeconds": 2700, "runs": [{ "id": "6f1c0a52-7a35-4f43-9d8e-0a4c1a8f1c11", "state": "running" }] }
```

You put off the end of the lease and answer which of these runs you do not want
any more. There is none:

```json
{ "gone": [] }
```

**slaim reports.** The command has ended. slaim reads the files that `results`
names and sends them to you:

```json
{
  "id": "6f1c0a52-7a35-4f43-9d8e-0a4c1a8f1c11",
  "outcome": "succeeded",
  "exitCode": 0,
  "error": null,
  "startedAt": 1798452000000,
  "finishedAt": 1798452093000,
  "peakMemoryMb": 212,
  "machine": "m1",
  "url": "https://slaim.example.com/jobs/7?task=1234",
  "files": { "result.json": "eyAicHJpbWVzIjogNzg0OTggfQo=" },
  "missing": {}
}
```

You store what you want to keep and answer with status 200. slaim never speaks of
this run again.

## 2. The three calls

What holds for all of them:

- Check the token first, and answer 401 if it is wrong.
- Any status from 200 to 299 means that you did what was asked. Anything else, or
  no answer, means that you did not, and slaim tries again later.
- slaim does not follow redirects of these calls. The base address must be the
  final one.
- An answer must begin within 1 minute, be complete within 2, and have 16 MB at most.
- Answers are JSON. Text in the body of an answer that is no success is shown to
  the user, up to 300 characters: say there what is wrong.
- A run id is any text of 1 to 200 characters. A UUID is a good choice.
- Times are in milliseconds since 1970-01-01 UTC, as `Date.now()` gives them in
  JavaScript.

### claim: give me work

`POST <base>/claim`

| Field of the request | Meaning |
| --- | --- |
| `max` | The most runs that slaim takes now, from 0 to 100. With 0 it asks for nothing: answer `{ "jobs": {}, "runs": [] }`. slaim does that to see whether address and token are right. |
| `leaseSeconds` | For how long the runs are slaim's unless it renews that: 2700, which is 45 minutes. |

The answer:

| Field | Meaning |
| --- | --- |
| `runs` | Required. The runs, at most `max`; an empty list if you have none. |
| `jobs` | The jobs that these runs belong to, by key. Every key that a run names must be here, every time. |

A job:

| Field | Meaning |
| --- | --- |
| `name` | What people see in slaim, at most 200 characters. |
| `intent` | What matters for when and where the runs are done, in plain words, at most 4000 characters, e.g. "needed by 8 am, New York time". slaim's scheduling agent reads it as the user's own words. |
| `constraints` | What machines will do: `{ "os": "linux", "arch": "x86_64", "labels": ["bigmem"] }`. `os` is `linux` or `macos`, `arch` is `x86_64` or `arm64`, and the machine must have all of the `labels`, which slaim's admins have given to machines. Leave out what does not matter. |
| `files` | What the runs need, by path: `url` is where slaim gets the file, `sha256` its SHA-256 as 64 hexadecimal digits in lower case. |

None of these is required. slaim makes one job of its own for a key and puts the
runs in it, as long as you use that key: `name`, `intent` and `constraints` are
taken from the first answer that has it. If a day passes without a new run, slaim
closes the job, and makes a new one if the key comes again.

About `files`:

- List all files that the runs of the answer need, every time. slaim downloads
  only those that its job does not have yet.
- Within a job, a file cannot change: the same path always has the same
  `sha256`. For a new version of a program use a new job key.
- `url` is an `https` address that is open to all, such as one of a release or
  a bucket. slaim follows redirects, and tries three times. If the address is
  below your base address, slaim sends the token along; to others it does not.
- A small file can be in the answer itself, as a `data:` address, e.g.
  `"url": "data:,hello"` or, in base64, `"url": "data:;base64,aGVsbG8="`.

A run:

| Field | Meaning |
| --- | --- |
| `id` | Required. Never use one again, not even for the same task. |
| `job` | Required. A key of `jobs`. |
| `command` | Required. A line of shell. `/bin/sh` runs it in a directory of its own. |
| `resources` | Required: `{ "cores": 1, "memoryMb": 500 }`, and if you like `"gpus"` and `"diskMb"`, which are 0 otherwise. What the run needs. |
| `inputs` | The files to put in the run's directory before it starts: by the name there, the path in the job's `files`. In the path, `{os}` and `{arch}` stand for those of the machine, with the values above. Without `inputs` the directory is empty. |
| `results` | The names of up to 100 files that you want back. `stdout` and `stderr` are files too: what the command printed. |
| `env` | Environment variables. |
| `estimateMinutes` | How long the run takes, if you can tell. It helps slaim to plan. |

These fields mean what they mean in slaim's own API, and slaim checks them in the
same way. A field that it does not know is an error, so that a typing mistake
does not go unnoticed. slaim takes the runs that are right, and reports the others
as `refused`.

If a call fails or finds nothing, slaim asks again after 1 minute, then 2, 4, and
then every 5 minutes. It also asks for nothing while enough work waits.

### renew: these are still mine

`POST <base>/renew`, every 15 minutes, for all runs that slaim has and has not
reported. If it has none, it does not call.

| Field of the request | Meaning |
| --- | --- |
| `leaseSeconds` | For how long from now the runs are slaim's: 2700. |
| `runs` | The runs: the `id` of each, and its `state`, `waiting` or `running`. A run that has ended but is not reported yet counts as running. |

The answer has one field, `gone`: a list of the ids of those runs that are not
slaim's any more, because their lease had ended and you gave the work out again,
because you do not want them any more, or because you do not know them. slaim
cancels them and does not report them. This is also how you cancel a run.

If a call fails, slaim asks again after 1 minute, then 2, 4, and then every 5
minutes. So your service can be away for half an hour before the first lease ends.

### report: this is what came of it

`POST <base>/report`, one call for each run, soon after it ended.

| Field of the request | Meaning |
| --- | --- |
| `id` | The run. |
| `outcome` | See below. |
| `exitCode` | Of the command. Null if it did not run to its end. |
| `error` | Why it did not succeed, if slaim can tell: for a failed command the last line of its `stderr`; for a refused run what is wrong with it. |
| `startedAt`, `finishedAt` | When the command started and ended. Null if it never started. |
| `peakMemoryMb` | The most memory that it used, if it could be measured. |
| `machine` | The name of the machine that it ran on. |
| `url` | The page about it in slaim, where people who may use slaim find all that it wrote. Null for a refused run. |
| `files` | The content of the files that `results` named, by name, as base64. |
| `missing` | Those that are not in `files`, by name, and why: the command did not write it, it is too large, or its machine is gone. |

| `outcome` | What happened |
| --- | --- |
| `succeeded` | The command ended with exit code 0. |
| `failed` | It ended with another exit code, or could not be started. |
| `cancelled` | Somebody cancelled it in slaim. `files` and `missing` are empty. |
| `refused` | slaim did not take the run: something in it or in its job is wrong, or a file could not be downloaded or has another checksum. |

If a machine is lost while it runs a command, or runs short of memory, slaim
starts the command again elsewhere, and you hear only of the end. slaim does not
start a command again that failed.

The files of one report have 4 MB at most, all together; as base64, a request can
have nearly 6 MB. See whether your host takes that much, or name only small files.
Of a run that failed you get the files as well, as far as it wrote them. If the
machine with the files cannot be reached, slaim waits up to an hour with the
report.

What slaim does with your answer:

| Status | |
| --- | --- |
| 200 to 299 | Done. |
| 409 or 410 | The run is not slaim's any more. It forgets it. |
| any other | It reports this run again after 1 minute, then 2, 4, 8, and then every 15 minutes, for as long as it takes. |
| no answer | It reports all runs that have ended again, after 1 minute, then 2, 4, and then every 5 minutes. |

## 3. What your service must do right

1. **Store first, then answer.** A run must be in your database before you answer
   `claim`, and a result before you answer `report`. After your answer slaim does
   not ask again.
2. **Take a report twice and count it once.** If your answer gets lost, slaim
   sends the same report again. Answer 200 if the run already has this outcome.
3. **Give a run to one claim only.** Several users can have your service as a
   source, and one of them can ask while you still answer another. Section 4 has
   a query that is safe.
4. **Never use a run id again.** slaim takes each id once and ignores it from then
   on.
5. **Give up on lost runs.** When a lease has ended, mark the run as lost, and give
   the task out as a new run. The easiest time to look for them is at the
   beginning of each `claim`.
6. **Refuse late reports with 409.** After a long interruption slaim may report a
   run that you have given up. If you gave the task out again meanwhile, say 409.
   If not, you may as well take the result.
7. **Limit the tries.** A run that always fails would come back for ever. Count
   the runs of a task and stop after, say, three. After `cancelled`, do not try
   again at all: somebody wanted it to stop.

You need not think about claims whose answer got lost. slaim never renews those
runs, so they end as lost.

## 4. Two tables

Keep your tasks and their runs apart: a task is what you want done, and a run is one
try. For Postgres:

```sql
CREATE TABLE task (
  id     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job    text NOT NULL,                -- the key of its job
  work   jsonb NOT NULL,               -- command, resources, inputs, results
  state  text NOT NULL DEFAULT 'open', -- 'running' while slaim has a run of it; at last 'done', 'failed' or 'cancelled'
  result jsonb
);
CREATE INDEX task_open ON task (id) WHERE state = 'open';

CREATE TABLE run (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task        bigint NOT NULL REFERENCES task,
  state       text NOT NULL DEFAULT 'claimed', -- then the outcome that was reported, or 'lost'
  lease_until timestamptz NOT NULL,
  error       text,
  url         text                             -- the task's page in slaim
);
CREATE INDEX run_task ON run (task);
CREATE INDEX run_claimed ON run (lease_until) WHERE state = 'claimed';
```

**claim**, in one transaction. First, the runs whose leases have ended:

```sql
WITH lost AS (
  UPDATE run SET state = 'lost' WHERE state = 'claimed' AND lease_until < now() RETURNING task
)
UPDATE task
SET state = CASE WHEN (SELECT count(*) FROM run WHERE run.task = task.id) < 3 THEN 'open' ELSE 'failed' END
WHERE id IN (SELECT task FROM lost);
```

Then the new runs, with `$1` for `max` and `$2` for `leaseSeconds`. `FOR UPDATE SKIP
LOCKED` lets claims that come at the same time take different tasks, without
waiting for each other:

```sql
WITH open AS MATERIALIZED (
  SELECT id FROM task WHERE state = 'open' ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED
), picked AS (
  UPDATE task SET state = 'running' FROM open WHERE task.id = open.id RETURNING task.id, task.job, task.work
), started AS (
  INSERT INTO run (task, lease_until) SELECT id, now() + make_interval(secs => $2) FROM picked RETURNING id, task
)
SELECT started.id, picked.job, picked.work FROM started JOIN picked ON picked.id = started.task;
```

**renew**, with the ids as `$1`. Those that do not come back are `gone`:

```sql
UPDATE run SET lease_until = now() + make_interval(secs => $2)
WHERE id = ANY ($1::uuid[]) AND state = 'claimed' RETURNING id;
```

**report**, in one transaction. If this gives no row, the run was reported before, or
is not slaim's any more. Look at its `state`: answer 200 if it is `$2`, else 409.

```sql
UPDATE run SET state = $2, error = $3, url = $4 WHERE id = $1 AND state = 'claimed' RETURNING task;
```

If there is a row, set the `state` and the `result` of that task: `done` if the run
succeeded, `cancelled` if it was cancelled, and otherwise `open` or `failed`, as for
lost runs.

## 5. Safety

- **Whoever can put work into your pool runs programs on the cluster**, as the slaim
  user who added your service, on every machine that this user may use. So guard
  that side well. Do not let it be filled from outside, e.g. by pull requests from
  forks, or by a form on a public page that takes a command.
- **The token is a password.** Make it long and random, e.g. with
  `openssl rand -hex 32`, and give each slaim user one of their own. slaim needs at
  least 8 characters without spaces, quotes and backslashes. It sends the token only
  to addresses below your base address and never shows it again.
- **The checksums guard the files.** They can lie at any public address, as slaim
  runs nothing that has another SHA-256 than you said. So take care that nobody but
  you can change the checksums.
- **Commands, names and intents can be read by all users of that slaim.** Put no
  secrets there.
- slaim does not go to addresses that are not public, neither for your service nor for
  its files.

## 6. Try it

Before you add your service to slaim, ask it what slaim would ask. Here for the
example, which runs with Node.js 24 and needs nothing else:

    TOKEN=a-long-random-secret node examples/task-source.ts

    BASE=http://127.0.0.1:8421
    call() { curl -sS -w '\n%{http_code}\n' -H "Authorization: Bearer a-long-random-secret" -H "Content-Type: application/json" -d "$2" "$BASE/$1"; }

    call claim '{"max": 0, "leaseSeconds": 2700}'     # 200, and no runs
    call claim '{"max": 1, "leaseSeconds": 2700}'     # a run; take its id for what follows
    call renew '{"leaseSeconds": 2700, "runs": [{"id": "ID", "state": "running"}]}'
    call report '{"id": "ID", "outcome": "succeeded", "exitCode": 0, "error": null, "startedAt": 1798452000000, "finishedAt": 1798452093000, "peakMemoryMb": 10, "machine": "m1", "url": null, "files": {"result.json": "e30="}, "missing": {}}'

Send the report a second time: the answer must be 200 again, and nothing may be
counted twice. Then renew that run: it must be in `gone`. Try a wrong token: 401.

Then log in to slaim, open **Account**, and choose **Add source** under "Task
sources". Enter a name, the base address and the token. slaim calls `claim` with
`max` 0 at once and adds the source only if the answer is right; if not, it says why.
From then on the page shows:

- when your service last answered, and how many of its runs wait and run;
- for each of the three calls, why the last one failed, if it did. **Check now** tries
  again without waiting for a pause to end;
- **Pause**: slaim takes nothing new, and finishes and reports what it has;
- **Remove**: slaim cancels what it has and never calls you again. The leases of those
  runs end.

The runs are in a job of that user in slaim, which names the source. What is wrong
with a single run you find in the report that you get for it: keep its `error`.

If slaim adds your service and then takes nothing: it asks for work only while its
scheduling agent is on and works, and while less waits than its machines can use soon;
ten runs of each source may always wait.

To try a service on your own computer, use a slaim there with `devMode` on (see the
[README](https://github.com/syifan/slaim#quick-start-development)): it also takes
`http` addresses, and those of your own network.

## 7. What it does not do

- Files of more than 4 MB do not come back. Let the command upload them to a place of
  yours and report where they are.
- You do not see what a command writes while it runs.
- You cannot tell slaim that there is work: it finds it within 5 minutes.
- You are not told which machines are free. If runs need a certain kind, say so in the
  job's `constraints`.
