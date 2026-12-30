import { screen, within } from "@testing-library/react";
import { expect, test } from "vitest";
import { serveMachines, user } from "./test/machines.ts";
import { renderApp } from "./test/render.tsx";
import { Shell } from "./Shell.tsx";

test("every page ends with whose project it is, where to read on, and the version that runs", () => {
  serveMachines([]);
  renderApp(<Shell me={user(false)} onLogout={() => {}}>A short page</Shell>, "/account");
  const footer = within(screen.getByRole("contentinfo"));
  expect(footer.getByText(/^A project of/)).toBeTruthy();
  expect(footer.getByRole("img", { name: "HUSCARL" })).toBeTruthy();
  const links = footer.getAllByRole("link").slice(1).map((a) => [a.textContent, a.getAttribute("href")]);
  // The version is that of vitest.config.ts; how a build gets it is in test/build.test.ts.
  expect(links).toEqual([
    ["Documentation", "https://sarchlab.github.io/slaim/"],
    ["GitHub", "https://github.com/sarchlab/slaim"],
    ["v1.2.3", "https://github.com/sarchlab/slaim/releases/tag/v1.2.3"],
  ]);
});
