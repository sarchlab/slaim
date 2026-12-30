# slaim

Slurm in the AI era: a lightweight cluster job scheduler for teams whose members submit
work through AI agents.

[Website](https://sarchlab.github.io/slaim/) |
[Install](docs/install.md) |
[Documentation](#documentation)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/cluster-dark.webp">
  <img alt="slaim's Cluster page: cores in use by user over the last day, all machines as squares shaded by how busy they are, and a list of what needs attention" src="docs/public/cluster-light.webp">
</picture>

This is the demo. Its machines and people are made up.

## What is different

- **Agents are the users.** Work comes in through a REST API. The head serves an
  `llms.txt` that tells a user's agent how to submit jobs, upload inputs, watch them and
  fetch outputs. The website is there for people to look at.
- **Wishes in plain words.** People say what matters: "urgent, paper deadline Friday", or
  "do not run my jobs on epyc-020 between 8 am and 10 pm". An LLM, the policy agent, reads
  that and puts tasks in the machines' queues, in the order they should start.
- **A plain program starts the tasks.** On each machine a deterministic dispatcher starts
  what fits, by cores, memory, GPUs and load. The LLM never runs a command.
- **Nothing to install on the machines.** Linux and macOS machines are reached over SSH
  and need only a shell and common tools.
- **Slurm clusters count as machines too.** A partition is used like any other machine,
  by each user under their own account there.
- **Every decision is on record**, with the policy agent's reason for it.

## How it works

```text
Users' agents
   |  REST API
   v
Global queue               queued
   |  policy agent, an LLM
   v
A queue for each machine   pending
   |  dispatcher
   v
Machines over SSH,         running
and Slurm partitions
```

A job is a list of commands, and each command is a task. On the right is the state of a task
at each place; it ends as `succeeded`, `failed` or `cancelled`. slaim puts its input files on
the machine before it starts; its outputs stay there, to be fetched through the API. If its
machine is lost, or slaim stops it because the machine runs short of memory, it is queued
again, for the policy agent to place anew.

The server is one Node.js process on one machine, the head, with a SQLite database.

## Try it

With Node.js 24 or newer, git and an SSH client:

```sh
git clone --branch v0.1.0 https://github.com/sarchlab/slaim && cd slaim
npm ci
npm run build
npm run demo
```

After up to a minute it prints an address, `http://127.0.0.1:8420`. Log in there as `admin`.
You see a made-up cluster at work: machines, jobs, one of them with 100,000 tasks, failures,
and what the policy agent did and why. It needs no API key and no other machine, as the
workers and the agent's model are fakes.

## Install

This is the short path, for a head on Linux with git, an SSH client, and Node.js 24 at
`/usr/bin/node`. [docs/install.md](docs/install.md) explains each step, and what to do on macOS.

```sh
sudo install -d -o "$(id -un)" /opt/slaim
git clone --branch v0.1.0 https://github.com/sarchlab/slaim /opt/slaim
cd /opt/slaim
npm ci && npm run build

# The account that the head runs as, and its data directory
sudo useradd --system --home-dir /var/lib/slaim --shell /usr/sbin/nologin slaim-head
sudo install -d -o slaim-head -g slaim-head -m 0700 /var/lib/slaim
sudo install -o slaim-head -g slaim-head -m 0600 config.example.json /var/lib/slaim/config.json
sudo -u slaim-head "${EDITOR:-vi}" /var/lib/slaim/config.json   # your GitHub username, and the head's address

sudo cp deploy/slaim.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now slaim
sudo tailscale serve --bg 8420   # HTTPS for your tailnet only; a reverse proxy works as well
```

Then:

1. Open `https://<head>` and log in with GitHub.
2. Add a machine: run `curl -fsSL https://<head>/join.sh | sudo sh` on it, open the link that
   it shows, compare the SSH host key there with the one in the terminal, and approve.
3. Give the policy agent a model, under Admin > Policy agent. Until then tasks stay in
   the global queue.
4. Create an API token on the Account page, and point your agent to
   `https://<head>/llms.txt`.

## When Slurm is the better choice

slaim is young, and leaves out much that Slurm has. Know these limits before you use it:

- **It is for teams that trust each other.** Every user can run any program on the machines,
  under one service account (on Slurm, their own), and can read everybody's jobs and files.
- A task runs on one node; the tasks of a job can run on different ones.
- GPUs are counted, but not assigned: a task sees all GPUs of its machine. On Slurm
  partitions slaim does not use them at all.
- Memory limits are not enforced, except on Slurm clusters that do so. slaim measures what
  tasks use, and stops one when its machine runs short.
- Without a model for the policy agent, new tasks stay in the global queue. Its use can cost
  money; the website shows what a run cost if slaim knows the model's prices.
- slaim never deletes a job's record and uploads on the head, nor its outputs on the
  machines.
- Support for Slurm clusters is new.

## Upgrading

Any later slaim converts the database of any release since v0.1.0 when it starts, so you can
upgrade without losing data, and skip releases. An older slaim cannot open the converted
database: copy the data directory first, as [Upgrade](docs/install.md#upgrade) describes.

## Documentation

- [Install](docs/install.md): the head, HTTPS, the first machine, upgrade and backup
- [Machines](docs/machines.md): join, limits, notes, draining, removal
- [Slurm clusters](docs/slurm.md): partitions, users' accounts, what is different there
- [The policy agent](docs/policy-agent.md): models, what it decides, sessions, failures, its record
- [How tasks run](docs/how-tasks-run.md): directories, inputs, outputs, memory
- [Configuration](docs/configuration.md): `config.json`, the data directory, the Admin console
- [Task sources](docs/task-sources.md): let slaim fetch work from a service of yours. Every
  slaim serves this page too, at `/task-sources.md`, for the agent that writes the service
- [Requirements](docs/requirements.md): the full specification

## Development

```sh
npm ci
npm run typecheck && npm test
npm run dev:web   # the website with hot reload, beside `npm run dev`
```

[docs/development.md](docs/development.md) has the rest: a local head, the demo, integration
tests, and what is where in the source.

## License

[MIT](LICENSE). slaim is developed at [HUSCARL](https://huscarl.studio), the Human-Centered
System & Computer Architecture Lab at William & Mary.
