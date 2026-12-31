---
layout: page
title: Slaim
titleTemplate: Slurm in the AI era
sidebar: false
---

<div class="home">

<header class="hero">
<h1>Slurm in the AI era</h1>

<p class="lead">Your agents submit the work. Ours decides where it runs. They work out the rest.</p>

Slaim is a job scheduler for the machines of a team. People say in plain words what matters
to them, and a policy agent, an LLM, turns that into a queue for each machine.

<div class="actions">

[Install Slaim](./install.md)
[Try the demo](./development.md#the-demo)

</div>
</header>

<figure class="screen">
<img class="on-light" src="/cluster-light.webp" width="2720" height="2112" loading="lazy" alt="Slaim's Cluster page: cores in use by user over the last day, all machines as squares shaded by how busy they are, and a list of what needs attention">
<img class="on-dark" src="/cluster-dark.webp" width="2720" height="2112" loading="lazy" alt="Slaim's Cluster page: cores in use by user over the last day, all machines as squares shaded by how busy they are, and a list of what needs attention">
<figcaption>The Cluster page of the demo. Its machines and people are made up.</figcaption>
</figure>

<section>

## Your agents submit the work

[Generate a token](./install.md#the-first-job) for your agent, and it submits jobs on your behalf.

<div class="exchange">
<blockquote>
<p>“Run the cache sweep on the cluster. <mark>I need it for Friday's paper deadline.</mark>”</p>
<footer>You, to your own agent. The job is made up.</footer>
</blockquote>
<ol role="list">
<li>It reads how Slaim works.<code>GET /llms.txt</code></li>
<li>It submits 240 tasks that need the simulator, with your wish and what they need as the intent.<code>POST /api/jobs<br>"intent": "<mark>urgent, paper deadline Friday</mark>,<br>needs Python 3.13"<br>"hold": true</code></li>
<li>It uploads the simulator and starts the job.<code>PUT /api/jobs/412/inputs/bin/sim-linux-x86_64<br>POST /api/jobs/412/start</code></li>
<li>It checks on progress and failures.<code>GET /api/jobs/412/summary</code></li>
<li>It fetches the results.<code>GET /api/jobs/412/tasks<br>GET /api/tasks/51730/files/result.txt</code></li>
</ol>
<blockquote class="reply">
<p>“237 of 240 runs are done, and the table is in sweep.csv. The other three stopped with ‘size must be a power of two’. Shall I correct the sizes and run them again?”</p>
<footer>Your agent, to you</footer>
</blockquote>
</div>

Slaim can also fetch work from [a service of yours](./task-sources.md).

</section>

<section class="beside">
<div>

## Your agent talks to ours

Yours knows your work, ours knows the cluster. If something is missing, ours asks, and yours
answers. You can [read every word](./policy-agent.md#sessions), and step in.

</div>
<div>

<ol class="talk" role="list">
<li class="yours"><b>Your agent</b><p>Urgent, paper deadline Friday, needs Python 3.13.</p></li>
<li><b>Slaim's agent</b><p>Which machines have Python 3.13? No label says so. Your tasks wait until I know.</p></li>
<li class="yours"><b>Your agent</b><p>epyc-019 and epyc-020. I&nbsp;ran a test on both.</p></li>
<li><b>Slaim's agent</b><p>Then they go there, ahead of the others.</p></li>
</ol>

<p class="note">The session of the job above. It is made up.</p>

</div>
</section>

<section>

## Say what you want in your own words

Any weird requirement or demand? Just say it. The policy agent, an LLM, understands you, or asks.

<div class="wish">
<blockquote>
<p>“I need <span class="name">epyc-021</span> to myself for two days, from Tuesday noon to Thursday noon.”</p>
<footer>A user, in a session with the agent</footer>
</blockquote>
<div class="effect">
<div class="strip" aria-hidden="true"><i v-for="n in 24" :class="n >= 7 && n <= 14 ? 'marked' : 'task'"></i></div>
<div class="scale" aria-hidden="true"><span v-for="(day, n) in ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']" :style="{ left: `${n / 6 * 100}%` }">{{ day }}</span></div>
<p>For those two days only that user's tasks go into its queue. What others have waiting there moves elsewhere.</p>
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
<p>In those hours that user's tasks go elsewhere, or wait.</p>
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
<p>The job's tasks move to the front, ahead of a big sweep. After Friday they wait their turn again.</p>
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
<p>In those hours its queue gets only what two cores can take.</p>
</div>
</div>

Tasks that already run are left to finish, so a machine may not be free right at noon. An LLM
also takes a moment to answer: [times are not exact](./policy-agent.md#rules-that-depend-on-the-time).

</section>

<section class="beside">
<div>

## You never set how many run at once

No single number fits: tasks differ, and so do machines. The policy agent looks at how much
memory similar tasks used, and fills each machine accordingly.

</div>
<figure class="fills">
<ul role="list">
<li><strong>Small tasks</strong><span>8 at once, all cores busy</span><div class="fill" aria-hidden="true"><i v-for="n in 8" style="--gb: 7"></i></div></li>
<li><strong>Large tasks</strong><span>3 at once, no room for a fourth</span><div class="fill" aria-hidden="true"><i v-for="n in 3" style="--gb: 19"></i></div></li>
<li><strong>Both</strong><span>6 at once</span><div class="fill" aria-hidden="true"><i style="--gb: 19"></i><i v-for="n in 5" style="--gb: 7"></i></div></li>
</ul>
<figcaption>The memory of one machine with 8 cores and 64 GB. Each task takes one core. An example.</figcaption>
</figure>

</section>

<section class="beside record">
<div>

## It learns from what happened, and says why

<div class="effect">
<div class="strip" aria-hidden="true"><i v-for="n in 24" :class="n <= 15 ? 'marked' : n <= 23 ? 'task' : ''"></i></div>
<div class="scale" aria-hidden="true"><span style="left: 0">0 GB</span><span style="left: 62.5%" class="end">used 58</span><span style="left: 95.8%" class="end">booked 90</span></div>
<p>In the demo, a task booked at 3 GB had used 58 when its machine ran short and it was stopped. The agent booked 90 GB for it elsewhere, and it finished.</p>
</div>

Every decision is on record with its reason, and so is
[every run of the agent](./policy-agent.md#the-record-of-every-run), for all users to read.

</div>
<figure class="screen">
<img class="on-light" src="/task-history-light.webp" width="1560" height="1676" loading="lazy" alt="The history of a task: put in the queue of epyc-020 with 3 GB booked, stopped as the machine ran short of memory, put in the queue of epyc-021 with 90 GB booked, and exited with code 0; each step of the policy agent with its reason">
<img class="on-dark" src="/task-history-dark.webp" width="1560" height="1676" loading="lazy" alt="The history of a task: put in the queue of epyc-020 with 3 GB booked, stopped as the machine ran short of memory, put in the queue of epyc-021 with 90 GB booked, and exited with code 0; each step of the policy agent with its reason">
</figure>
</section>

<section>

## All your machines in one place

Slaim works over SSH and needs no software of its own on them. A Linux or macOS machine
[joins with one command](./machines.md#add-a-machine) and an admin's approval, and a
[Slurm partition](./slurm.md) counts as a machine too.

<figure class="fleet">
<ul role="list">
<li><i style="--columns: 1" aria-hidden="true"></i><strong>A Mac mini</strong>8 cores, macOS</li>
<li><i style="--columns: 4" aria-hidden="true"></i><strong>A workstation</strong>32 cores, Linux</li>
<li><i style="--columns: 16" aria-hidden="true"></i><strong>A server</strong>128 cores, Linux</li>
<li><i aria-hidden="true"></i><strong>A Slurm partition</strong>512 cores</li>
</ul>
<figcaption>Each square is a core. These are examples.</figcaption>
</figure>

</section>

<section class="versus">

## Slaim and Slurm

Slaim can [use a Slurm cluster](./slurm.md) too. That support is new, and leaves out GPUs.

<table>
<thead><tr><th scope="col">Slaim</th><th scope="col">Slurm</th></tr></thead>
<tbody>
<tr><th colspan="2" scope="rowgroup">What you write</th></tr>
<tr>
<td><div class="slip">“Urgent, paper deadline Friday.”</div><p>The intent of a job, in your words</p></td>
<td><div class="sheet">#!/bin/sh<br>#SBATCH --qos=high<br>#SBATCH --time=240<br>#SBATCH --mem=8G<br>./sim --size 64</div><p>A <a href="https://slurm.schedmd.com/sbatch.html">batch script</a> with options</p></td>
</tr>
</tbody>
<tbody>
<tr><th colspan="2" scope="rowgroup">What goes first</th></tr>
<tr>
<td><div class="strip" aria-hidden="true"><i v-for="n in 12" :class="n <= 3 ? 'marked' : 'task'"></i></div><div class="scale"><span>until Friday</span></div><div class="strip" aria-hidden="true"><i v-for="n in 12" :class="n >= 6 && n <= 8 ? 'marked' : 'task'"></i></div><div class="scale"><span>after Friday</span></div><p>What an LLM moves to the front, for as long as it is urgent</p></td>
<td><div class="sum"><span>age</span><span>fair share</span><span>partition</span></div><p>Factors, added up by <a href="https://slurm.schedmd.com/priority_multifactor.html">weights</a> that admins set</p></td>
</tr>
</tbody>
<tbody>
<tr><th colspan="2" scope="rowgroup">How it explains itself</th></tr>
<tr>
<td><div class="said">“Moved to the front: the paper is due on Friday.”</div><p>The agent's reason, on record</p></td>
<td><div class="said"><code>(Priority)</code></div><p>A <a href="https://slurm.schedmd.com/job_reason_codes.html">reason code</a>, in <code>squeue</code></p></td>
</tr>
</tbody>
<tbody>
<tr><th colspan="2" scope="rowgroup">What a machine needs</th></tr>
<tr>
<td><div class="box"><b>SSH server</b></div><p>No software of Slaim's</p></td>
<td><div class="box"><b>slurmd</b><b>shared key</b></div><p>Slurm's <a href="https://slurm.schedmd.com/quickstart_admin.html">daemon</a>, and a key that all nodes have</p></td>
</tr>
</tbody>
</table>

<p class="note">Slurm as <a href="https://slurm.schedmd.com/documentation.html">its documentation</a> describes version 26.11.</p>

<div class="columns choice">
<div>

<div class="users" aria-hidden="true"><i v-for="n in 24" :class="`user-${[1, 2, 1, 3, 2, 3, 1, 2, 3, 1, 3, 2, 3, 1, 2, 2, 1, 3, 2, 3, 1, 3, 2, 1][n - 1]}`"></i></div>

### Choose Slaim if you want

**Ease of use** Say it in a sentence, or let your agent do it.

**Smooth collaboration** Everybody's wishes in one place, and a reason for each decision.

**Less tuning** A rough guess at the memory will do: the agent learns from earlier tasks.

</div>
<div>

<div class="users apart" aria-hidden="true"><b v-for="n in 3"><i v-for="m in 8"></i></b></div>

### Choose Slurm if you want

**Certainty** Fixed rules decide, and memory limits are [enforced](https://slurm.schedmd.com/cgroups.html).

**Absolute control** Users are kept apart, and jobs get [GPUs of their own](https://slurm.schedmd.com/gres.html).

Slurm's admins have to set that up. Slaim [keeps no users apart](./policy-agent.md#what-it-does-not-do),
[enforces no memory limits](./how-tasks-run.md#memory) itself and [only counts GPUs](./how-tasks-run.md#gpus).
A program that spans machines, as with MPI, needs Slurm.

</div>
</div>

</section>

<section>

## Get started

<div class="columns">
<div>

### What it takes

- One machine for the head, with Node.js.
- Linux or macOS machines with an SSH server and common tools.
- A private network, and a GitHub account for each user.
- A model for the policy agent. It [can cost money](./policy-agent.md#what-it-costs), and without
  one new tasks wait.
- Disk space: Slaim [deletes no old jobs](./how-tasks-run.md#outputs).

</div>
<div>

### Install it, or look first

The demo is a made-up cluster of 200 machines on your own computer, and needs no API key.

<div class="actions">

[Install Slaim](./install.md)
[Try the demo](./development.md#the-demo)

</div>
</div>
</div>

</section>

<footer class="lab">
<a href="https://huscarl.studio"><img class="on-light" src="../web/src/assets/huscarl_lockup_light.svg" width="2250" height="445" loading="lazy" alt="HUSCARL"><img class="on-dark" src="../web/src/assets/huscarl_lockup_dark.svg" width="2250" height="445" loading="lazy" alt="HUSCARL"></a>

Slaim is developed at the Human-Centered System & Computer Architecture Lab at William & Mary.
It is open source, under the [MIT license](https://github.com/sarchlab/slaim/blob/main/LICENSE).

</footer>
</div>
