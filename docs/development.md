# Development

## Quick start

Requires Node.js 24 or newer, git and an SSH client.

```sh
git clone https://github.com/sarchlab/slaim && cd slaim
npm install
npm run build
mkdir data
cat > data/config.json <<'EOF'
{ "auth": { "admins": ["me"], "devMode": true } }
EOF
npm start -- data         # http://127.0.0.1:8420, log in as "me"
```

The argument is the [data directory](configuration.md#the-data-directory) (default: the
current directory). It holds `config.json`, and slaim keeps everything else it stores
there too.

`devMode` skips GitHub: anyone who can reach the server can log in as any
known user. It also lets [task sources](task-sources.md) and their files be at `http`
addresses and in the head's own network. Never use it in a deployment.

During development, `npm run dev` restarts the head on changes (Node runs the
TypeScript directly, with `./data` as the data directory) and `npm run dev:web` serves the
website with hot reload.

## The demo

It needs [Node.js](https://nodejs.org/en/download) 24 or newer, git and an SSH
client, on Linux or macOS:

```sh
git clone --branch v0.1.0 https://github.com/sarchlab/slaim && cd slaim
npm ci
npm run build
npm run demo
```

`npm run demo` fills a new data directory with a cluster at scale (200 fake
machines, about 40 users and 2,500 jobs, one of them with 100,000 tasks, and
a day of use) and serves it with fake workers at `http://127.0.0.1:8420`, in
dev mode (log in as `admin`). It says so once the data is there, which takes up to a minute.
Nothing in it is real, and it needs no API key: a stand-in for the policy agent's model
keeps the machines' queues filled, and does not read what one writes to it.
`PORT=8500 npm run demo` uses another port.

To see a task source at work, run the example beside the demo, and add it there
under Account > Task sources, with the address `http://127.0.0.1:8421` and the same
token. The demo's fake workers run no programs: they send back made-up results
within a minute or two.

```sh
TOKEN=a-long-random-secret node examples/task-source.ts
```

## Tests

```sh
npm run typecheck
npm test                  # unit tests: fake executor, mock model, scripts on local sh
npm run test:integration  # Docker containers with sshd as workers, and one with Slurm; skipped without Docker
npm run perf              # times the API calls of the website's pages against the demo's data
```

## The documentation

The pages in `docs/` are read on GitHub and on <https://sarchlab.github.io/slaim/>, so they
are plain Markdown, with relative links among them and full addresses for everything else.
The site is made with VitePress, a package of its own in `docs/`:

```sh
cd docs
npm ci
npm run dev               # or: npm run build
```

`docs/requirements.md` is the specification of slaim. It is not on the site.

## Source layout

| Path | What |
| --- | --- |
| `src/scheduler.ts` | The deterministic dispatcher's rule, a pure function from the machines' queues to the tasks that start. |
| `src/dispatcher.ts` | Feeds it from the database and starts those tasks. |
| `src/artifacts.ts` | Stores verified task source uploads and reclaims expired files. |
| `src/inputs.ts` | Brings tasks' input files to the machines where they start. |
| `src/recurrence.ts` | When a repeating wake-up is due next, in local time. |
| `src/monitor.ts` | Polls workers, each on its own: finished and lost tasks, memory peaks, load. |
| `src/partitions.ts` | The same for partitions of Slurm clusters, under each user's account; and whether these accounts work. |
| `src/taskpolls.ts` | What both do with an answer: asks about tasks and records what became of them. |
| `src/accounts.ts`, `src/keys.ts` | Under which account and with which SSH key slaim reaches a machine for a user. |
| `src/executor/` | What the head does on workers: `SshExecutor`, the sh scripts it runs, those for Slurm (`slurm.ts`), `FakeExecutor`. |
| `src/join.ts` | The join command's script, and the machines that ask to join. |
| `src/policy/` | Events, when they start a run, batches and retries; the agent and its tools; how much work each machine has. |
| `src/submission.ts` | What a job and its tasks may be, from the API or a task source. |
| `src/sources.ts`, `src/outside.ts` | Fetches work from task sources and reports what came of it; its HTTP client, which keeps out of the head's own network. |
| `src/api.ts`, `src/auth.ts` | REST API, GitHub device flow and tokens. |
| `src/instructions.ts` | The instructions for users' agents, served at `/llms.txt`. |
| `src/config.ts`, `src/settings.ts` | The start-up config file; the settings admins edit on the website. |
| `src/db.ts` | SQLite schema, its conversion from earlier versions, and data access. |
| `examples/task-source.ts` | A task source to copy; the tests use it. |
| `scripts/` | The demo and `npm run perf`. |
| `web/` | The website (Vite + React, Mantine, TanStack Query). |
| `docs/` | This documentation and its website (VitePress). |
