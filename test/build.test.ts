/** What the web app's footer says of the version (web/build.ts), in real checkouts. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { buildOf } from "../web/build.ts";

let root: string;
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), "slaim-build-"))));
afterEach(() => rmSync(root, { recursive: true, force: true }));

const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=a", "-c", "user.email=a@example.com", "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", ...args], { encoding: "utf8" }).trim();
const commit = () => (git("commit", "--quiet", "--allow-empty", "--message", "x"), git("rev-parse", "HEAD"));
const RELEASE = { label: "v1.2.3", href: "https://github.com/sarchlab/slaim/releases/tag/v1.2.3" };

test("the released commit is called by its version, any other by the version and the commit", () => {
  git("init", "--quiet");
  commit();
  git("tag", "--annotate", "--message", "x", "v1.2.3");
  expect(buildOf(root, "1.2.3")).toEqual(RELEASE);
  const later = commit();
  expect(buildOf(root, "1.2.3")).toEqual({ label: `v1.2.3+${later.slice(0, 7)}`, href: `https://github.com/sarchlab/slaim/commit/${later}` });
  // The next version before it is released, also if something else has its name.
  git("branch", "v1.3.0");
  expect(buildOf(root, "1.3.0").label).toBe(`v1.3.0+${later.slice(0, 7)}`);
  // A tag that is no annotated one will do too.
  git("tag", "v1.3.0");
  expect(buildOf(root, "1.3.0").label).toBe("v1.3.0");
});

test("without a checkout only the version is known, also within one of something else", () => {
  expect(buildOf(root, "1.2.3")).toEqual({ ...RELEASE, href: null });
  git("init", "--quiet");
  expect(buildOf(root, "1.2.3")).toEqual({ ...RELEASE, href: null }); // no commit yet
  commit();
  const unpacked = join(root, "slaim-1.2.3");
  mkdirSync(unpacked);
  expect(buildOf(unpacked, "1.2.3")).toEqual({ ...RELEASE, href: null });
});
