---
layout: page
title: slaim
titleTemplate: Slurm in the AI era
sidebar: false
---

<div class="home">

<header class="hero">
<h1>Slurm in the AI era</h1>

slaim is a cluster job scheduler for teams whose members submit work through AI agents.
People say in plain words what matters to them, and a policy agent, an LLM, turns that into
a queue for each machine.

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

<section class="wishes">

## Say what you want in your own words

The policy agent reads what people write, and what happened to their tasks, and decides which
tasks go into which machine's queue, in what order, and with how much memory.

<div class="wish">
<blockquote>
<p>“Do not run my jobs on <span class="name">marin-5</span> between 8&nbsp;am and 10&nbsp;pm.”</p>
<footer>A user, in a session with the agent</footer>
</blockquote>
<div class="effect">
<div class="strip" aria-hidden="true"><i v-for="h in 24" :class="{ task: h <= 8 || h > 22 }"></i></div>
<div class="scale" aria-hidden="true"><span style="left: 0">midnight</span><span style="left: 33.33%">8 am</span><span style="left: 91.66%" class="end">10 pm</span></div>
<p>From about 8 am it keeps that user's tasks out of marin-5's queue: they go to another machine, or wait until one suits. From about 10 pm it uses marin-5 for them again. A task that already runs is left to finish.</p>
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

<div class="wish">
<blockquote>
<p>Stopped, as epyc-020 ran short of memory.</p>
<footer>slaim itself, in the history of a task</footer>
</blockquote>
<div class="effect">
<div class="strip" aria-hidden="true"><i v-for="n in 24" :class="n <= 15 ? 'marked' : n <= 23 ? 'task' : ''"></i></div>
<div class="scale" aria-hidden="true"><span style="left: 0">0 GB</span><span style="left: 62.5%" class="end">used 58</span><span style="left: 95.8%" class="end">booked 90</span></div>
<p>The task had been booked at 3 GB. The agent reads what happened to it, books clearly more than the 58 GB that it had used by then, and puts it in the queue of a machine that has the room.</p>
</div>
</div>

The agent is a language model and needs a moment to answer, so
[times are not exact](./policy-agent.md#rules-that-depend-on-the-time): a task that waits in
a queue can still start after the hour. A bound that must not depend on the agent belongs in
the machine's [limits](./machines.md#limits): the dispatcher starts a task only when the cores
and GPUs that it declares, and the memory booked for it, fit within them.

</section>

<section class="record">
<div>

## Every decision is on record

Each task has a history: which queue it was put in and why, where it ran, what it used, and
how it ended. This is the one of the task above, in the demo.

Every run of the agent is kept as well: what it was told, each step it took, what it changed,
and what that cost if slaim knows the model's prices.
[All users can read it](./policy-agent.md#the-record-of-every-run).

</div>
<figure class="screen">
<img class="on-light" src="/task-history-light.webp" width="1560" height="1676" loading="lazy" alt="The history of a task: put in the queue of epyc-020 with 3 GB booked, stopped as the machine ran short of memory, put in the queue of epyc-021 with 90 GB booked, and exited with code 0; each step of the policy agent with its reason">
<img class="on-dark" src="/task-history-dark.webp" width="1560" height="1676" loading="lazy" alt="The history of a task: put in the queue of epyc-020 with 3 GB booked, stopped as the machine ran short of memory, put in the queue of epyc-021 with 90 GB booked, and exited with code 0; each step of the policy agent with its reason">
</figure>
</section>

<section>

## How it works

The policy agent decides, and a plain program does the rest. The agent never runs a command
on a machine.

<ol class="flow">
<li class="place"><strong>Global queue</strong><div class="cells" aria-hidden="true"><i v-for="n in 30" class="task"></i></div><span>Every new task waits here. Users' agents send them over a REST API, as <code>llms.txt</code> on the server tells them.</span></li>
<li class="mover"><strong>Policy agent</strong><span>an LLM, fills the queues</span></li>
<li class="place"><strong>A queue for each machine</strong><div class="queues" aria-hidden="true"><div><i v-for="n in 9" class="task"></i></div><div><i v-for="n in 4" class="task"></i></div><div><i v-for="n in 7" class="task"></i></div></div><span>In the order in which they should start, enough for the next half hour or so.</span></li>
<li class="mover"><strong>Dispatcher</strong><span>a fixed rule, starts what fits</span></li>
<li class="place"><strong>Machines</strong><div class="hosts" aria-hidden="true"><b>Linux</b><b>macOS</b><b>Slurm</b></div><span>Over SSH, with nothing to install on them. A partition of a Slurm cluster counts as a machine, where each user has their own account.</span></li>
</ol>

</section>

<section class="terms">
<div>

## What it takes

- One machine for the head: a Node.js process with a SQLite database.
  [Install](./install.md) has the steps.
- Linux or macOS machines with an SSH server, a shell and common tools. Each joins
  [with one command](./machines.md#add-a-machine), and an admin approves it.
- A private network, such as a Tailscale tailnet, and a GitHub account for each user.
- A model for the policy agent, usually by an API key of a provider. Its use
  [can cost money](./policy-agent.md#what-it-costs), and without it new tasks stay in the
  global queue.

</div>
<div>

## What it does not do

- Keep users apart: each can run any program and
  [read everybody's files](./policy-agent.md#what-it-does-not-do). It is for teams that trust
  each other.
- Run one task on several nodes.
- [Assign GPUs](./how-tasks-run.md#gpus). It only counts them, and uses none on Slurm.
- [Enforce memory limits](./how-tasks-run.md#memory), unless Slurm does.
- [Delete old jobs](./how-tasks-run.md#outputs): records, uploads and outputs stay.

Support for [Slurm clusters](./slurm.md) is new. Where users must be kept apart, or a task
needs several nodes, Slurm itself is the better choice.

</div>
</section>

<footer class="lab">
<a href="https://huscarl.studio"><img class="on-light" src="../web/src/assets/huscarl_lockup_light.svg" width="2250" height="445" loading="lazy" alt="HUSCARL"><img class="on-dark" src="../web/src/assets/huscarl_lockup_dark.svg" width="2250" height="445" loading="lazy" alt="HUSCARL"></a>

slaim is developed at the Human-Centered System & Computer Architecture Lab at William & Mary.
It is open source, under the [MIT license](https://github.com/sarchlab/slaim/blob/main/LICENSE).

</footer>
</div>
