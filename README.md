# slaim

Slurm in the AI era: a lightweight cluster job scheduler for teams whose
members submit work through AI agents.

- **One head, bare workers.** The head is one Node.js process. Workers are
  Linux or macOS machines reached over SSH; they need nothing installed
  beyond sshd, a POSIX shell and common tools (curl, ps, tar). Partitions of a
  Slurm cluster can be used as well, by each user under their own account there.
- **Agents are the users.** Work comes in through a REST API. The site serves
  an [llms.txt](src/instructions.ts) that tells a user's agent how to submit
  jobs, upload inputs and fetch outputs.
- **Two levels of scheduling.** New tasks wait in a global queue. An LLM
  policy agent reads what people want in their own words (the admins' global
  note, machines' notes, sessions such as "do not run my jobs on marin-5
  between 8 am and 10 pm", the intents of jobs) and moves tasks in bulk into
  per-machine queues, in the order they should start. On each machine a
  deterministic dispatcher starts the tasks of its queue as they fit (a
  resource ledger per worker with the memory that the agent books for each
  task, a memory reserve, a load limit). Without the agent, and so without an API key or a ChatGPT subscription for
  it, nothing leaves the global queue; what is already in machines' queues
  still starts.

A task is `queued` (in the global queue), then `pending` (in a machine's
queue), `running`, and at last `succeeded`, `failed` or `cancelled`.

slaim can also fetch work by itself: a user names a service that has some, on the
Account page, and slaim takes as much as its machines can use and reports what came
of it. Such a **task source** needs three HTTP calls.
[docs/task-sources.md](docs/task-sources.md), which every slaim also serves at
`/task-sources.md`, says how to write one, and
[examples/task-source.ts](examples/task-source.ts) is one.

The full specification is in [docs/requirements.md](docs/requirements.md).

## Quick start (development)

Requires Node.js 24 or newer.

    npm install
    npm run build
    mkdir data
    cat > data/config.json <<'EOF'
    { "auth": { "admins": ["me"], "devMode": true } }
    EOF
    npm start -- data         # http://127.0.0.1:8420, log in as "me"

The argument is the data directory (default: the current directory). It holds
`config.json`, and slaim keeps everything else it stores there too.

`devMode` skips GitHub: anyone who can reach the server can log in as any
known user. It also lets task sources and their files be at `http` addresses and in
the head's own network. Never use it in a deployment.

During development, `npm run dev` restarts the head on changes (Node runs the
TypeScript directly, with `./data` as the data directory) and `npm run dev:web` serves the site with hot reload.

`npm run demo` fills a new data directory with a cluster at scale (200 fake
machines, about 40 users and 2,500 jobs, one of them with 100,000 tasks, and
a day of use) and serves it with fake workers at http://127.0.0.1:8420, in
dev mode (log in as `admin`). `npm run perf` times the API calls of the
website's pages against the same data.

To see a task source at work, run the example beside the demo, and add it there
under Account > Task sources, with the address `http://127.0.0.1:8421` and the same
token. The demo's fake workers run no programs: they send back made-up results
within a minute or two.

    TOKEN=a-long-random-secret node examples/task-source.ts

## Deployment

### Reusable files for task sources

A CI job can upload a build once with a dedicated **Artifact upload only**
token. Each user uploads their own files. See the [task source protocol](docs/task-sources.md)
for the upload and distribution API. In **Admin → Users**, set each
user's quota in GiB (default 50). The API uses bytes in `artifactQuotaBytes`
on `PUT /api/admin/users/<login>` and returns usage as `artifactBytes`.
Lowering the limit blocks new storage over quota, leaving existing files
and tasks intact. Unused artifacts expire after seven days. If a server or
proxy times out during upload, check with `HEAD` and retry the whole file
if missing.

The owner and admins can append batches to ordinary open jobs. Only the
source owner may append to a task source job, because a queued command
could read artifacts the source adds later. For jobs with artifact inputs,
only the owner can list and download task outputs and archives through the
API. The `stderr` preview remains visible to everyone on the cluster.

### 1. Head

Pick any machine that can SSH to the workers.

    git clone https://github.com/syifan/slaim /opt/slaim && cd /opt/slaim
    npm ci && npm run build

Create the account the head runs as, then its data directory, which that
account must own and only it should be able to read (it will hold the head's
SSH key and the policy agent's API keys or ChatGPT sign-in), then the config
file. The directory
is also the account's home, where `ssh` keeps its `known_hosts`:

    sudo useradd --system --home-dir /var/lib/slaim --shell /usr/sbin/nologin slaim-head
    sudo install -d -o slaim-head -g slaim-head -m 0700 /var/lib/slaim
    sudo install -o slaim-head -g slaim-head -m 0600 config.example.json /var/lib/slaim/config.json
    sudo -u slaim-head "${EDITOR:-vi}" /var/lib/slaim/config.json

Run it as a service, so that it restarts automatically:

- Linux: [deploy/slaim.service](deploy/slaim.service) (systemd), which uses
  the account and directory above.
- macOS: [deploy/com.slaim.head.plist](deploy/com.slaim.head.plist)
  (launchd). The account named as `UserName` there must own the data
  directory in the same way (`chown`, mode 0700).

The service starts slaim in its data directory. On first start the head
creates its database and its SSH key pair there.
Stopping or restarting the head does not affect running tasks: they run
detached on the workers, and the head reconciles its database with them when
it starts.

### 2. HTTPS

slaim serves plain HTTP and should listen on 127.0.0.1. Put it on your
tailnet with HTTPS using [Tailscale Serve](https://tailscale.com/kb/1312/serve):

    tailscale serve --bg 8420

This makes it reachable at `https://<head>.<tailnet>.ts.net` for devices on
the tailnet only. Set `publicUrl` in `config.json` to that URL: it appears in
the instructions and the join command, and tasks that fetch inputs themselves
use it. A reverse proxy works as well. Do not expose slaim to the internet.

### 3. Login

Users log in with GitHub through the OAuth Device Flow: the site shows a
code and the user enters it at github.com/login/device. slaim ships with the
client ID of its own OAuth App, so there is nothing to set up. Only GitHub
users that an admin has added can log in; the first admins are named in
`config.json`.

### 4. Workers

Run the join command, which the Machines page shows too, on each new machine.
Its SSH server must be on; on macOS that is Remote Login (System Settings >
General > Sharing).

    curl -fsSL https://<head>/join.sh | sudo sh

It creates the service account (default `slaim`), installs the head's public
key, shows a link and waits. Open the link on any device, log in as an admin,
compare the SSH host key with the one in the terminal, and approve. The head
then connects to the machine and probes it. If slaim can use it, it is
registered and ready at once; if not, nothing is changed, and the page says
why. The command says only that it failed, as the reason can tell how a machine
is registered. Run it again for a new link then. A link works for an hour, and
not beyond a restart of the head. Stopping the command does not matter: the
link still works.

The machine joins under its host name up to the first dot, and at its Tailscale
IPv4 address if it has one, else at its host name. The port is 22, whatever the
head's `~/.ssh/config` says. To choose others:

    curl -fsSL https://<head>/join.sh | sudo sh -s -- --name m1 --address m1.lab:2222

From then on the head accepts only the SSH host key that the machine reported,
also if the extra `ssh` arguments switch that check off or name other files. It
keeps the key in `host_keys/` in its data directory, even when the machine is
removed. After a machine was installed anew, run the join command there again:
once approved, the new host key takes the place of the old one, and the machine
keeps its labels, limits and note. The command sets up the default account only:
if the machine is registered with an SSH user of its own, create that account
and authorise the head's public key for it first.

To give a machine labels, or to limit how much of it slaim may use, add it by
hand. Run the command with `--account-only`, which creates the account and does
not ask to join, then fill in the form under "Add it by hand" on the Machines
page. The head trusts the host key that such a machine shows at the first
connection, unless it has a key on record for the address from an earlier join:
then only that one is accepted, and only the join command replaces it.

A machine gets the SSH user and work directory that are the defaults at that
moment (Admin > SSH defaults), unless you give it its own. To change them
later, use "SSH settings" on the machine's page. That works only while the machine is
idle: drain it and wait for its tasks. The machine is then probed with the new
values; files of earlier tasks stay where they were written.

How much slaim may use of a machine can be changed at any time, with "Limits" on
the machine's page (`PUT /api/admin/machines/<name>/limits` with `capCores`,
`capMemoryMb` and `capGpus`, each a number, or null for all there is). It counts
at once, and the policy agent is told. A lower limit stops nothing: running tasks
go on, and new ones start once there is room below it. Pending tasks that are too
large for it go back to the global queue.

The head uses the system `ssh`, so host aliases from the head account's
`~/.ssh/config` and Tailscale names work as machine addresses.

To remove a machine: drain it on its page, wait for its tasks, remove it.
slaim refuses while it still has cancelled or requeued tasks to kill there
(it does so when it next reaches the machine); for a machine that is gone for
good, the page then offers to force the removal
(`DELETE /api/admin/machines/<name>?force=true`).

Each machine has a **queue**, which the policy agent fills from the global
queue and may take tasks back from. The machine starts the tasks of its queue
in their order as they fit; a task that fits goes before one ahead of it
that does not fit yet. The agent refuses to put there what can never run on
the machine (another OS, architecture or labels than the job asks for, or
more cores, memory or GPUs than the machine has for tasks; free disk changes,
so a task that needs more than is free waits until it is). The queues have
no size limit: the agent gives each machine enough work to last until it runs
again and some to spare, about 30 minutes by default. What is beyond that waits
in the global queue, from where it can still go to any machine. A machine's page shows its queue: its tasks, the cores they
declare, and how long the oldest has waited.

The Machines page shows all machines side by side, each with its cores and
memory over the last six hours: what slaim scheduled there and what the whole
machine measured, other processes included. A machine's page shows the last
day. The head records these every 5 minutes and keeps them for 7 days
(`GET /api/machines/history`).

A machine can have a **note**, in plain language: "Note" in the menu on the
machine's page. Every user sees it there, and the policy agent keeps to it as to
the global note: write there what holds for this machine only, e.g. "someone works
at it during the day, use it only from 8 pm to 8 am". If an admin says such a
thing in a session, the agent may write it into the note itself.
For times at which nobody's tasks may start on a machine the agent takes the
tasks out of its queue, by a wake-up it schedules for that time, and puts
them back later. Tasks that run when such a time begins are not stopped.

**Draining** a machine (on its page) makes it start nothing more from its
queue; what runs there finishes. Its pending tasks stay in the queue until
the agent takes them back to the global queue. A machine that becomes
unreachable keeps its queue too; its running tasks go back to the global
queue for a new attempt, and the agent is told.

A machine gets tasks only while it is `ready`, which takes a successful probe
(the probe also measures its load and free memory). If a task cannot be
started on a machine (for example its disk is full), the machine goes into
the `error` state with the message shown on the website; the head probes it
again every few minutes (Admin > Monitor), and "Probe" on the machine's page does so
at once. A machine that stops answering is `unreachable`; when it answers
again it is probed before it is used.

### 5. Slurm clusters

On a Slurm cluster nobody runs programs on the nodes but through Slurm, and
accounts are personal. slaim uses such a cluster as follows: one **partition**
counts as one machine, and each user's tasks run there under that user's own
account. The tasks' files are in the home of that account, or where the admin says
("Work directory" below). Either must be on storage that the login node and the
compute nodes share. The nodes need no access to the head: slaim talks to the
login node only.

An admin adds a partition on the Machines page ("Partition of a Slurm cluster"):

| Field | Meaning |
| --- | --- |
| Name, labels | As of any machine. |
| Login node, port | Where the head logs in, and how it knows the cluster: partitions at the same address share the users' accounts. |
| Jump host | `[user@]host[:port]` of a machine through which the head gets to the login node; only if it cannot reach that directly. |
| Partition | Its name in Slurm. All of its nodes must have the same architecture: slaim goes by that of one of them. |
| Max cores | A whole number: how many cores slaim may have in Slurm at a time, for all users together, those of tasks that still wait there included. If slaim cannot get into a user's account to cancel their tasks, more can be in use for that time: cancelled tasks do not count, so that nobody else has to wait for that account. The limit is of this machine of slaim's: the same partition can be added again under another name, e.g. with other arguments for `sbatch`, and then each has its own. |
| Max memory | The same for memory; may be left empty. |
| Work directory | Relative to the home of each account, or an absolute path with `{user}` in it, e.g. `/scratch/{user}/slaim`: slaim puts each account's username there, so that nobody has to set anything up. |
| Setup line | A line of shell that makes Slurm's commands available to a shell that does not log in, e.g. `. /etc/profile; module load slurm`. It must end with status 0: if not, slaim does nothing there, as Slurm's commands may be those of another cluster then. |
| Further arguments for `sbatch` | E.g. `--qos=low --nice=100`. They come after slaim's own, so they win over them. If they change what slaim sets itself (time, memory or cores), say so in the machine's note: the policy agent and the website go by the partition's own limits, and by what is booked. `--clusters` must not be among them: slaim looks for its jobs only in the cluster that the login node belongs to or that the setup line chooses, and would take them for lost. |

All users of slaim can read these settings: they must hold no secrets, the setup
line and the arguments for `sbatch` in particular. Max cores and max memory can be
changed at any time, with "Limits" on the partition's page; to change the others,
remove the partition and add it again. Several partitions of a cluster are added
one by one.

**Prefer scratch storage for the work directory** if the cluster has some for jobs.
Homes often have a quota, which many tasks at once may use up, and then they fail.
On the other hand, files on scratch storage may be cleared after some time, and then
slaim can no longer show them. The first directory in the path that has the username
in it must belong to the account, as somebody else could swap the files in theirs. If
there is none, slaim makes it if the account may, but not the ones above it. If
that fails, the Account page says so. If others may write in the directory above it,
that one should have the sticky bit (`chmod +t`), as `/tmp` has. Without it they can
put a directory of their own in the user's place at any time, which slaim cannot
prevent, so they must be people whom the user trusts. A partition that is added
again with another work directory leaves the files of its earlier tasks in the old
one, where slaim does not find them any more.

**Users connect their accounts** on the Account page, once for each cluster:
their username there and, if the cluster needs it, the Slurm account that jobs
are charged to. slaim then shows a public key, which they add to
`~/.ssh/authorized_keys` in that account. The key pair is theirs alone and is
made on the head, where the private half stays; that it opens an account is
the proof that the account is theirs, so no admin has to approve anything. The
page says for each partition whether the account works, or what `ssh` or
`sbatch` said. slaim looks at an account that does not work again every few
minutes, and tells the policy agent when it does. The username is shown to its
user and to admins only.

A user without an account that works on a partition gets no tasks there. If an account
stops working, its user's pending tasks go back to the global queue. While tasks
of a user run on a cluster, the account there can neither be changed nor removed.

The first connection to a login node trusts the host key that it shows, and
later ones only that key. For these logins slaim uses the user's key and
nothing else: neither the head's key nor an agent, and also not the head
account's `~/.ssh/config` nor the extra arguments for `ssh` under Admin > SSH
defaults, which could bring in other keys. Logins that ask for a second factor
each time do not work.

**Through a jump host** the head goes with a login of its own, one for all users.
It logs in there as on any other machine: with its key, its `~/.ssh/config` and
the extra arguments, and as the user of the SSH defaults if none is given. An
admin puts `id_ed25519.pub` from the data directory into that account, which must
be allowed to forward connections. The users' keys are for the login node behind
it, and neither host is offered the key that is for the other. If there is no way
through, the Account page says that the account is not at fault. A jump host that
wants to see each user's own account does not work. All partitions at one address
must be reached in the same way.

**What is different** from other machines:

- A task is handed to Slurm with `sbatch`: one node, its cores rounded up, the
  memory that the policy agent booked, and a time limit.
  The task's page shows that it waits in Slurm, why, and by when Slurm expects to
  start it, and then the node it runs on. Its history keeps how long it waited
  there, and how long that was expected to take; the policy agent is shown the latest
  of these waits on each partition.
- The policy agent may decide the time limit, by how long such tasks took and how
  many ran out of time. The less a task asks for, the sooner Slurm may find a gap for
  it. If the agent does not decide, the limit is three times as long as the task can be
  expected to take (see "How much work a machine has" below), but at least an hour; if
  nothing tells how long it takes, or once an attempt of it has run into its limit, it
  is the partition's longest run time. It is never more than that.
- A task that waits in Slurm can still be taken back: the policy agent is told of
  a job whose tasks have waited there for long (Admin > Monitor), and may put them
  on a machine that starts them sooner. There it starts once slaim has told Slurm to
  drop it, mostly within seconds. If Slurm has not said in the last two minutes or so
  that it still waits, e.g. as the login node does not answer, the task stays: it may
  have started.
- Slurm ends a task that runs into the time limit and, if the cluster enforces
  memory, one that uses more than was booked. It goes back to the global queue
  with that reason in its history; for memory also if its command ended with 0,
  as Slurm may have killed only one of its processes. Slurm forgets a job some
  minutes after its end: if slaim could not ask it in that time, the task has
  succeeded or failed by the exit code that its end left behind, or goes back as
  lost, without the reason, if there is none.
- Load and free memory are not measured, and no memory is kept free. In their
  place slaim asks Slurm how many cores of the partition are free, on nodes that
  take jobs now, if only short ones, and when it would start a new small task
  (`sbatch --test-only`). All other cores count as taken on the website. The
  time is usually too late: Slurm takes others' tasks to run for as long as they
  may. Arguments for `sbatch` that leave out nodes, e.g. `--exclude`, count for
  that time, but not for the free cores.
- The head asks Slurm about once a minute, for each user with tasks there, and
  every few minutes what the partition is like (Admin > Monitor). As it has no
  account of its own there, it believes what any connected account says of the
  partition's nodes and time limit: a user could have theirs say something wrong
  and disturb the scheduling for all, but not get into anybody's account.
- What slaim keeps in an account, the input files and the tasks' directories, is
  closed to the cluster's other users, also where they may enter the home or the
  directory that the work directory is in.
- If the login node cannot be reached, what was handed to Slurm goes on and
  counts as running. It is not run again. The same holds for a task whose
  submission got no answer, until slaim can ask Slurm whether it has it. If the
  cluster is gone for good, cancel its tasks, then remove the partition and
  confirm that slaim gives up on ending them.
- All users of slaim can read ordinary tasks' files through the API, including
  what the task links to. A symbolic link to a directory elsewhere in the
  account opens that directory to them. Jobs with artifact inputs have
  [owner-only file and archive access](#reusable-files-for-task-sources).
- That the compute nodes do not see the work directory shows with the first task,
  and is then said on the Account page. No more of the user's tasks start there
  until they press "Check again", as slaim cannot find out by itself whether it is mended.
- GPUs of a partition are not used.

### 6. Policy agent

The agent is off until an admin gives it a model: Admin > Policy agent >
Models. A model needs a provider and an API key, or a sign-in to ChatGPT (see
below). With "OpenAI-compatible API" it is `gpt-6.2-sol` by default; choose
"Anthropic API" and a model there, or point either of them at a compatible
server with a base URL. "Test connection" makes one small call to the model.

The Policy agent page shows what each run cost, at the prices of the time it
ran. For `gpt-6.2-sol` at OpenAI slaim knows the list prices; for any other model,
and for a server at a base URL, enter them with the model, in US dollars per
million tokens. Without prices no cost is shown. A run on a ChatGPT subscription shows
what the API would have charged: the subscription is not charged for each run.

You can add several models and put them in order. The agent tries them **from
the top down**: when a run fails with one, the next model takes over at once;
if all fail, it starts again at the top after a pause (see "When runs fail"
below). After a success the next run begins at the top.

An API key is write-only: the site shows only its last four characters, and
none of a key shorter than 12 characters. With a change of the provider or
base URL it must be entered again; to remove it, remove the model. It is
stored in the database in plain text, so keep the data directory readable by
the head's account only. slaim does not read `OPENAI_API_KEY` or
`ANTHROPIC_API_KEY` from the environment.

A change of these settings applies from the agent's next run; a run in
progress finishes with the model it started with, also if that is removed
meanwhile. Removing the last model, however, turns the agent
off and stops the run at once: it changes nothing any more, and what it was
given waits until the agent is on again.

**A ChatGPT subscription instead of a key.** With the provider "ChatGPT
subscription" the runs are paid from the subscription of the person who signs in. They
then share its limits with that person's own use of ChatGPT and Codex, and
OpenAI's terms do not allow making an account available to others: this suits a
slaim that one person uses. For a team, use an API key. To sign in is to add it,
and to remove it is to sign out:

1. Press "Add model", choose "ChatGPT subscription" and press "Continue with
   ChatGPT". ChatGPT opens in a new tab; allow slaim there to use your plan.
2. The browser then goes to an address that begins with `http://127.0.0.1:18455/`,
   and shows that it cannot load it. That is expected: OpenAI sends the answer
   only to the computer the browser runs on, and slaim is on another one. Copy
   the whole address, paste it on the Admin page and press "Finish signing in".
   There are 15 minutes for that. The subscription is then at the end of the
   list.

Each subscription has a sign-in of its own: to add another one, do the same
again with another ChatGPT account. Each has its own limit, and when one is
reached the next model in the list takes over. An account that you add twice does
not give you more: both share one limit, unless they are in different ChatGPT
workspaces.

Removing a subscription signs out of its account and of no other: slaim ends the
session at OpenAI and deletes the tokens, and a run that was using it uses no
more answers. (Models from an earlier version may share an account, which is
signed out with the last of them.) slaim remembers the account without a session,
and offers it when you add a subscription again.

A model on a subscription has no key and no base URL: its tokens go to OpenAI
only. The database holds, in plain text like a key, the access token (valid
for an hour, renewed in time), the refresh token, the account's email and its
IDs, for each account; the API returns none of the tokens. OpenAI ends a session that was not
used for 30 days, or when you disconnect slaim in ChatGPT's settings: the
page and the failed runs then ask to sign in again. Who signed in or out is in
the audit log.

When the limit of a subscription is reached, or the one set for slaim at
<https://chatgpt.com/settings/usage>, slaim leaves it alone for 30 minutes. It
does the same when OpenAI says that this account's subscription may not be used
by slaim, or that it does not support what slaim asks for, such as the model;
the Admin page and the runs say which it was. Meanwhile the agent passes it over
and works with its other models; if it has none, the runs fail and are tried
again later. A successful "Test connection" or a new sign-in ends the pause.

**Every task waits for the agent**: it starts only after the agent has put it
in a machine's queue, however long that takes. Every submission thus costs a
run of the model, or a share of one, as a run is given all that came since the
last (at most 100 events; if more wait, the next run follows at once). When a
run starts depends on what happened:

| | What happened | The next run starts |
| --- | --- | --- |
| At once | A new job, the start of a held one, a new session, a message, the end of a session, a global note or a machine's note changed by an admin, a wake-up | at once, or right after the present run |
| Soon | A machine's queue ran empty while tasks wait in the global queue; a machine's status or limits changed; tasks were lost, or came back to their queue instead of starting; a job waited long in machines' queues; tasks were added to an open job while the queue of a machine is empty | one minute after the last run began, at the earliest |
| Routine | Tasks ended; tasks were added to an open job | 10 minutes after the last run began, at the earliest ("Minutes between routine runs" on Admin > Policy agent) |

After a longer quiet time every one of them starts a run at once. A longer
interval costs fewer runs; the agent then gives the machines more work at a
time (three times the interval), which it can no longer place as freely.
Events about tasks of the same job on the same machine add up
while they wait for a run.

**How much work a machine has** the agent judges by how long the tasks take:
by what the submission says (`estimateMinutes`, of a task or as the job's
default), else by the last run of the same command with the same environment,
else by the median of the same program's last 20 runs, of any job; only runs
that succeeded count. slaim adds up the tasks that run on the machine and those in its
queue, by their share of its cores, memory or GPUs, and shows the agent the
minutes, and how many tasks nothing is known of. These are rough figures: no task
is stopped or held back for taking longer, but on a Slurm cluster, where they
tell how much time slaim asks for if the agent does not decide it (section 5).

**How much memory a task gets** the agent decides too, when it puts the task in
a machine's queue: above or below what the task declares, by what similar tasks
were seen to use. The dispatcher goes by that booking, and by the free memory it
measures.

The agent's tools: put tasks of a job in a machine's queue (a count, in
submission order, optionally a range of indices, with the memory to book for
each and, on a Slurm cluster, the time to ask for), take them back, move a job's
tasks to the front or the back of a queue, query the state, a job, a machine or a
session, write notes and messages, schedule wake-ups (once, or every day or some
weekdays at a time of day), and cancel a job. It never writes SQL; the tools are
fast also on a job of 100,000 tasks, and every change is logged with its reason.
Each entry of a put in a queue is its own transaction, with its own outcome; a take back or a move is one
transaction. Free disk is checked when a task is about to start, not when it is
put in a queue. It cancels a job only if a session of the job's owner, a
message, the global note or the job's own intent calls for it, which it names.
slaim checks that this exists, that a session is the job owner's own and still
counts, that a message was written in a session of the owner's, and that in the
job's session and in the one it names, no question of the agent's waits for a
reply and there is no message that the run was not given, e.g. as it came while
the agent was thinking: a later run is given it and decides. Unless the global
note is the ground, the run must also have been shown all that was said in the
job's session and in the one it names, as a later message may have changed it.
Whether the text calls for cancelling is the model's judgment. Its decisions and
their reasons are on the job's page.

The agent does not review what a job runs: whoever may log in can run any
program on the workers, under the service account. Add only users you trust.

Everything that people and the agent say to each other is said in a
**session**. Every job has one, opened by its intent; besides, a user (or the
user's agent, or an admin) can start one for anything else: "Start session" on
the Policy agent page, or `POST /api/sessions`. A session's first message is
what it was started with. After that its user, admins and the agent can write,
on the job's or the session's page or over the API, also from the user's own
agent. A message wakes the policy agent. The agent answers a session that was
started on its own: done, declined or lasting. A message to one that is done or
declined opens it again; a lasting one stays in force while the agent looks at
it again. A job's session gets no answer and goes on while the job is
unfinished. The agent may ask something back: the session
is then marked as waiting for a reply, its user finds it at the top of the
Policy agent page. Until the reply the agent writes nothing more there, does
not answer the session, and cancels nothing because of it. The
run that asked may still do what can be undone, e.g. put tasks in a queue; the
reply wakes another run. slaim sends no e-mail: one has to look, or have one's agent wait for
messages (`GET /api/messages`). After 20 messages sent with personal API
tokens since the last one from a login session, i.e. on the website, a
session takes no more from such tokens until someone writes there on the
website; the agent's messages neither count nor reset it. That keeps two agents
from talking for ever; it does not prove that a human wrote.

A session can stay in force ("lasting"): the agent then sees it in every run
until it ends, at a given time or because its user or an admin withdraws it
on the Policy agent page. The agent itself ends it only for the global note, or for a
later session of the same user or a message in one of that user's sessions.
slaim checks these as for cancelling, also the session's own messages (but the
global note need not wait for a reply), and that the agent did not already have the
message when it answered the session.

The admins' word about the whole cluster is the **global note**, one free
text: Admin > Policy agent. Every user sees it on the Policy agent page, and
every run of the agent is given it. Editing it on the website keeps the draft
if someone else changed the note meanwhile. Over the API, `PUT /api/admin/note`
and a machine's `PUT /api/admin/machines/<name>/note` take the note they
replace as `expected` (`""` for none), refuse a request without it (400) and
answer 409 if the note is no longer that one, so nothing is overwritten
blindly. The agent, too, replaces only a note as this run was shown it. If an admin says such a thing in
a session, the agent may write it into the global note itself. What concerns
one machine belongs in that machine's note instead.

For rules that depend on the time, the agent
schedules its own wake-ups, once or repeating; they are listed there too. It
takes times as meant in the time zone of the head's process, unless the text
says otherwise; set `TZ` for the service if that is not the team's. A
repeating wake-up keeps to the local time across changes of daylight saving
time: a time that the clocks skip fires when they jump, one that occurs twice
fires once. After the head was down it fires once, not once per missed time.

Times are not exact. When a wake-up is due, tasks already in a machine's
queue may still start there until the agent has answered, which takes longer
while its provider fails. Such tasks then run to their end.

**While the agent is off the global queue does not move**: new tasks stay in
it, and sessions get no answer. There is no fallback. Machines go on starting
what is already in their queues. When the agent is turned
on, it is told about the jobs that came meanwhile. While the agent is on but
its attempts fail, placing tasks may be late, and machines go on starting
what is in their queues; what an attempt put in or took out of the queues
holds at once, also if the attempt failed afterwards.

What wakes the agent waits in the database until a run that was given it
succeeds, also across a restart of the head, after which a run starts at once.
A run has no time limit.

**When runs fail.** A run that fails is tried again at once with the next
model of the list. Once all models have failed, the agent starts again at the
top: after 10 s, then after 1 min, then every 10 min, for ever. A model on the
ChatGPT subscription is passed over while that cannot be used, unless there is
no other. A change of the settings ends a pause at once. An attempt is told what
failed ones before it had already changed, at most the 200 latest changes. A
run that uses up its steps, or whose answer is cut off, counts as failed too.
While attempts fail, the Policy agent page says so, since when and why.

New tasks may wait in the global queue as long as attempts fail. If the same error comes back for ever
because of a text, e.g. one the providers refuse, take that text out of the
way: withdraw the session, change the global note or the machine's note, or cancel
the job; for a message, withdraw its session or cancel its job. Where that is no
longer possible, as the job is finished or the session answered, the text is
left out after one failed attempt. The next attempt goes without it; the text of a withdrawn session is given to one more
if the agent has something to undo for it. A copy that the agent made, e.g. in
a wake-up's note or the reason of a change, can outlive its source. Turning the
agent off is then the way out, as it is if its model is gone for good.

Every attempt is on record: the events, the exact instructions and prompt,
each step with its tool calls and their results, the model's reasoning if
the provider returns it, token use (of the input, how much came from the
provider's cache) and its cost, the changes, and the summary or the
error. The definitions of the tools the model was offered are not in it. All
users can read the record on the Policy agent page. A job's page links to
the runs that were woken by an event about the job or changed something
about it; a run that only looked at the job is not among them. Everyone can
thus read the global note and the list of users, which the prompt
contains. A run blanks out the API keys of all models and the ChatGPT tokens, those
configured when it started and those configured at the moment something is
recorded or sent to the model, in its prompt and record and in the notes and
messages that the agent writes; what is already recorded or already in the
conversation stays as it is. Nothing else is blanked: what people write (an
intent, a message, the global note, a machine's note) is stored as they wrote
it and shown so on the website and over the API, and the audit log keeps an
admin's edits of the notes as written. Any
other secret that somebody writes into free text (an intent, a message, a note, a
command) can be read in the record by every user. The record is kept for
good: expect up to some 300 kB per run for 200 machines and 200 unfinished
jobs, and more if the agent asks for the state several times.

## Configuration

Only what the head must know before it can start is in a file. Everything
else is set by admins on the website, kept in the database and applied
without a restart.

### config.json

    slaim [data-directory]      # default: the current directory

The head reads `config.json` from its data directory. Every key is optional.
See [config.example.json](config.example.json).

| Key | Default | Meaning |
| --- | --- | --- |
| `listen.host`, `listen.port` | `127.0.0.1`, `8420` | Where the HTTP server binds. |
| `publicUrl` | `http://127.0.0.1:8420` | URL at which users and workers reach the head. Given to tasks as `SLAIM_URL`. |
| `auth.admins` | `[]` | GitHub usernames made admins at every start. |
| `auth.devMode` | `false` | Log in as any known user without GitHub; task sources may be in the head's own network. Development only. |

Keys of earlier versions (`dataDir`, `retentionDays`, `auth.githubClientId`,
`ssh`, `monitor`, `agent`) are refused at start-up with a message that says
what became of them.

The data directory holds:

| Path | What |
| --- | --- |
| `config.json` | The file above. |
| `slaim.db` | The SQLite database: jobs, machines, users, settings. |
| `id_ed25519`, `id_ed25519.pub` | The head's SSH key pair. |
| `user_keys/<user>/` | The SSH key pair of a user who has connected an account on a Slurm cluster. |
| `host_keys/` | The SSH host keys of machines that joined with the join command, one file per address. |
| `users/<user>/jobs/<job>/inputs/` | The input files uploaded for a job. `<user>` is the GitHub login in lower case. |
| `artifacts/` | Reusable [task source inputs](docs/task-sources.md), stored once per SHA-256 on the head. |
| `staging/` | Uploads in progress, and files being fetched for task sources. |

This version of slaim keeps its database in schema version 15. It converts a
`slaim.db` of version 14, the one before, when it starts: in place, all of it or
nothing. Version 15 also keeps for each task how long Slurm is asked to let it run,
if the policy agent decided that; it has for none of the tasks that are there.
Everything else stays as it was. The slaim that wrote it cannot open
the file any more after that, so copy the data directory first, with the head
stopped, if you may want to go back. A database of any other version is refused
and left as it is: start with a new data directory.

### Admin console

The Admin page, for admins only:

| Tab | Settings |
| --- | --- |
| Users | Who may log in, who is an admin, and artifact usage and quotas. Nobody can remove or demote themselves; another admin can. |
| Scheduler | The dispatcher's hardware safety: the share of each machine's memory that is kept free (0.1), load factor and tolerance. Admins only. |
| Policy agent | The global note in plain language; the agent's models in the order it tries them, each with its provider, model, base URL, prices and API key or ChatGPT sign-in; maximum steps per run (20) and minutes between routine runs (10). |
| Monitor | Poll interval (default 10 s) and the one for Slurm clusters (60 s), failed polls before a worker is unreachable and its tasks are requeued (3), minutes between probes of a machine in the `error` state, of partitions and of accounts that do not work (5), minutes a job waits before the agent is told (60). |
| SSH defaults | SSH user (`slaim`) and work directory (`slaim`, relative to that user's home) of newly added machines, and extra arguments for every `ssh` login but those to users' own accounts. |
| Audit log | Who changed what when, from what to what, for: scheduler parameters, the policy agent's models, its other settings and the ChatGPT sign-ins, monitor settings, SSH defaults, the global note, and a machine's SSH settings and note; and which machines were let join. Changes of users are not recorded, nor the agent's: its changes of notes are in its runs. |

The policy agent cannot change these settings, apart from the global note on
an admin's word.

## How tasks run

All that slaim keeps on a machine is in its work directory. That is `slaim` by
default, in the home of the account that the tasks run under; a partition of a Slurm
cluster may have it outside of the homes.
Each task runs as `sh` in its own directory on a worker,
`<work directory>/users/<user>/jobs/<job>/<task>-<attempt>/`, with `stdout` and
`stderr` captured there.
The input files that a task names (`inputs`) are put there first. The head sends
them over SSH to the machine's cache, `<work directory>/cache/`, where they are kept
by their content, so that each goes to a machine once; every task gets a copy.
When a new file comes, those that no task has used for 14 days are deleted.
A cancelled task gets SIGTERM with the next poll of its machine, which takes
new tasks only after that. A process that ignores it is killed 5 s later, and
may overlap with its replacement until then.
On a Slurm cluster a task runs under the account of its owner, its job in Slurm is
named after its directory, and `scancel` ends it.
A small wrapper records the exit code and samples the memory of the task's
process group (VmHWM from `/proc` on Linux, RSS from `ps` on macOS). Memory
limits are not enforced, except by Slurm on clusters set up for it; the measured
peaks tell the policy agent what to book for similar tasks. A tenth of each
machine's memory is kept free: if a poll finds less, slaim stops one task there,
the one started last that uses enough, and puts it back in the global queue,
where the agent places it anew
(see [Memory](docs/requirements.md#memory)). A task's page on the website shows its
history: when it was put in which queue, started, stopped or lost, and why.
Outputs stay on the worker until someone asks for them through the API; the
head keeps only a text preview of the end of an exited task's `stderr`, to group
failures by their last line: up to the last 500 bytes, decoded as UTF-8, or
nothing if `stderr` was empty or could not be read.

## Development

    npm run typecheck
    npm test                  # unit tests: fake executor, mock model, scripts on local sh
    npm run test:integration  # Docker containers with sshd as workers, and one with Slurm; skipped without Docker

Source layout:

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
| `src/config.ts`, `src/settings.ts` | The start-up config file; the settings admins edit on the website. |
| `src/db.ts` | SQLite schema and data access. |
| `examples/task-source.ts` | A task source to copy; the tests use it. |
| `web/` | The website (Vite + React, Mantine, TanStack Query). |

## License

MIT
