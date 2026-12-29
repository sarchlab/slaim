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
- A **lease** is the time for which you promise a run to slaim. slaim keeps renewing
  it while it has the run. When a lease is over, you may mark the run as lost, and give
  the work out again as a new run. Until you mark it, the run is still slaim's.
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

You store what you want to keep and answer with status 200; the body does not
matter. slaim never speaks of this run again.

## 2. The three calls

What holds for all of them:

- Check the token first, and answer 401 if it is wrong.
- Any status from 200 to 299 means that you did what was asked. Anything else, or
  no answer, means that you did not, and slaim tries again later. (To `report`, 409
  and 410 are answers as well.)
- slaim does not follow redirects of these calls. The base address must be the
  final one.
- The answers to `claim` and `renew` are JSON objects, as described below. They must
  begin within 1 minute, be complete within 2, and have 4 MB at most, or as much as the
  request if that is more. If one is not like that, slaim takes nothing of it, and it
  counts as a call that failed.
- For `report` only the status counts. The body may be empty.
- If the status is not one of success, say in the body what is wrong, as plain text or
  JSON: the user is shown the first 300 characters.
- Leave out what you have no value for. A `null` is an error where slaim expects a
  value.
- Times are in milliseconds since 1970-01-01 UTC, as `Date.now()` gives them in
  JavaScript.
- A **plain relative path**, as slaim wants them for files, has no line break, and none
  of its parts between slashes is empty, `.` or `..`: `bin/run.sh`, but not
  `/bin/run.sh`, `./run.sh` or `bin/`.

### claim: give me work

`POST <base>/claim`

| Field of the request | Meaning |
| --- | --- |
| `max` | The most runs that slaim takes now, from 1 to 100. |
| `leaseSeconds` | For how long to promise the runs to slaim: 2700, which is 45 minutes. |

The answer:

| Field | Meaning |
| --- | --- |
| `runs` | Required. A list of runs, at most `max`. If you have none: `{ "runs": [] }`. |
| `jobs` | The jobs that these runs belong to, by key. A key is any text. Every one that a run names must be here, every time. |

A job:

| Field | Meaning |
| --- | --- |
| `name` | What people see in slaim, at most 200 characters. |
| `intent` | What matters for when and where the runs are done, in plain words, at most 4000 characters, e.g. "needed by 8 am, New York time". slaim's scheduling agent reads it as the user's own words. |
| `constraints` | What machines will do: `{ "os": "linux", "arch": "x86_64", "labels": ["bigmem"] }`. `os` is `linux` or `macos`, `arch` is `x86_64` or `arm64`, and the machine must have all of the `labels` (100 at most), which slaim's admins have given to machines. Leave out what does not matter. |
| `files` | What the runs need, by path: a plain relative one, of at most 255 bytes between slashes and 800 in all. Each requires `sha256`, its SHA-256 as 64 hexadecimal digits in lower case. Specify `url` to fetch it, or omit it for an artifact you uploaded to slaim. |

None of these is required: `{}` is a job. slaim makes one job of its own for a key and
puts the runs in it, as long as you use that key: `name`, `intent` and `constraints`
are taken from the first answer that has it. Once a day has passed without a new run
and all runs are reported, slaim closes the job. If the key comes again after that, or
after somebody closed or cancelled the job in slaim, slaim makes a new one.

About `files`:

- List all files that the runs of the answer need, every time. slaim downloads
  only those that its job does not have yet.
- Within a job, a file cannot change: the same path always has the same
  `sha256`. For a new version of a program use a new job key.
- Two paths of a job must not differ only in upper and lower case, or in how Unicode
  writes a letter such as é, which macOS does not tell apart. And none can be a directory
  of another.
- For a remote file, `url` is an `https` address that is open to all, such as one of a release or
  a bucket. slaim follows redirects, and tries three times. If the address is
  below your base address, slaim sends the token along; to others it does not.
- A small file can be in the answer itself, as a `data:` address, e.g.
  `"url": "data:,hello"` or, in base64, `"url": "data:;base64,aGVsbG8="`.

**Reusable artifacts.** Upload before offering runs. For example, set
`files` to `{"bin/linux-arm64": {"sha256": "<digest>"}}`. A service
requiring URLs may also supply `"url": "<slaim publicUrl>/api/artifacts/<digest>"`.
Both forms select a local artifact of the user who registered the source.
A missing artifact leads to a refusal, never an HTTP download. Use
`inputs` on each run to select the right file, e.g.
`{"program": "bin/{os}-{arch}"}`. Ordinary uploads and remote files still
work. The artifact itself has no download URL.

