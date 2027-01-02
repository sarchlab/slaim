# How tasks run

A **job** is one submission, and a **task** is one command in it. A task is `queued` (in
the global queue), then `pending` (in a machine's queue), `running`, and at last
`succeeded`, `failed` or `cancelled`. The [policy agent](policy-agent.md) moves it from
the global queue into a [machine's queue](machines.md#the-machines-queue), and the
machine starts it as soon as it fits there.

A task's page on the website shows its history: when it was put in which queue, started,
stopped or lost, and why.

## The task's directory

All that Slaim keeps on a machine is in its work directory. That is `slaim` by
default, in the home of the account that the tasks run under; a partition of a Slurm
cluster may have it outside of the homes.

Each task runs as `sh` in its own directory on a worker,
`<work directory>/users/<user>/jobs/<job>/<task>-<attempt>-<tag>/`, with `stdout` and
`stderr` captured there. The tag is random, so that no attempt ever gets the directory of
another: a head whose database is new, or was put back from a copy, gives the same numbers
again. The API has it as the task's `runTag`. On a Slurm cluster a task runs under the
account of its owner, and its job in Slurm is named after its directory.

## Input files

The input files that a task names (`inputs`) are put in its directory first. The head
sends them over SSH to the machine's cache, `<work directory>/cache/`, where they are kept
by their content, so that each goes to a machine once; every task gets a copy.
When a new file comes, those that no task has used for 14 days are deleted.

## Outputs

Outputs stay on the worker, and are read from there when someone asks for them
through the API. Of an exited task's output the head keeps only text previews, decoded as
UTF-8:

| The task | `stderr` | `stdout` |
| --- | --- | --- |
| failed | all of it up to 4 KB, of more the first 1 KB and the last 3 KB; its size | the last 1 KB; its size |
| succeeded | the last 500 bytes | nothing |

They are on the task's page. A job's failures are grouped by exit code and the last line of
`stderr`. Lines that differ only in numbers, in the directories of a path or in random names
are one group, which shows the line of one of them; a number that says what went wrong, as
in `exit status 128`, makes a group of its own. The policy agent is shown this too
([When tasks fail](policy-agent.md#when-tasks-fail)).

Slaim deletes no outputs, no uploads and nothing of a job's record by itself: that is left to
you for now.

## Memory

A small wrapper records the exit code and samples the memory of the task's
process group (VmHWM from `/proc` on Linux, RSS from `ps` on macOS). Memory
limits are not enforced, except by Slurm on clusters set up for it; the measured
peaks tell the policy agent what to book for similar tasks.

A tenth of each machine's memory is kept free: if a poll finds less, Slaim stops one task
there, the one started last that uses enough, and puts it back in the global queue,
where the agent places it anew
(see [Memory](https://github.com/sarchlab/slaim/blob/main/docs/requirements.md#memory)
in the specification).

## GPUs

GPUs are only counted. Slaim does not pick GPU indices: every task on a machine sees all
its GPUs, and the program decides which it uses.

## Cancelling

A cancelled task gets SIGTERM with the next poll of its machine, which takes
new tasks only after that. A process that ignores it is killed 5 s later, and
may overlap with its replacement until then. On a Slurm cluster `scancel` ends it.

## When a task fails, and when it is lost

A task that ends with another exit code than 0 has failed. It is not started again. A
running task whose machine becomes unreachable or runs short of memory goes back to the
global queue instead, and starts over in a new directory.
