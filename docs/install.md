# Install Slaim

Slaim has one **head**, a Node.js process that serves the website and the API and holds
the database, and any number of **machines** that run the tasks. To install it you need:

- a Linux or macOS machine for the head, which can reach the others over SSH. It can be a
  small one: the tasks do not run there;
- at least one Linux or macOS machine for the tasks, with an SSH server;
- a private network, e.g. a [Tailscale](https://tailscale.com) tailnet, through which
  your team reaches the head. Slaim does not belong on the open internet;
- a GitHub account for each member of the team, to log in with;
- a model for the [policy agent](policy-agent.md#give-the-agent-a-model), usually by an API
  key of a provider. Without one new tasks stay in the global queue. Its use can cost money.

If you only want to look at Slaim first, run [the demo](development.md#the-demo) on your
own computer: it needs only Node.js, git and an SSH client.

## Node.js 24, git and SSH

The head needs Node.js 24.10 or newer. Look at what there is with `node --version`: the
packages of many Linux distributions are older. On Debian and Ubuntu, this installs git,
an SSH client, and Node.js 24 from [NodeSource](https://github.com/nodesource/distributions):

```sh
sudo apt-get update && sudo apt-get install -y curl git openssh-client
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
```

On Fedora, RHEL and its relatives:

```sh
curl -fsSL https://rpm.nodesource.com/setup_24.x | sudo -E bash -
sudo dnf install -y nodejs git openssh-clients
```

Both put Node.js at `/usr/bin/node`, where the systemd service below expects it. For macOS
and other ways see <https://nodejs.org/en/download>.

## The head

Pick any machine that can SSH to the others. Get the release and build it:

```sh
sudo install -d -o "$(id -un)" /opt/slaim
git clone --branch v0.1.4 https://github.com/sarchlab/slaim /opt/slaim
cd /opt/slaim
npm ci && npm run build
```

The head keeps everything in its data directory. The account that it runs as must own that,
and nobody else should be able to read it: it will hold the head's SSH key and the policy
agent's API keys or ChatGPT sign-in. In the config file there, put your GitHub username
under `admins`. `publicUrl` is the address that [HTTPS](#https) gives the head.
[Configuration](configuration.md) has all keys; everything else is set on the website later.

### On Linux, with systemd

Create an account for the head, its data directory, which is also the account's home, where
`ssh` keeps its `known_hosts`, and the config file:

```sh
sudo useradd --system --home-dir /var/lib/slaim --shell /usr/sbin/nologin slaim-head
sudo install -d -o slaim-head -g slaim-head -m 0700 /var/lib/slaim
sudo install -o slaim-head -g slaim-head -m 0600 config.example.json /var/lib/slaim/config.json
sudo -u slaim-head "${EDITOR:-vi}" /var/lib/slaim/config.json
```

Then run the head as a service, so that it restarts by itself.
[deploy/slaim.service](https://github.com/sarchlab/slaim/blob/main/deploy/slaim.service)
has the account and directories above:

```sh
sudo cp deploy/slaim.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now slaim
```

`systemctl status slaim` tells whether it runs, and `sudo journalctl -u slaim` what it says.

### On macOS, with launchd

Here the head runs as your own account, and its data directory is `/opt/slaim/data`:

```sh
sudo install -d -o "$(id -un)" -m 0700 /opt/slaim/data
sudo install -o "$(id -un)" -m 0600 config.example.json /opt/slaim/data/config.json
"${EDITOR:-vi}" /opt/slaim/data/config.json
```

Copy the service's file,
[deploy/com.slaim.head.plist](https://github.com/sarchlab/slaim/blob/main/deploy/com.slaim.head.plist),
and put your account there as `UserName`, and the path that `command -v node` prints if
that is not `/usr/local/bin/node`. Then start it:

```sh
sudo cp deploy/com.slaim.head.plist /Library/LaunchDaemons/
sudo "${EDITOR:-vi}" /Library/LaunchDaemons/com.slaim.head.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/com.slaim.head.plist
```

What the head says is in `/var/log/slaim.log`.

### Start and stop

On its first start the head creates its database and its SSH key pair in the data directory.
Stopping or restarting the head does not stop running tasks: they run
detached on the workers, and the head reconciles its database with them when
it starts.

## HTTPS

Slaim serves plain HTTP and should listen on 127.0.0.1. Put it on your
tailnet with HTTPS using [Tailscale Serve](https://tailscale.com/kb/1312/serve), on Linux
with `sudo`:

```sh
tailscale serve --bg 8420
```

This makes it reachable at `https://<head>.<tailnet>.ts.net` for devices on
the tailnet only. Set `publicUrl` in `config.json` to that URL: it appears in
the instructions and the join command, and tasks that fetch inputs themselves
use it. A reverse proxy works as well. Do not expose Slaim to the internet.

Restart the head after a change of the file: `sudo systemctl restart slaim`, or on macOS
`sudo launchctl kill SIGTERM system/com.slaim.head`, after which launchd starts it again.

## Log in

Open that URL. Users log in with GitHub through the OAuth Device Flow: the site shows a
code and the user enters it at github.com/login/device. Slaim ships with the
client ID of its own OAuth App, so there is nothing to set up. Only GitHub
users that an admin has added (Admin > Users) can log in; the first admins are named in
`config.json`.

Add only people you trust: whoever may log in can run any program on the machines, and
can read everybody's jobs and files.

## The first machine

Run the join command, which Admin > Machines shows too, on the machine that is to run
tasks. Its SSH server must be on.

```sh
curl -fsSL https://<head>/join.sh | sudo sh
```

It creates an account named `slaim`, lets the head log in there, and shows a link. Open
the link on any device, log in as an admin, compare the SSH host key with the one in the
terminal, and approve. [Machines](machines.md) tells more: names and addresses, labels,
limits, notes. For a cluster that Slurm runs, see [Slurm clusters](slurm.md).

## A model for the policy agent

Nothing starts before the [policy agent](policy-agent.md) has put it in a machine's
queue, so give the agent a model: Admin > Policy agent > Models, "Add model". Choose the
provider, enter the API key, and press "Test connection". For a Slaim that one person uses, a
[ChatGPT subscription](policy-agent.md#a-chatgpt-subscription-instead-of-a-key) will do too.
Every submission costs a run of that model, or a share of one; the Policy agent page shows
[what a run cost](policy-agent.md#what-it-costs) if Slaim knows the model's prices.

## The first job

Create an API token on the Account page and give it to your agent in the environment
variable `SLAIM_TOKEN`. The token has all your rights: keep it out of chats and repositories,
and revoke it on the Account page when it is no longer needed. Then give your agent the address
of the instructions that the head serves for agents, and say what you want to run:

> Read `https://<head>/llms.txt`. My Slaim token is in `SLAIM_TOKEN`. Submit a job of
> three tasks that each run `uname -a`, and show me what they print.

The job is on the Jobs page at once. Its tasks start once the policy agent has put them in
the machines' queues, and there is room.

## Upgrade

What is new in a release is on the
[releases page](https://github.com/sarchlab/slaim/releases). To upgrade, stop the head, copy
its data directory, build the new release, here `v0.2.0` as an example, and start the head.
If you may want to [go back](#go-back), it is best to drain every machine first. On Linux:

```sh
sudo systemctl stop slaim &&
sudo mkdir -m 0700 /var/lib/slaim-before-v0.2.0 &&
sudo cp -a /var/lib/slaim/. /var/lib/slaim-before-v0.2.0/ &&
cd /opt/slaim && git fetch --tags && git checkout v0.2.0 &&
npm ci && npm run build &&
sudo systemctl start slaim
```

On macOS, stop the head first:

```sh
sudo launchctl bootout system/com.slaim.head
pgrep -f /opt/slaim/dist/main.js
```

Once `pgrep` prints nothing, the head has ended. Then:

```sh
sudo mkdir -m 0700 /opt/slaim-before-v0.2.0 &&
sudo cp -a /opt/slaim/data/. /opt/slaim-before-v0.2.0/ &&
cd /opt/slaim && git fetch --tags && git checkout v0.2.0 &&
npm ci && npm run build &&
sudo launchctl bootstrap system /Library/LaunchDaemons/com.slaim.head.plist
```

If a step between the stop and the start fails, the rest is not run: the head stays stopped,
and its data directory is as it was. Try again with another name for the copy, or check out
and build the release that you had, and start the head. Running tasks go on meanwhile.

After the start, look in the log for `Slaim listens on`. A new head that does not get that
far may all the same have converted the database, and even have started tasks: see
[Go back](#go-back) before you use the copy.

A newer Slaim converts the database of any earlier release, back to v0.1.0, when it starts:
in place, all of it or nothing. So you can skip releases. An older Slaim cannot open the
converted database, which is what the copy is for. A database that Slaim cannot convert is
refused and left as it is.

### Go back

Stop the head, move the data directory aside, put the copy in its place, check out and build
the earlier release, and start the head. What was submitted since the copy was made is lost.

The head of the copy does not know the tasks that Slaim has sent to a machine or to Slurm
since the copy was made. They run on, but nothing watches them any more, and the head may run
the same tasks again. Their files and exit codes are not mixed up, as each run has a directory
of its own, and in Slurm a job of its own. (That is not so if v0.1.1 or an earlier release has
started them: see [Back up](#back-up).) But the head books nothing for tasks that it does not
know, so on a machine others may use the same cores, memory and GPUs at the same time. And a
command that writes somewhere else writes there twice.

To avoid this, [drain](machines.md#drain-a-machine) every machine, Slurm partitions too,
before you stop the head for an upgrade, and undrain them when you are content with the new
release.

## Back up

Everything that the head knows is in its data directory. Copy all of it, with the head
stopped, as the database has some of its data in a second file while it is open. The
copy holds the head's SSH key and the API keys in plain text: keep it as private as the
directory itself. What the tasks wrote is not in it, as that stays on the machines.

When you put a backup back, the same holds for what was submitted and started since as when
you [go back](#go-back). You can also begin again with an empty data directory and add
machines that an earlier head used. The files of its tasks stay there as they are. Tasks of it
that still run go on, and the new head books nothing for them either.

In v0.1.1 and earlier, numbers alone name a task's directory, and they come again: a new task
can take the files and exit code of an old one for its own. Put a copy back into such a release
only if no such release has started a task since. When you begin again with one, set another
work directory (Admin > SSH defaults) before you add the machines, and enter no old one by hand.