Create a token in **Account → API tokens → Access → Artifact upload only**
or send `POST /api/tokens` with `{"name":"CI","kind":"upload"}` as the
source owner. Keep the token in the uploader's secrets. It can only check
and upload artifacts. Do not include it in any source answer or command.
Revoke it on Account or with `DELETE /api/tokens/<id>` using a full token.

Send `Authorization: Bearer <token>` to the head for both requests below.

- `HEAD /api/artifacts/<digest>` returns 200, the quoted digest in `ETag`
  and the byte length in `Content-Length` for your own upload, refreshing
  its retention. A 404 means you must upload, even if someone else has
  already uploaded the same bytes.
- `PUT /api/artifacts/<digest>` takes the raw file and requires
  `Content-Length` (411 if missing). slaim checks length and SHA-256 before
  accepting it. Expect 201 or, on a repeat, 200 and a JSON object with
  `sha256` and `size` in bytes. A mismatch returns 400, insufficient quota 413.
  Server and proxy request timeouts apply. After an interrupted upload,
  check with `HEAD` and retry the entire file if missing. Partial uploads
  cannot be resumed.

Each owner pays once per digest. The head keeps one copy on disk. New uploads
have seven days of retention, renewed on successful checks and uploads.
An open job or one with queued, pending or running tasks keeps all its
artifact inputs. The head starts a fresh seven days when it detects the
last release. Cleanup runs at startup and every ten minutes. Worker caches
and task directories follow the usual worker lifecycle.

A run:

| Field | Meaning |
| --- | --- |
| `id` | Required. Any text of 1 to 200 characters; a UUID is a good choice. Never use one again, not even for the same task. |
| `job` | Required. A key of `jobs`. |
| `command` | Required, and not empty. Shell text, which `/bin/sh` runs in a directory of its own. |
| `resources` | Required. What the run needs: `{ "cores": 1, "memoryMb": 500 }`, and if you like `"gpus"` and `"diskMb"`, which are 0 otherwise. `cores` and `memoryMb` are above 0 and may be fractions, `gpus` is a whole number. |
| `inputs` | The files to put in the run's directory before it starts: by the name there, the path in the job's `files`. In the path, `{os}` and `{arch}` stand for those of the machine, with the values above. Without `inputs` the directory is empty. |
| `results` | The names of up to 100 files that you want back, as plain relative paths in the run's directory. `stdout` and `stderr` are files too: what the command printed. |
| `env` | Environment variables, `{ "SEED": "7" }`. A name has letters, digits and `_`, and does not begin with a digit. A value is text, also if it is a number: `"7"`, not `7`. |
| `estimateMinutes` | How long the run takes, if you can tell; above 0. It helps slaim to plan. Nothing ends a run for its time, except where slaim uses another scheduler, Slurm: there it is stopped after three times as long (an hour at least, and at most what Slurm allows) and started again with the longest time allowed, unless slaim's policy agent decides on other times. slaim does not put a run there whose estimate is above that longest time. |

A name in `inputs` is a plain relative path, of at most 255 bytes between slashes and
1000 in all. `stdout`, `stderr` and `.slaim` are taken, in any case and also as
directories, and two names must not clash, as two paths of a job must not. That there
is a file at the path is only seen when the run is to start, since `{os}` and `{arch}`
are known only then: if there is none, the run has `failed`.

If something is wrong, it depends on what, how much slaim leaves out:

| What is wrong | What slaim does |
| --- | --- |
| The answer as a whole: it is no JSON object, `runs` is not a list or `jobs` no object, there are more than `max` runs, or one of them has no valid `id` or no `job`. | It takes **nothing** of the answer, and shows the user why. It cannot tell you: it reports none of these runs and does not renew them, so their leases end. The call has failed. |
| A run's job: `jobs` has nothing under its key, or something wrong; or one of its files cannot be downloaded, has another checksum, or had another one before. | It reports **all runs of this job** in the answer as `refused`, also those that do not need that file. |
| A run by itself: any other field. | It reports **this run** as `refused`, and takes the others. |

A field that slaim does not know, in a job or a run, is wrong too, so that a typing
mistake does not go unnoticed. The `error` in the report says which one it is. After a
refusal slaim waits for a minute before it asks for more.

