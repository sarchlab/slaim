---
layout: page
title: slaim
titleTemplate: Slurm in the AI era
sidebar: false
---

<div class="home">

<header class="hero">
<h1>Slurm in the AI era</h1>

<p class="lead">Your agents submit the work. Ours decides where it runs.</p>

slaim is a job scheduler for the machines of a team. People say in plain words what matters
to them, and a policy agent, an LLM, turns that into a queue for each machine.

<div class="actions">

[Install slaim](./install.md)
[Try the demo](./development.md#the-demo)

</div>
</header>

<figure class="screen">
<img class="on-light" src="/cluster-light.webp" width="2720" height="2034" loading="lazy" alt="slaim's Cluster page: cores in use by user over the last day, all machines as squares shaded by how busy they are, and a list of what needs attention">
<img class="on-dark" src="/cluster-dark.webp" width="2720" height="2034" loading="lazy" alt="slaim's Cluster page: cores in use by user over the last day, all machines as squares shaded by how busy they are, and a list of what needs attention">
<figcaption>The Cluster page of the demo. Its machines and people are made up.</figcaption>
</figure>

<section>

## Your agents submit the work

Your agent needs the address of your slaim and a token of its own. You make that on the Account
page, and can revoke it there at any time. With it the agent acts as you, with all your rights.
The server tells it the rest on one page, `llms.txt`: how to submit a job, upload files, watch it
and fetch what comes out.

<div class="exchange">
<blockquote>
<p>“Run the cache sweep on the cluster. <mark>I need it for Friday's paper deadline.</mark>”</p>
<footer>You, to your own agent. The job is made up.</footer>
</blockquote>
<ol>
<li>It reads how this slaim works.<code>GET /llms.txt</code></li>
<li>It submits a job of 240 tasks, and passes your wish on as its intent.<code>POST /api/jobs<br>"intent": <mark>"urgent, paper deadline Friday"</mark><br>"hold": true</code></li>
<li>It uploads the simulator, and lets the job start.<code>PUT /api/jobs/412/inputs/bin/sim-linux-x86_64<br>POST /api/jobs/412/start</code></li>
<li>It looks now and then how far the job is, and what failed.<code>GET /api/jobs/412/summary</code></li>
<li>It looks up the job's tasks, and fetches the result of each.<code>GET /api/jobs/412/tasks<br>GET /api/tasks/51730/files/result.txt</code></li>
</ol>
<blockquote class="reply">
<p>“237 of 240 runs are done, and the table is in sweep.csv. The other three stopped with ‘size must be a power of two’. Shall I correct the sizes and run them again?”</p>
<footer>Your agent, to you</footer>
</blockquote>
</div>

Work can also come without being submitted: slaim fetches it from
[a service of yours](./task-sources.md) that answers four calls.

</section>

<section class="wishes">

## Say what you want in your own words

The policy agent reads what people write, and decides which tasks go into which machine's
queue, and in what order.

<div class="wish">
<blockquote>
<p>“I need <span class="name">epyc-021</span> to myself for two days, from Tuesday noon to Thursday noon.”</p>
<footer>A user, in a session with the agent</footer>
</blockquote>
<div class="effect">
<div class="strip" aria-hidden="true"><i v-for="n in 24" :class="n >= 7 && n <= 14 ? 'marked' : 'task'"></i></div>
<div class="scale" aria-hidden="true"><span v-for="(day, n) in ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']" :style="{ left: `${n / 6 * 100}%` }">{{ day }}</span></div>
<p>From about Tuesday noon it puts only that user's tasks in epyc-021's queue. Tasks of others that still wait in that queue are moved elsewhere. From about Thursday noon the machine is for everybody again. A task that already runs is left to finish, so the machine may not be free right at noon.</p>
</div>
</div>

<div class="wish">
<blockquote>
<p>“Do not run my jobs on <span class="name">epyc-020</span> between 8&nbsp;am and 10&nbsp;pm.”</p>
<footer>Another user, in a session of their own</footer>
</blockquote>
<div class="effect">
<div class="strip" aria-hidden="true"><i v-for="h in 24" :class="{ task: h <= 8 || h > 22 }"></i></div>
<div class="scale" aria-hidden="true"><span style="left: 0">midnight</span><span style="left: 33.33%">8 am</span><span style="left: 91.66%" class="end">10 pm</span></div>
<p>From about 8 am it keeps that user's tasks out of epyc-020's queue: they go to another machine, or wait until one suits. From about 10 pm it uses epyc-020 for them again. A task that already runs is left to finish.</p>
</div>
</div>

<div class="wish">
<blockquote>
<p>“Urgent, paper deadline Friday.”</p>
<footer>The intent of a job, sent along by its owner's agent</footer>
</blockquote>
<div class="effect">
<div class="strip" aria-hidden="true"><i v-for="n in 24" :class="n <= 5 ? 'marked' : 'task'"></i></div>
<div class="scale" aria-hidden="true"><span style="left: 0">starts first</span><span style="left: 100%" class="end">starts last</span></div>
<p>It puts the job's tasks at the front of the machines' queues, before a big sweep that was there first.</p>
</div>
</div>

<div class="wish">
<blockquote>
<p>“Only two cores between 6&nbsp;pm and 6&nbsp;am, its fan is loud.”</p>
<footer>An admin, in a machine's note</footer>
</blockquote>
<div class="effect">
<div class="strip" aria-hidden="true"><i v-for="h in 24" class="task" :class="{ low: h <= 6 || h > 18 }"></i></div>
<div class="scale" aria-hidden="true"><span style="left: 0">midnight</span><span style="left: 25%">6 am</span><span style="left: 75%">6 pm</span></div>
<p>From about 6 pm it leaves no more in that machine's queue than two cores can take, whoever's tasks they are, and from about 6 am it fills the queue again. Here too, what already runs is left to finish.</p>
</div>
</div>

The agent is a language model and needs a moment to answer, so
[times are not exact](./policy-agent.md#rules-that-depend-on-the-time): a task that waits in
a queue can still start after the hour.

</section>

<section class="record">
<div>

## It learns from what happened, and says why

Nobody knows for sure how much memory a program will take. The policy agent is shown what
similar tasks used and how they ended, and books by that. On Slurm it can decide the time
limit in the same way. No model is trained for it: the agent reads the record.

<div class="effect">
<div class="strip" aria-hidden="true"><i v-for="n in 24" :class="n <= 15 ? 'marked' : n <= 23 ? 'task' : ''"></i></div>
<div class="scale" aria-hidden="true"><span style="left: 0">0 GB</span><span style="left: 62.5%" class="end">used 58</span><span style="left: 95.8%" class="end">booked 90</span></div>
<p>A task of the demo, booked at 3 GB, was stopped as its machine ran short of memory. It had used 58 GB by then. The agent booked 90 GB for it on a machine that has the room, and there it finished.</p>
</div>

Every task has such a history: which queue it was put in and why, where it ran, what it used,
and how it ended. Every run of the agent is kept as well: what it was told, each step it took,
what it changed, and what that cost if slaim knows the model's prices.
[All users can read it](./policy-agent.md#the-record-of-every-run).

</div>
<figure class="screen">
<img class="on-light" src="/task-history-light.webp" width="1560" height="1676" loading="lazy" alt="The history of a task: put in the queue of epyc-020 with 3 GB booked, stopped as the machine ran short of memory, put in the queue of epyc-021 with 90 GB booked, and exited with code 0; each step of the policy agent with its reason">
<img class="on-dark" src="/task-history-dark.webp" width="1560" height="1676" loading="lazy" alt="The history of a task: put in the queue of epyc-020 with 3 GB booked, stopped as the machine ran short of memory, put in the queue of epyc-021 with 90 GB booked, and exited with code 0; each step of the policy agent with its reason">
</figure>
</section>

<section>

## All your machines in one place

slaim reaches a machine over SSH and needs nothing of its own installed there. A Linux or macOS
machine [joins with one command](./machines.md#add-a-machine), and an admin approves it. A
[partition of a Slurm cluster](./slurm.md) counts as one more machine, where each user's tasks
run under their own account.

<figure class="fleet">
<ul>
<li><i style="--columns: 1" aria-hidden="true"></i><strong>A Mac mini</strong>8 cores, macOS</li>
<li><i style="--columns: 4" aria-hidden="true"></i><strong>A workstation</strong>32 cores, Linux</li>
<li><i style="--columns: 16" aria-hidden="true"></i><strong>A server</strong>128 cores, Linux</li>
<li><i aria-hidden="true"></i><strong>A partition of a Slurm cluster</strong>512 cores, under each user's own account</li>
</ul>
<figcaption>Each square is a core. The machines are examples.</figcaption>
</figure>

</section>

<section>

## The LLM decides, a plain program acts

The policy agent decides which tasks go where, in what order and with how much memory, and can
cancel a job if its owner or the admins call for that. It never runs a command on a machine. The
dispatcher starts a task only when the cores and GPUs that it declares, and the memory booked for
it, fit within the machine's [limits](./machines.md#limits), so a bound that must not depend on
the LLM belongs there. While the agent is away, machines go on starting what is in their queues.

<ol class="flow">
<li class="place"><strong>Global queue</strong><div class="cells" aria-hidden="true"><i v-for="n in 30" class="task"></i></div><span>Every new task waits here.</span></li>
<li class="mover"><strong>Policy agent</strong><span>an LLM, fills the queues</span></li>
<li class="place"><strong>A queue for each machine</strong><div class="queues" aria-hidden="true"><div><i v-for="n in 9" class="task"></i></div><div><i v-for="n in 4" class="task"></i></div><div><i v-for="n in 7" class="task"></i></div></div><span>In the order in which they should start, enough for the next half hour or so.</span></li>
<li class="mover"><strong>Dispatcher</strong><span>a fixed rule, starts what fits</span></li>
<li class="place"><strong>Machines</strong><div class="hosts" aria-hidden="true"><b>Linux</b><b>macOS</b><b>Slurm</b></div><span>Each task runs in a directory of its own. Its outputs stay there, to be fetched through the API.</span></li>
</ol>

</section>

<section class="versus">

## slaim and Slurm

It need not be one or the other: slaim can [use a Slurm cluster](./slurm.md) beside your own
machines, though its support for that is new.

<table>
<thead><tr><th scope="col">slaim</th><th scope="col">Slurm</th></tr></thead>
<tbody>
<tr><th colspan="2" scope="rowgroup">How work comes in</th></tr>
<tr><td>Over a REST API, which agents learn from <code>llms.txt</code>. The website shows people what goes on.</td><td>By <code>sbatch</code>, <code>srun</code> and <code>salloc</code> on the command line, or over a <a href="https://slurm.schedmd.com/rest.html">REST API</a> if the site runs its daemon.</td></tr>
</tbody>
<tbody>
<tr><th colspan="2" scope="rowgroup">What goes first</th></tr>
<tr><td>An LLM reads what people wrote, and puts the queue of each machine in order.</td><td>A <a href="https://slurm.schedmd.com/priority_multifactor.html">priority</a> adds up factors such as age, fair share and partition, by weights that admins set.</td></tr>
</tbody>
<tbody>
<tr><th colspan="2" scope="rowgroup">Memory and time</th></tr>
<tr><td>The job declares its memory, and the agent books more or less by what similar tasks used. There is a time limit only on Slurm.</td><td>The job <a href="https://slurm.schedmd.com/sbatch.html">asks for both</a>, or gets the site's defaults. At its time limit it is ended, unless the site allows it more.</td></tr>
</tbody>
<tbody>
<tr><th colspan="2" scope="rowgroup">How a decision is explained</th></tr>
<tr><td>In a sentence of the agent's, in the history of the task.</td><td>By a <a href="https://slurm.schedmd.com/job_reason_codes.html">reason code</a>, such as <code>Priority</code> or <code>Resources</code>. If the site uses backfill scheduling, there is an <a href="https://slurm.schedmd.com/squeue.html">expected start</a> too.</td></tr>
</tbody>
<tbody>
<tr><th colspan="2" scope="rowgroup">What a machine needs</th></tr>
<tr><td>An SSH server, a shell and common tools.</td><td><a href="https://slurm.schedmd.com/quickstart_admin.html">Slurm's daemon</a>, a key that all nodes share, and the same users and groups as the others.</td></tr>
</tbody>
<tbody>
<tr><th colspan="2" scope="rowgroup">Where it runs</th></tr>
<tr><td>On Linux and macOS, and on partitions of a Slurm cluster.</td><td>On <a href="https://slurm.schedmd.com/platforms.html">Linux</a>, with limited support for FreeBSD and NetBSD.</td></tr>
</tbody>
</table>

<p class="note">Slurm as <a href="https://slurm.schedmd.com/documentation.html">its documentation</a> describes version 26.11.</p>

<div class="columns">
<div>

### Choose slaim if

- Your team works through AI agents.
- What matters changes from day to day, and is easier to say than to configure.
- Your machines are a mix: a few servers, somebody's Mac, a share of a cluster.
- Everybody on the team trusts the others.

</div>
<div>

### Choose Slurm if

- Users must be kept apart. In slaim each can run any program and
  [read everybody's files](./policy-agent.md#what-it-does-not-do).
- One program must run on several machines at once, as with MPI. slaim spreads the tasks of a
  job over many machines, but each task runs on one.
- Jobs must get [GPUs of their own](https://slurm.schedmd.com/gres.html). slaim
  [only counts them](./how-tasks-run.md#gpus), and uses none on Slurm.
- Memory limits must be [enforced](https://slurm.schedmd.com/cgroups.html). slaim
  [does not do that](./how-tasks-run.md#memory), unless Slurm does.
- Shares and [limits](https://slurm.schedmd.com/resource_limits.html) must follow exact rules, not an LLM's judgment.

<p class="note">Slurm does the last three once its admins have set it up for them.</p>

</div>
</div>

</section>

<section>

## Get started

<div class="columns">
<div>

### What it takes

- One machine for the head: a Node.js process with a SQLite database.
- Linux or macOS machines with an SSH server, a shell and common tools.
- A private network, such as a Tailscale tailnet, and a GitHub account for each user.
- A model for the policy agent, usually by an API key of a provider. Its use
  [can cost money](./policy-agent.md#what-it-costs), and without it new tasks stay in the
  global queue.
- Some room to grow: slaim [deletes no old jobs](./how-tasks-run.md#outputs). Records, uploads
  and outputs stay.

</div>
<div>

### Install it, or look first

The guide goes from a machine for the head to your first job. The demo runs on your own computer,
with Node.js, git and an SSH client: a made-up cluster of 200 machines at work, which needs no
API key and no other machine.

<div class="actions">

[Install slaim](./install.md)
[Try the demo](./development.md#the-demo)

</div>
</div>
</div>

</section>

<footer class="lab">
<a href="https://huscarl.studio"><img class="on-light" src="../web/src/assets/huscarl_lockup_light.svg" width="2250" height="445" loading="lazy" alt="HUSCARL"><img class="on-dark" src="../web/src/assets/huscarl_lockup_dark.svg" width="2250" height="445" loading="lazy" alt="HUSCARL"></a>

slaim is developed at the Human-Centered System & Computer Architecture Lab at William & Mary.
It is open source, under the [MIT license](https://github.com/sarchlab/slaim/blob/main/LICENSE).

</footer>
</div>
