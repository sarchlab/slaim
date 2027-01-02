# Slurm clusters

On a Slurm cluster nobody runs programs on the nodes but through Slurm, and
accounts are personal. Slaim uses such a cluster as follows: one **partition**
counts as one machine, and each user's tasks run there under that user's own
account. The tasks' files are in the home of that account, or
[where the admin says](#the-work-directory). Either must be on storage that the login
node, compute nodes and any transfer host share. Compute nodes need no
connection to the head.

Slaim's support for Slurm is new, and [some things](#what-is-not-supported) are not
supported yet.

## Configure a cluster

In **Admin > Machines > Slurm clusters**, create a cluster. Use **New cluster**
if there are already entries. Choose a unique name, the login node and its SSH
port (default 22), a [work directory](#the-work-directory) and, if needed, a
[jump host](#through-a-jump-host). The cluster name identifies the group of
partitions sharing these settings and the users' account associations. Two
clusters can use the same login address with separate accounts and storage.

Slaim submits, checks and cancels jobs on the login node. For input staging,
file listings, downloads, Task Source results and archives, it uses the **file
transfer host** and its SSH port (default 22). Leave that host empty to use the
login node and its configured port. **Concurrent transfers** limits file
streams across all users and partitions of the cluster, with a default of
three. Uploads, downloads and archives consume slots. Each SSH connection
also has a maximum of three streams. Short operations such as checking for
cached inputs or listing files use separate control sessions on the transfer
host. If a download makes no progress for the SSH timeout, Slaim closes it to
free the slot.

Partitions share an input upload only within the same cluster, working
directory, user account, credentials and transfer route. The head combines
simultaneous requests for the same SHA-256. The transfer host verifies
each upload's digest before storing it. To reuse the file without reading
it in full, Slaim checks the size, inode and modification time against a
`.verified` record. A missing record or changed metadata causes another
upload. Changes that preserve all three values can go undetected. Each
task receives its own copy.

Cluster caches now have separate directories, so the first use after an
upgrade may upload inputs again. Cleanup runs only within the active cache.
Once no tasks use an old storage configuration, the account owner can
manually remove its old cache directory or pre-upgrade flat cache files.

When an account is checked, Slaim writes a test file on the login node,
reads it and writes a reply on the transfer host, and checks that reply on
the login node. The transfer host must accept the same user's SSH key and
run shell commands with standard file tools including `stat`, `tar`, `gzip` and
either `sha256sum` or `shasum`. It does not need Slurm. If the check fails,
look at the user's Account page or the list of accounts on the partition.
A configured transfer host is never bypassed. Slaim records the file check
separately from Slurm's decision to accept jobs. After a successful check,
you can still download completed results through the transfer host during a
login node outage or when Slurm rejects new jobs. A different account or
transfer host needs a new check. A failed file check blocks that route until
a check succeeds again.

Use **Transfer settings** to change the limit at any time. Raising it lets
queued streams begin immediately. Lowering it lets active streams finish and
holds new streams until the count falls below the new limit. To change the
host or port, wait until the cluster has no starting or running tasks, jobs
waiting in Slurm or outstanding cancellations. Slaim checks the accounts
again when the endpoint changes. For a different login node, jump host or
work directory, create a separate cluster.

### Remove an empty cluster

If you mistype the login address or want to retire a cluster, select **Remove
cluster** and confirm. This action is available only when no partitions
remain. It removes the cluster settings and all users' account connections
for this cluster. Job history, SSH keys and remote files remain in place.
Creating another cluster with the same name gives it a new registration.
Users must reconnect their accounts.

API clients can send `DELETE /api/admin/clusters/:name?registration=<id>`
with the `registration` from `GET /api/admin/clusters`. The server rejects
an outdated registration or a cluster with partitions with HTTP 409. The
same optional guard applies to transfer settings and partition creation.

### Upgrading an existing installation

The schema 17 migration keeps machine IDs, account associations, task history
and attempt directories. Partitions at a common login address with matching
work directories and jump hosts form one cluster named after the old
`host:port` account key. It initially transfers through that login node. Use
**Transfer settings** to add a dedicated endpoint.

If those settings conflict, the admin page lists the ungrouped registrations
for review. They keep their original routes and paths. Compare the listed
directories and jump hosts with the site configuration before creating the
appropriate clusters. Let active work finish and retain any needed results
before replacing a registration. Removing a machine disconnects its files
from the head.

## Add a partition

Select **New partition** on the cluster. Repeat for each environment. For
example, `cpu-batch` and `gpu-tools-batch` can both select the Slurm partition
`batch` with different module setup lines. They keep separate queues,
resource limits, labels and Slurm wall times.

| Field | Meaning |
| --- | --- |
| Name, labels | As of any machine. |
| Partition | Its name in Slurm. All of its nodes must have the same architecture: Slaim goes by that of one of them. |
| Max cores | A whole number: how many cores Slaim may have in Slurm at a time, for all users together, those of tasks that still wait there included. If Slaim cannot get into a user's account to cancel their tasks, more can be in use for that time: cancelled tasks do not count, so that nobody else has to wait for that account. The limit is of this machine of Slaim's: the same partition can be added again under another name, e.g. with other arguments for `sbatch`, and then each has its own. |
| Max memory | The same for memory; may be left empty. |
| Setup line | A line of shell that makes Slurm's commands available to a shell that does not log in, e.g. `. /etc/profile; module load slurm`. It must end with status 0: if not, Slaim does nothing there, as Slurm's commands may be those of another cluster then. |
| Further arguments for `sbatch` | E.g. `--qos=low --nice=100`. They come after Slaim's own, so they win over them. If they change what Slaim sets itself (time, memory or cores), say so in the machine's note: the policy agent and the website go by the partition's own limits, and by what is booked. `--clusters` must not be among them: Slaim looks for its jobs only in the cluster that the login node belongs to or that the setup line chooses, and would take them for lost. |

All users of Slaim can read these settings: they must hold no secrets, the setup
line and the arguments for `sbatch` in particular. Max cores and max memory can be
changed at any time, on the partition's page or in Admin > Machines; to change the
other partition settings, remove the partition and add it again.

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

The first connection to a login node or transfer host trusts the host key that it shows, and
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
be allowed to forward connections. The users' keys are for the login node and file transfer host behind
it. The jump host receives only the head's key. If there is no way
through, the Account page says that the account is not at fault. A jump host that
wants to see each user's own account does not work. All partitions in the cluster
use the same jump host.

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
minutes after its end. If Slaim could not ask it in that time, it looks the job up
in the cluster's accounting, with `sacct`. Where there is none, the task has
succeeded or failed by the exit code that its end left behind, or goes back as
lost, without the reason, if it left none.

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
