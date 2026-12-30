import { execFileSync } from "node:child_process";
import { join } from "node:path";

const REPOSITORY = "https://github.com/sarchlab/slaim";

/** What a build is called, and where one can read on; null: nowhere. */
interface Build {
  label: string;
  href: string | null;
}

/**
 * What is built from the checkout in `root`: the release `version`, or that
 * version plus the commit, if it is not the released one. Without a checkout,
 * e.g. from a tarball, only the version is known.
 */
export function buildOf(root: string, version: string): Build {
  // The directory is named so that git does not look for one further up, which would be of something else.
  const commitOf = (name: string): string | null => {
    try {
      return execFileSync("git", ["--git-dir", join(root, ".git"), "rev-parse", "--verify", "--quiet", `${name}^{commit}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  const release = `v${version}`;
  const commit = commitOf("HEAD");
  if (commit === null) return { label: release, href: null };
  if (commit === commitOf(`refs/tags/${release}`)) return { label: release, href: `${REPOSITORY}/releases/tag/${release}` };
  return { label: `${release}+${commit.slice(0, 7)}`, href: `${REPOSITORY}/commit/${commit}` };
}
