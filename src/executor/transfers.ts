import { randomUUID } from "node:crypto";
import { taskRoot } from "./scripts.ts";
import { beforeReading } from "./slurm.ts";
import type { Target } from "./types.ts";

/**
 * Prove visibility in both directions under the submitting account. A successful
 * login and identical path strings are insufficient, even for relative homes.
 * Exercise both mount points: tasks live under users, uploads under cache.
 * The transfer endpoint needs file tools only, never a Slurm environment.
 */
export function transferCheck({ workDir, slurm }: Target) {
  const marker = `.slaim-check-${randomUUID()}`;
  const token = randomUUID();
  const begin = `set -eu
${beforeReading(workDir, slurm!)}cd ${taskRoot(workDir)}
umask 077`;
  return {
    write: `${begin}
mkdir -m 700 users/${marker}
echo ${token} > users/${marker}/request`,
    respond: `${begin}
for tool in cat mkdir chmod mv rm wc tr find head tar gzip; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
command -v sha256sum >/dev/null || command -v shasum >/dev/null || { echo 'missing sha256sum or shasum' >&2; exit 1; }
[ -O users/${marker} ] && [ "$(cat users/${marker}/request)" = ${token} ] || { echo 'cannot see files from the login node' >&2; exit 1; }
tar -czf /dev/null --exclude ./.slaim users/${marker}/request
mkdir -m 700 cache/${marker}
cat users/${marker}/request > cache/${marker}/part
chmod 700 cache/${marker}/part
mv cache/${marker}/part cache/${marker}/reply`,
    verify: `${begin}
[ -O cache/${marker} ] && [ "$(cat cache/${marker}/reply)" = ${token} ] || { echo 'login node cannot see the uploaded file' >&2; exit 1; }`,
    clearRequest: `${begin}
rm -f users/${marker}/request
rmdir users/${marker}`,
    clearReply: `${begin}
if [ -d cache/${marker} ]; then
  rm -f cache/${marker}/part cache/${marker}/reply
  rmdir cache/${marker}
fi`,
  };
}
