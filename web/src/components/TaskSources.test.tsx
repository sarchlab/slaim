import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import type { TaskSource } from "../api/types.ts";
import { json, serveMachines } from "../test/machines.ts";
import { renderApp } from "../test/render.tsx";
import { TaskSources } from "./TaskSources.tsx";

const source = (over: Partial<TaskSource> = {}): TaskSource => ({
  id: 1, name: "Pool", url: "https://example.com/slaim", tokenHint: "****3456", paused: false, contactAt: Date.now(), errors: {}, createdAt: 1,
  runs: { waiting: 10, running: 1200, ended: 0 }, ...over,
});
const button = (name: string) => screen.findByRole("button", { name });

test("a user adds a source, and reads why the service was not taken", async () => {
  let sources: TaskSource[] = [];
  let answered!: () => void;
  let answer: () => Response | Promise<Response> = () => new Promise((done) => (answered = () => done(json({ error: "the service does not work as a task source: it answered 401" }, 400))));
  const writes = serveMachines([], { "GET /api/sources": () => json(sources), "POST /api/sources": () => answer() });
  renderApp(<TaskSources />);
  await userEvent.click(await button("Add source"));
  expect(screen.getByRole("link", { name: "how to write one" }).getAttribute("href")).toBe("/task-sources.md");
  const add = await button("Add");
  await userEvent.type(screen.getByLabelText("Name"), "Pool");
  await userEvent.type(screen.getByLabelText("Base address"), "https://example.com/slaim");
  expect(add).toHaveProperty("disabled", true);
  await userEvent.type(screen.getByLabelText("Token"), "secret-123456");
  await userEvent.click(add);
  // It is being added: closing the form would not undo that.
  expect(await button("Cancel")).toHaveProperty("disabled", true);
  answered();
  expect(await screen.findByText("the service does not work as a task source: it answered 401")).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>("Token").value).toBe("secret-123456");

  answer = () => json((sources = [source()])[0], 201);
  await userEvent.click(add);
  expect(await screen.findByText("10 waiting, 1,200 running.", { exact: false })).toBeTruthy();
  expect(screen.getByText("https://example.com/slaim, with the token ****3456")).toBeTruthy();
  expect(screen.queryByLabelText("Token")).toBeNull();
  expect(writes.at(-1)).toEqual({ path: "POST /api/sources", body: { name: "Pool", url: "https://example.com/slaim", token: "secret-123456" } });
});

test("what is wrong with a source is shown, by the call that failed, and checked again", async () => {
  let now = source({ errors: { claim: "it answered 503", report: "run 7: it answered 400" }, runs: { waiting: 0, running: 0, ended: 3 } });
  serveMachines([], { "GET /api/sources": () => json([now]), "POST /api/sources/1/check": () => json((now = source())) });
  renderApp(<TaskSources />);
  expect(await screen.findByText("does not work")).toBeTruthy();
  expect(screen.getByText("claim").parentElement!.textContent).toBe("claim: it answered 503");
  expect(screen.getByText("report").parentElement!.textContent).toBe("report: run 7: it answered 400");
  expect(screen.getByText("3 ended and not reported yet", { exact: false })).toBeTruthy();
  await userEvent.click(await button("Check Pool now"));
  expect(await screen.findByText("“Pool” answers as it should")).toBeTruthy();
  expect(await screen.findByText("works")).toBeTruthy();
});

test.each<[string, TaskSource["errors"], TaskSource["errors"], string]>([
  ["fails, though all was well before", {}, { renew: "it answered 401" }, "“Pool” does not work: see why below"],
  ["goes well, though an older error is not mended yet", { claim: "it answered 503" }, { claim: "it answered 503" }, "“Pool” answers: Slaim now tries again what had failed"],
])("a check that %s is told as such", async (_, before, after, told) => {
  let now = source({ errors: before });
  serveMachines([], { "GET /api/sources": () => json([now]), "POST /api/sources/1/check": () => json((now = source({ errors: after }))) });
  renderApp(<TaskSources />);
  await userEvent.click(await button("Check Pool now"));
  expect(await screen.findByText(told)).toBeTruthy();
  expect(await screen.findByText("does not work")).toBeTruthy();
});

test("a source is paused, renamed without its token, and removed after a warning", async () => {
  let now = [source()];
  const writes = serveMachines([], {
    "GET /api/sources": () => json(now),
    "PUT /api/sources/1": () => json((now = [source({ paused: true })])[0]),
    "DELETE /api/sources/1": () => (now = [], json({ ok: true })),
  });
  renderApp(<TaskSources />);
  await userEvent.click(await button("Pause Pool"));
  expect(await screen.findByText("paused")).toBeTruthy();
  expect(await button("Resume Pool")).toBeTruthy();

  await userEvent.click(await button("Edit Pool"));
  const form = within(screen.getByRole("form", { name: "Edit Pool" }));
  expect(form.queryByLabelText("Base address")).toBeNull();
  await userEvent.type(form.getByLabelText("Name"), " 2");
  await userEvent.click(form.getByRole("button", { name: "Save" }));

  await userEvent.click(await button("Remove Pool"));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/not finished is cancelled, and what has ended and is not reported yet is never reported\..* pause it first, and remove it once no run waits/)).toBeTruthy();
  await userEvent.click(dialog.getByRole("button", { name: "Remove" }));
  expect(await screen.findByText("“Pool” removed")).toBeTruthy();
  expect(writes).toEqual([
    { path: "PUT /api/sources/1", body: { paused: true } },
    { path: "PUT /api/sources/1", body: { name: "Pool 2" } },
    { path: "DELETE /api/sources/1", body: undefined },
  ]);
});
