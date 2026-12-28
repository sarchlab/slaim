import { expect, test } from "vitest";
import { jobTitle, pageWithin, sizeRange } from "./format.ts";

test("pageWithin keeps to the pages that exist", () => {
  expect(pageWithin(2, 101, 100)).toBe(2);
  expect(pageWithin(2, 99, 100)).toBe(1); // the list became shorter
  expect(pageWithin(5, 250, 100)).toBe(3);
  expect(pageWithin(1, 0, 100)).toBe(1);
  expect(pageWithin(0, 50, 100)).toBe(1);
});

test("a job is called by its name, and by how its intent begins only if it has none", () => {
  expect(jobTitle("cache sweep", "Please give this job the highest priority.")).toBe("cache sweep");
  expect(jobTitle(" ", " urgent,\n paper deadline ")).toBe("urgent, paper deadline");
  expect(jobTitle("", "x".repeat(80))).toBe("x".repeat(80));
  expect(jobTitle("", `${"x".repeat(79)} and more`)).toBe(`${"x".repeat(79)}…`);
  expect(jobTitle("", "😀".repeat(81))).toBe(`${"😀".repeat(80)}…`);
  expect(jobTitle("", "")).toBe("");
});

test("a range of sizes has the unit once if it can, and is one value where nothing differs", () => {
  expect(sizeRange({ min: 3174, max: 4096 })).toBe("3.1–4.0 GB");
  expect(sizeRange({ min: 512, max: 2048 })).toBe("512 MB–2.0 GB");
  expect(sizeRange({ min: 4096, max: 4096 })).toBe("4.0 GB");
  expect(sizeRange({ min: 4095, max: 4096 })).toBe("4.0 GB");
});