If a call fails or finds nothing, slaim asks again after 1 minute, then 2, 4, and
then every 5 minutes. It does not ask for work while enough of it waits, and also not
while `renew` is due or fails.

### renew: these are still mine

`POST <base>/renew`, every 15 minutes, for all runs that slaim has and has not
reported.

| Field of the request | Meaning |
| --- | --- |
| `leaseSeconds` | For how long from now to promise the runs to slaim: 2700. |
| `runs` | The runs: the `id` of each, and its `state`, `waiting` or `running`. A run that has ended but is not reported yet counts as running. |

The list of runs can be empty. So slaim asks when a user adds your service, gives it
another token or checks it, to see whether address and token are right, and after a
report that you did not take. Answer as always: `{ "gone": [] }`.

The answer has one field, `gone`, which is required: a list of the ids of those runs
that are not slaim's any more, because you have marked them as lost, because you do not
want them any more, or because you do not know them. slaim cancels them and does not
report them. This is also how you cancel a run. More ids than there are in the request
are an error.

If a call fails, slaim asks again after 1 minute, then 2, 4, and then every 5
minutes. So your service can be away for half an hour before the first lease is over.

**When a lease is over**, slaim goes on with the run all the same: only `gone` ends it.
If your service was away for an hour, the work of that hour need not be lost. The run is
slaim's until you mark it as lost, and the place to do that is the beginning of `claim`.
Until then, take a late renewal like any other, and a late report, too. slaim does its
part: after an interruption, on whichever side, it renews what it has before it asks
for more work.

### report: this is what came of it

`POST <base>/report`, one call for each run, soon after it ended.

| Field of the request | Meaning |
| --- | --- |
| `id` | The run. |
| `outcome` | See below. |
| `exitCode` | Of the command. Null if it did not run to its end. |
| `error` | Why the run failed or was refused: for a failed command the last line of its `stderr`, for a refused run what is wrong with it. Null if it `succeeded` or was `cancelled`, or if a failed command wrote nothing there. |
| `startedAt` | When the command started. Null if it never did. |
| `finishedAt` | When the run was over: when the command had ended, or the run was cancelled or could not start. Null only if it was `refused`. |
| `peakMemoryMb` | The most memory that it used. Null, or 0, if that could not be measured, e.g. as the command was too short. |
| `machine` | The name of the machine that it was on. Null if it was on none. |
| `url` | The page about it in slaim, where people who may use slaim find all that it wrote. Null for a refused run. |
| `files` | The content of the files that `results` named, by name, as base64. |
| `missing` | Those that are not in `files`, by name, and why, in words: the command did not write it, it is too large, or its machine is gone. |

All fields are always there. `files` and `missing` together have every name in
`results`, but nothing for a run that was `cancelled` or `refused`.

