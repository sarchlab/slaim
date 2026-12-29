# Install slaim

slaim has one **head**, a Node.js process that serves the website and the API and holds
the database, and any number of **machines** that run the tasks. To install it you need:

- a Linux or macOS machine for the head, which can reach the others over SSH. It can be a
  small one: the tasks do not run there;
- at least one Linux or macOS machine for the tasks, with an SSH server;
- a private network, e.g. a [Tailscale](https://tailscale.com) tailnet, through which
  your team reaches the head. slaim does not belong on the open internet;
- a GitHub account for each member of the team, to log in with;
- an API key of a model provider for the [policy agent](policy-agent.md). Without a model
  no new task starts, and each of its runs costs money.

If you only want to look at slaim first, run
[the demo](development.md#the-demo) on your own computer: it needs none of these.

## Node.js 24

The head needs Node.js 24 or newer. Look at what there is with `node --version`: the
packages of many Linux distributions are older. On Debian and Ubuntu, this installs
Node.js 24 from [NodeSource](https://github.com/nodesource/distributions):

```sh
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
```

On Fedora, RHEL and its relatives:

```sh
curl -fsSL https://rpm.nodesource.com/setup_24.x | sudo -E bash -
sudo dnf install -y nodejs
```

Both put it at `/usr/bin/node`, where the service below expects it. For macOS and other
ways see <https://nodejs.org/en/download>.

## The head

Pick any machine that can SSH to the others. Get the release and build it:

```sh
sudo install -d -o "$(id -un)" /opt/slaim
git clone --branch v0.1.0 https://github.com/sarchlab/slaim /opt/slaim
cd /opt/slaim
npm ci && npm run build
```

Create the account the head runs as, then its data directory, which that
account must own and only it should be able to read (it will hold the head's
SSH key and the policy agent's API keys or ChatGPT sign-in), then the config
file. The directory is also the account's home, where `ssh` keeps its `known_hosts`:

```sh
sudo useradd --system --home-dir /var/lib/slaim --shell /usr/sbin/nologin slaim-head
sudo install -d -o slaim-head -g slaim-head -m 0700 /var/lib/slaim
sudo install -o slaim-head -g slaim-head -m 0600 config.example.json /var/lib/slaim/config.json
sudo -u slaim-head "${EDITOR:-vi}" /var/lib/slaim/config.json
```

In the config file, put your GitHub username under `admins`. `publicUrl` is the address
that the [next section](#https) gives the head. [Configuration](configuration.md) has all
keys; everything else is set on the website later.

Run it as a service, so that it restarts automatically. With systemd, use
[deploy/slaim.service](https://github.com/sarchlab/slaim/blob/main/deploy/slaim.service),
which has the account and directories above:

```sh
sudo cp deploy/slaim.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now slaim
```

`systemctl status slaim` tells whether it runs, and `sudo journalctl -u slaim` what it says.

On macOS, use
[deploy/com.slaim.head.plist](https://github.com/sarchlab/slaim/blob/main/deploy/com.slaim.head.plist)
(launchd), which has the commands for it. The account named as `UserName` there must own
the data directory in the same way (`chown`, mode 0700).

The service starts slaim in its data directory. On first start the head
creates its database and its SSH key pair there.
Stopping or restarting the head does not affect running tasks: they run
detached on the workers, and the head reconciles its database with them when
it starts.

## HTTPS

slaim serves plain HTTP and should listen on 127.0.0.1. Put it on your
tailnet with HTTPS using [Tailscale Serve](https://tailscale.com/kb/1312/serve):

```sh
tailscale serve --bg 8420
```

This makes it reachable at `https://<head>.<tailnet>.ts.net` for devices on
the tailnet only. Set `publicUrl` in `config.json` to that URL: it appears in
the instructions and the join command, and tasks that fetch inputs themselves
use it. Restart the head after a change of the file. A reverse proxy works as well. Do
not expose slaim to the internet.

## Log in

Open that URL. Users log in with GitHub through the OAuth Device Flow: the site shows a
code and the user enters it at github.com/login/device. slaim ships with the
client ID of its own OAuth App, so there is nothing to set up. Only GitHub
users that an admin has added (Admin > Users) can log in; the first admins are named in
`config.json`.

Add only people you trust: whoever may log in can run any program on the machines, and
can read everybody's jobs and files.

## The first machine

Run the join command, which the Machines page shows too, on the machine that is to run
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
provider, enter the API key, and press "Test connection". Every submission costs a run of
that model, or a share of one; the Policy agent page shows what each run cost.

## The first job

Create an API token on the Account page and give it to your agent, with the address of the
instructions that the head serves for agents, and say what you want to run:

> Read `https://<head>/llms.txt`. My slaim token is in `SLAIM_TOKEN`. Submit a job that
> runs `uname -a` on three machines, and show me the results.

The job is on the Jobs page at once, and its tasks start once the policy agent has put them
in a machine's queue.

## Upgrade

What is new in a release is on the
[releases page](https://github.com/sarchlab/slaim/releases). To upgrade, stop the head, copy
its data directory, and build the new release, here `v0.2.0` as an example:

```sh
sudo systemctl stop slaim
sudo cp -a /var/lib/slaim /var/lib/slaim-before-v0.2.0
cd /opt/slaim
git fetch --tags && git checkout v0.2.0
npm ci && npm run build
sudo systemctl start slaim
```

Running tasks go on meanwhile.

A newer slaim converts the database of any earlier release, back to v0.1.0, when it starts:
in place, all of it or nothing. So you can skip releases. An older slaim cannot open the
database any more after that, which is what the copy is for. A database that slaim cannot
convert is refused and left as it is.

To go back, stop the head, put the copy in the place of the data directory, check out and
build the earlier release, and start the head; see also what holds for
[any copy](#back-up).

## Back up

Everything that the head knows is in its data directory. Copy all of it, with the head
stopped, as the database has some of its data in a second file while it is open. The
copy holds the head's SSH key and the API keys in plain text: keep it as private as the
directory itself. What the tasks wrote is not in it, as that stays on the machines.

After tasks have run since a copy was made, it is not enough to put it back. slaim numbers
jobs and tasks in turn, so new tasks would get the numbers of those that came after the
copy, whose directories are still on the machines, and could be taken for them. Before you
start a head with such a copy, or with a new data directory but the machines of an old
one, rename the directory `users` in the
[work directory](how-tasks-run.md#the-tasks-directory) of every machine. Tasks that run
according to the copy are then started again.
