import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { userKey } from "./db.ts";

interface KeyPair {
  keyPath: string;
  publicKey: string;
}

/** The key pair at this path, made if there is none. ssh-keygen lets only its owner read the private half. */
function ensureKey(keyPath: string, comment: string): KeyPair {
  if (!existsSync(keyPath)) {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", keyPath]);
  }
  return { keyPath, publicKey: readFileSync(`${keyPath}.pub`, "utf8").trim() };
}

/** The head's SSH key pair, generated in the data directory on first start. */
export const ensureHeadKey = (dataDir: string): KeyPair => ensureKey(join(dataDir, "id_ed25519"), "slaim-head");

/**
 * The key pairs with which the head logs in to users' own accounts on Slurm
 * clusters, one for each user who has connected any. That a user's key opens
 * an account shows that the account is theirs, so no two may share one.
 */
export class UserKeys {
  private dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "user_keys");
  }

  /** Whether or not there is a key yet. */
  path(login: string): string {
    return join(this.dir, userKey(login), "id_ed25519");
  }

  /** Made when it is first asked for. */
  ensure(login: string): KeyPair {
    const keyPath = this.path(login);
    mkdirSync(join(this.dir, userKey(login)), { recursive: true, mode: 0o700 });
    return ensureKey(keyPath, `slaim:${login}`);
  }

  /** Null if the user has none. */
  publicKey(login: string): string | null {
    return existsSync(this.path(login)) ? this.ensure(login).publicKey : null;
  }

  delete(login: string): void {
    rmSync(join(this.dir, userKey(login)), { recursive: true, force: true });
  }
}