| `outcome` | What happened |
| --- | --- |
| `succeeded` | The command ended with exit code 0. Look at `missing` all the same: without its results the run may be worth nothing to you. |
| `failed` | It ended with another exit code, or could not start, as a file in `inputs` is not among those of the job. Then `exitCode` and `startedAt` are null. |
| `cancelled` | Somebody cancelled it in slaim, before it started or while it ran. |
| `refused` | slaim did not take the run: see [claim](#claim-give-me-work). |

If a machine is lost while it runs a command, or runs short of memory, or if Slurm
stops the command as its time is up, slaim starts the command again, and you hear only
of the end. slaim does not start a command again that failed.

The files of one report have 4 MB at most, all together; as base64, a request can
have nearly 6 MB. See whether your host takes that much, or name only small files.
Of a run that failed you get the files as well, as far as it wrote them. If the
machine with the files cannot be reached, slaim waits up to an hour with the
report.

What slaim does with your answer:

| Status | |
| --- | --- |
| 200 to 299 | Done. The body does not matter. |
| 409 or 410 | The run is not slaim's any more, as you have marked it as lost or do not want it. slaim forgets it. The body does not matter. |
| any other, or no answer | It calls `renew` with no runs. If you answer that as you should, the failure is about this run, e.g. as its report is too large for your host: slaim reports it again after 1 minute, then 2, 4, 8, and then every 15 minutes, for as long as it takes, and goes on with the others. If not, e.g. as the token is wrong, all reports wait: for 1 minute, then 2, 4, and then every 5 minutes. |

## 3. What your service must do right

1. **Store first, then answer.** A run must be in your database before you answer
   `claim`, and a result before you answer `report`. After your answer slaim does
   not ask again.
2. **Take a report twice and count it once.** If your answer gets lost, slaim reports
   the run again. The `id` and the `outcome` are the same then, but `files` and `missing`
   may differ, e.g. if the machine with the files has gone away since. So go by the `id`:
   if you have stored a report of this run, keep that one and answer 200.
3. **Give a run to one claim only.** Several users can have your service as a
   source, and one of them can ask while you still answer another. Section 4 has
   a query that is safe.
4. **Never use a run id again.** slaim takes each id once and ignores it from then
   on.
5. **Give up on lost runs.** At the beginning of each `claim`, mark all runs as lost
   whose lease is over. Their tasks can then be given out as new runs, by this claim or
   a later one. Do not mark them earlier: until then, slaim may still come back with
   them, as said under [renew](#renew-these-are-still-mine).
6. **Then say so.** If slaim still comes with a run that you have marked as lost, name it
   in `gone`, and answer its report with 409, also if its task was not given out again
   yet.
7. **Limit the tries.** A run that always fails would come back for ever. Count
   the runs of a task and stop after, say, three. After `cancelled`, do not try
   again at all: somebody wanted it to stop.

You need not think about claims whose answer got lost. slaim never renews those
runs, so you find them as lost.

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

**renew**, with the ids as `$1`. Those that do not come back are `gone`. This also keeps
runs whose lease is over, if `claim` has not marked them as lost yet:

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
succeeded and no result is `missing`, `cancelled` if it was cancelled, and otherwise
`open` or `failed`, as for lost runs.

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
- Only the source owner can append batches via the API to a source job.
  This includes jobs without artifacts yet, because a queued command could
  read one the source adds later. Admins can still append to ordinary jobs.
- **Keep secrets out of jobs.** All users see job descriptions, commands,
  environments, ordinary uploaded files and the saved `stderr` preview.
  All users may read task files and archives for ordinary jobs. For jobs
  with artifacts only the owner can use those APIs, since a task directory
  can include artifact copies. A source acts on behalf of its owner and
  can request files as results. Tasks under the same worker account share
  filesystem access. Use only trusted sources and workers.
- slaim does not go to addresses that are not public, neither for your service nor for
  its files.

## 6. Try it

Before you add your service to slaim, ask it what slaim would ask. Here for the
example, which runs with Node.js 24 and needs nothing else:

    TOKEN=a-long-random-secret node examples/task-source.ts

    BASE=http://127.0.0.1:8421
    call() { curl -sS -w '\n%{http_code}\n' -H "Authorization: Bearer a-long-random-secret" -H "Content-Type: application/json" -d "$2" "$BASE/$1"; }

    call renew '{"leaseSeconds": 2700, "runs": []}'   # 200, and nothing is gone
    call claim '{"max": 1, "leaseSeconds": 2700}'     # a run; its id is ID in what follows
    call renew '{"leaseSeconds": 2700, "runs": [{"id": "ID", "state": "running"}]}'
    call report '{"id": "ID", "outcome": "succeeded", "exitCode": 0, "error": null, "startedAt": 1798452000000, "finishedAt": 1798452093000, "peakMemoryMb": 10, "machine": "m1", "url": null, "files": {"result.json": "e30="}, "missing": {}}'

Send the report a second time: the answer must be 200 again, and nothing may be
counted twice. Then renew that run: it must be in `gone`. Try a wrong token: 401.

Then log in to slaim, open **Account**, and choose **Add source** under "Task
sources". Enter a name, the base address and the token. slaim calls `renew` with no runs
at once and adds the source only if the answer is right; if not, it says why. From then
on the page shows:

- when your service last answered, and how many of its runs wait, run, or have ended and
  are not reported yet;
- for each of the three calls, why the last one failed, if it did. **Check now** tries
  again without waiting for a pause to end;
- **Pause**: slaim takes nothing new, and finishes and reports what it has;
- **Remove**: slaim cancels what it has not finished, and begins no more calls to you:
  what has ended and is not reported yet is never reported. The leases of all those
  runs end. If you want the results, pause first, and remove the source once no run
  waits, runs or is still to be reported.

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
- You cannot tell slaim that there is work: it finds it within 5 minutes, as long as it
  wants more and your service answers.
- You are not told which machines are free. If runs need a certain kind, say so in the
  job's `constraints`.
