import { join } from "node:path";
import type { Readable } from "node:stream";
import { SshExecutor, type SshOptions } from "../src/executor/ssh.ts";
import type { Target } from "../src/executor/types.ts";
import { tempDir } from "./helpers.ts";

/**
 * Runs the worker scripts with the local `sh` instead of over SSH, in a
 * temporary home directory. This exercises the scripts on the OS the tests
 * run on (the Docker integration tests cover only Linux). Like sshd, it
 * gives every command its own session and process group, and to a shell to
 * take apart.
 */
export class LocalExecutor extends SshExecutor {
  home = tempDir();
  constructor(options: Partial<SshOptions> = {}) {
    super({ keyPath: "/dev/null", hostKeysDir: "/dev/null", ...options });
  }
  /** Runs in place of every command, if set. */
  instead: string | null = null;
  /** Set while there is no command line to run, as when the host key on record cannot be read. */
  failure: Error | null = null;
  protected override argv(_target: Target, _sshArgs: string[] = [], command = "sh"): string[] {
    if (this.failure) throw this.failure;
    return ["perl", "-MPOSIX", "-e", "setsid(); exec @ARGV", "env", `HOME=${this.home}`, "sh", "-c", this.instead ?? command];
  }
  /** Streams the output of an arbitrary script, as the file downloads do. */
  streamOf(target: Target, script: string): Promise<Readable> {
    return this.stream(target, script);
  }
  dir(runDir: string): string {
    return join(this.home, "slaim", runDir);
  }
}
