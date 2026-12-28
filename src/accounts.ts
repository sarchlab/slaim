import type { Machine, Store } from "./db.ts";
import { addressKey, type Target } from "./executor/types.ts";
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
  const own = store.getSlurmAccount(user, addressKey(machine));
  if (!own) throw new Error(`${user} has connected no account at ${addressKey(machine)}`);
  const { host, port, workDir, slurm: { size, jumpHost, ...slurm } } = machine;
  const named = (path: string) => path.replaceAll("{user}", own.username);
  const [ownDir] = /^.*?\{user\}[^/]*/.exec(workDir) ?? [];
  return {
    host, port, user: own.username, workDir: named(workDir), keyPath: keys.path(user), jumpHost,
    slurm: { ...slurm, account: own.account, maxMinutes: size?.maxMinutes, ...(ownDir && { ownDir: named(ownDir) }) },
  };
}
