# Slurm clusters

On a Slurm cluster nobody runs programs on the nodes but through Slurm, and
accounts are personal. Slaim uses such a cluster as follows: one **partition**
counts as one machine, and each user's tasks run there under that user's own
account. The tasks' files are in the home of that account, or
[where the admin says](#the-work-directory). Either must be on storage that the login
node and the compute nodes share. The nodes need no access to the head: Slaim talks to
the login node only.

Slaim's support for Slurm is new, and [some things](#what-is-not-supported) are not
supported yet.

## Add a partition

An admin adds a partition in Admin > Machines ("Partition of a Slurm cluster"):

| Field | Meaning |
| --- | --- |
| Name, labels | As of any machine. |
| Login node, port | Where the head logs in, and how it knows the cluster: partitions at the same address share the users' accounts. |
| Jump host | `[user@]host[:port]` of a machine through which the head gets to the login node; only if it cannot reach that directly. See [Through a jump host](#through-a-jump-host). |
| Partition | Its name in Slurm. All of its nodes must have the same architecture: Slaim goes by that of one of them. |
| Max cores | A whole number: how many cores Slaim may have in Slurm at a time, for all users together, those of tasks that still wait there included. If Slaim cannot get into a user's account to cancel their tasks, more can be in use for that time: cancelled tasks do not count, so that nobody else has to wait for that account. The limit is of this machine of Slaim's: the same partition can be added again under another name, e.g. with other arguments for `sbatch`, and then each has its own. |
| Max memory | The same for memory; may be left empty. |
| Work directory | Relative to the home of each account, or an absolute path with `{user}` in it, e.g. `/scratch/{user}/slaim`: Slaim puts each account's username there, so that nobody has to set anything up. |
| Setup line | A line of shell that makes Slurm's commands available to a shell that does not log in, e.g. `. /etc/profile; module load slurm`. It must end with status 0: if not, Slaim does nothing there, as Slurm's commands may be those of another cluster then. |
| Further arguments for `sbatch` | E.g. `--qos=low --nice=100`. They come after Slaim's own, so they win over them. If they change what Slaim sets itself (time, memory or cores), say so in the machine's note: the policy agent and the website go by the partition's own limits, and by what is booked. `--clusters` must not be among them: Slaim looks for its jobs only in the cluster that the login node belongs to or that the setup line chooses, and would take them for lost. |

All users of Slaim can read these settings: they must hold no secrets, the setup
line and the arguments for `sbatch` in particular. Max cores and max memory can be
changed at any time, on the partition's page or in Admin > Machines; to change the
others, remove the partition and add it again. Several partitions of a cluster are added
one by one.

## The work directory

Prefer scratch storage for the work directory if the cluster has some for jobs.
Homes often have a quota, which many tasks at once may use up, and then they fail.
On the other hand, files on scratch storage may be cleared after some time, and then
Slaim can no longer show them.

The first directory in the path that has the username
in it must belong to the account, as somebody else could swap the files in theirs. If
there is none, Slaim makes it if the account may, but not the ones above it. If
that fails, the Account page says so. If others may write in the directory above it,
that one should have the sticky bit (`chmod +t`), as `/tmp` has. Without it they can
put a directory of their own in the user's place at any time, which Slaim cannot
prevent, so they must be people whom the user trusts.

A partition that is added again with another work directory leaves the files of its
earlier tasks in the old one, where Slaim does not find them any more.

## Users connect their accounts

Users connect their accounts on the page of a partition, or on the Account page for
all clusters. It is one account for each cluster, which holds for all of its
partitions: their username there and, if the cluster needs it, the Slurm account that
jobs are charged to. Slaim then shows a public key, which they add to
`~/.ssh/authorized_keys` in that account. The key pair is theirs alone and is
made on the head, where the private half stays; that it opens an account is
the proof that the account is theirs, so no admin has to approve anything. The
pages say for each partition whether the account works, or what `ssh` or
`sbatch` said. Slaim looks at an account that does not work again every few
minutes, and tells the policy agent when it does. The username is shown to its
user and to admins only.

A user without an account that works on a partition gets no tasks there. If an account
stops working, its user's pending tasks go back to the global queue. While tasks
of a user run on a cluster, the account there can neither be changed nor removed.

The first connection to a login node trusts the host key that it shows, and
later ones only that key. For these logins Slaim uses the user's key and
nothing else: neither the head's key nor an agent, and also not the head
account's `~/.ssh/config` nor the extra arguments for `ssh` under Admin > SSH
defaults, which could bring in other keys. Logins that ask for a second factor
each time do not work.

## Through a jump host

The head goes through a jump host with a login of its own, one for all users.
It logs in there as on any other machine: with its key, its `~/.ssh/config` and
the extra arguments, and as the user of the SSH defaults if none is given. An
admin puts `id_ed25519.pub` from the data directory into that account, which must
be allowed to forward connections. The users' keys are for the login node behind
it, and neither host is offered the key that is for the other. If there is no way
through, the Account page says that the account is not at fault. A jump host that
wants to see each user's own account does not work. All partitions at one address
must be reached in the same way.

## What is different from other machines

### Tasks are handed to Slurm

A task is handed to Slurm with `sbatch`: one node, its cores rounded up, the
memory that the policy agent booked, and a time limit.
The task's page shows that it waits in Slurm, why, and by when Slurm expects to
start it, and then the node it runs on. Its history keeps how long it waited
there, and how long that was expected to take; the policy agent is shown the latest
of these waits on each partition.

A task that waits in Slurm can still be taken back: the policy agent is told of
a job whose tasks have waited there for long (Admin > Monitor), and may put them
on a machine that starts them sooner. There it starts once Slaim has told Slurm to
drop it, mostly within seconds. If Slurm has not said in the last two minutes or so
that it still waits, e.g. as the login node does not answer, the task stays: it may
have started.

### The time limit

The policy agent may decide the time limit, by how long such tasks took and how
many ran out of time. The less a task asks for, the sooner Slurm may find a gap for
it. If the agent does not decide, the limit is three times as long as the task can be
expected to take (see
[How much work a machine has](policy-agent.md#how-much-work-a-machine-has)), but at
least an hour; if nothing tells how long it takes, or once an attempt of it has run into
its limit, it is the partition's longest run time. It is never more than that.

### Slurm enforces limits

Slurm ends a task that runs into the time limit and, if the cluster enforces
memory, one that uses more than was booked. It goes back to the global queue
with that reason in its history; for memory also if its command ended with 0,
as Slurm may have killed only one of its processes. Slurm forgets a job some
minutes after its end: if Slaim could not ask it in that time, the task has
succeeded or failed by the exit code that its end left behind, or goes back as
lost, without the reason, if there is none.

### Free cores and the expected start

Load and free memory are not measured, and no memory is kept free. In their
place Slaim asks Slurm how many cores of the partition are free, on nodes that
take jobs now, if only short ones, and when it would start a new small task
(`sbatch --test-only`). All other cores count as taken on the website. The
time is usually too late: Slurm takes others' tasks to run for as long as they
may. Arguments for `sbatch` that leave out nodes, e.g. `--exclude`, count for
that time, but not for the free cores.

### How Slaim asks Slurm

The head asks Slurm about once a minute, for each user with tasks there, and
every few minutes what the partition is like (Admin > Monitor). As it has no
account of its own there, it believes what any connected account says of the
partition's nodes and time limit: a user could have theirs say something wrong
and disturb the scheduling for all, but not get into anybody's account.

### When the login node cannot be reached

What was handed to Slurm goes on and counts as running. It is not run again. The same
holds for a task whose submission got no answer, until Slaim can ask Slurm whether it
has it. If the cluster is gone for good, cancel its tasks, then remove the partition and
confirm that Slaim gives up on ending them.

### Who can read the files

What Slaim keeps in an account, the input files and the tasks' directories, is
closed to the cluster's other users, also where they may enter the home or the
directory that the work directory is in.

As on any machine, all users of Slaim can read the files in a task's directory.
That includes what the task links to: a symbolic link to a directory elsewhere
in the account opens that directory to them.

### When the nodes do not see the work directory

That the compute nodes do not see the work directory shows with the first task,
and is then said on the Account page. No more of the user's tasks start there
until they press "Check again", as Slaim cannot find out by itself whether it is mended.

## What is not supported

- GPUs of a partition are not used.
- A task runs on one node; there are no job arrays.
- Clusters whose login and compute nodes share no storage.
- Logins that need a second factor each time, and jump hosts that want each user's own
  account.
- Limits per user: Max cores and Max memory hold for all users together.
