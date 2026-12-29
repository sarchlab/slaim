# Configuration

Only what the head must know before it can start is in a file, `config.json`. Everything
else is set by admins on the website, kept in the database and applied
without a restart.

## config.json

```sh
slaim [data-directory]      # default: the current directory
```

The head reads `config.json` from its data directory. Every key is optional.
See [config.example.json](https://github.com/sarchlab/slaim/blob/main/config.example.json).

| Key | Default | Meaning |
| --- | --- | --- |
| `listen.host`, `listen.port` | `127.0.0.1`, `8420` | Where the HTTP server binds. |
| `publicUrl` | `http://127.0.0.1:8420` | URL at which users and workers reach the head. Given to tasks as `SLAIM_URL`. |
| `auth.admins` | `[]` | GitHub usernames made admins at every start. |
| `auth.devMode` | `false` | Log in as any known user without GitHub; task sources may be in the head's own network. [Development](development.md) only. |

Keys of earlier versions (`dataDir`, `retentionDays`, `auth.githubClientId`,
`ssh`, `monitor`, `agent`) are refused at start-up with a message that says
what became of them.

## The data directory

The data directory holds:

| Path | What |
| --- | --- |
| `config.json` | The file above. |
| `slaim.db` | The SQLite database: jobs, machines, users, settings. |
| `id_ed25519`, `id_ed25519.pub` | The head's SSH key pair. |
| `user_keys/<user>/` | The SSH key pair of a user who has connected an account on a Slurm cluster. |
| `host_keys/` | The SSH host keys of machines that joined with the join command, one file per address. |
| `users/<user>/jobs/<job>/inputs/` | The input files uploaded for a job. `<user>` is the GitHub login in lower case. |
| `artifacts/` | The [artifacts](#artifacts) of all users, each stored once, under its SHA-256. |
| `staging/` | Uploads in progress, and files being fetched for task sources. |

A newer slaim converts the database of an older one when it starts, and an older slaim
cannot open it after that: see [Upgrade](install.md#upgrade) and
[Back up](install.md#back-up).

## Admin console

The Admin page, for admins only:

| Tab | Settings |
| --- | --- |
| Users | Who may log in, who is an admin, how much each user has stored as [artifacts](#artifacts) and their quota, and how many days an unused artifact is kept (30). Nobody can remove or demote themselves; another admin can. |
| Scheduler | The dispatcher's hardware safety: the share of each machine's memory that is kept free (0.1), load factor and tolerance. Admins only. |
| Policy agent | The global note in plain language; the agent's models in the order it tries them, each with its provider, model, base URL, prices and API key or ChatGPT sign-in; maximum steps per run (20) and minutes between routine runs (10). |
| Monitor | Poll interval (default 10 s) and the one for Slurm clusters (60 s), failed polls before a worker is unreachable and its tasks are requeued (3), minutes between probes of a machine in the `error` state, of partitions and of accounts that do not work (5), minutes a job waits before the agent is told (60). |
| SSH defaults | SSH user (`slaim`) and work directory (`slaim`, relative to that user's home) of newly added machines, and extra arguments for every `ssh` login but those to users' own accounts. |
| Audit log | Who changed what when, from what to what, for: scheduler parameters, the policy agent's models, its other settings and the ChatGPT sign-ins, monitor settings, SSH defaults, how long artifacts are kept, the global note, and a machine's SSH settings and note; and which machines were let join. Changes of users and their quotas are not recorded, nor the agent's: its changes of notes are in its runs. |

The policy agent cannot change these settings, apart from the global note on
an admin's word.

## Artifacts

An artifact is a file that a user uploads to the head once, e.g. a build from a CI job, so
that the user's task sources can name it as an input file: [Task sources](task-sources.md)
tells how. Each user has a quota for them, 50 GiB unless an admin has changed it on
Admin > Users. A lower quota stops no task and deletes nothing. Only new artifacts that would
exceed it are refused.

In the API, `PUT /api/admin/users/<login>` sets the quota as `artifactQuotaBytes`, and
`GET /api/admin/users` returns it with what is stored, `artifactBytes`.
