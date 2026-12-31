import { accountKey, userKey, type Job, type Machine, type Store, type Task } from "./db.ts";
import type { Target } from "./executor/types.ts";
import type { UserKeys } from "./keys.ts";

/** How slaim reaches a machine on which it runs the tasks itself: as its one account there, whoever they belong to. */
export const targetOf = ({ host, port, sshUser, workDir }: Pick<Machine, "host" | "port" | "sshUser" | "workDir">): Target => {
  if (sshUser === null) throw new Error("each user has an account of their own there");
  return { host, port, user: sshUser, workDir };
};

/**
 * How slaim reaches a machine for a user, to start one of their tasks there or
 * to read its files. On a partition of a Slurm cluster that is under their own
 * account, with their own key; throws if they have connected none. Where the
 * work directory is outside of the homes, `{user}` in it stands for the username
 * of that account.
 */
export function targetFor(store: Store, keys: UserKeys, machine: Machine, user: string): Target {
  if (!machine.slurm) return targetOf(machine);
  const own = store.getSlurmAccount(user, accountKey(machine));
  if (!own) throw new Error(`${user} has connected no account at ${accountKey(machine)}`);
  const { host, port, workDir, slurm: { size, jumpHost, ...slurm } } = machine;
  const cluster = machine.cluster && store.getCluster(machine.cluster);
  if (machine.cluster && !cluster) throw new Error(`missing Slurm cluster ${machine.cluster}`);
  const named = (path: string) => path.replaceAll("{user}", own.username);
  const [ownDir] = /^.*?\{user\}[^/]*/.exec(workDir) ?? [];
  return {
    host, port, user: own.username, workDir: named(workDir), keyPath: keys.path(user), jumpHost,
    ...(cluster && { transfer: {
      cluster: cluster.name, registration: cluster.registration, owner: userKey(user), limit: cluster.transferLimit,
      host: (cluster.transfer ?? cluster).host, port: (cluster.transfer ?? cluster).port,
    } }),
    slurm: { ...slurm, account: own.account, maxMinutes: size?.maxMinutes, ...(ownDir && { ownDir: named(ownDir) }) },
  };
}

/** The machine that has a task's files; or, as text, why there are none to be had. */
export function filesOn(store: Store, task: Pick<Task, "machine" | "state">, job: Pick<Job, "user">): Machine | string {
  // A pending task's machine is the one in whose queue it waits.
  const machine = task.machine && task.state !== "pending" ? store.getMachine(task.machine) : undefined;
  if (!machine) return "the task has no files: it has not started, or its machine was removed";
  if (machine.slurm && !store.getSlurmAccount(job.user, accountKey(machine))) {
    return "the task's files are in an account on the cluster that its owner has disconnected from Slaim";
  }
  return machine;
}
