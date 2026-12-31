import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { setToken } from "../api/client.ts";
import type { User } from "../api/types.ts";
import { renderApp } from "../test/render.tsx";
import { AddUser } from "./AddUser.tsx";

const OCTOCAT = { login: "octocat", avatar_url: "https://avatars.test/1", html_url: "https://github.com/octocat", type: "User", name: "The Octocat", company: "@github", location: "San Francisco" };
const OTHER = { ...OCTOCAT, login: "octocatblain", name: null, company: null, location: null };
const ORG = { ...OCTOCAT, login: "octo-org", type: "Organization" };

const box = () => screen.getByRole<HTMLInputElement>("combobox", { name: "GitHub username" });
const button = () => screen.getByRole<HTMLButtonElement>("button", { name: "Add user" });

/** The form, with a GitHub that has the three above, or that answers everything with `status`. */
function open({ users = [], status }: { users?: User[]; status?: number } = {}) {
  const asked: { url: URL; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    asked.push({ url, init });
    const answer = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: status ?? code });
    const typed = url.searchParams.get("q")?.split(" ")[0];
    if (typed) return answer({ items: [OCTOCAT, OTHER].filter((u) => u.login.includes(typed)) });
    const user = [OCTOCAT, OTHER, ORG].find((u) => url.pathname === `/users/${u.login}` || url.pathname.toLowerCase() === `/users/${u.login}`);
    return user ? answer(user) : answer({ message: "Not Found" }, 404);
  });
  setToken("secret");
  const added: string[] = [];
  renderApp(<AddUser users={users} onAdd={(login, done) => (added.push(login), done())} />);
  return { asked, added, searches: () => asked.filter((a) => a.url.pathname === "/search/users") };
}

test("GitHub's users are offered while one types, and who was chosen is shown before they are added", async () => {
  const { asked, added, searches } = open();
  expect(button().disabled).toBe(true);
  await userEvent.type(box(), "octoc");
  expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["octocat", "octocatblain"]);
  expect(searches().map((s) => s.url.searchParams.get("q"))).toEqual(["octoc in:login type:user"]); // not one for each key
  expect(await screen.findByText("GitHub has no user of this name.")).toBeTruthy();
  expect(button().disabled).toBe(true);

  await userEvent.click(screen.getByRole("option", { name: "octocat" }));
  expect(await screen.findByText("The Octocat")).toBeTruthy();
  expect(screen.getByText(/@github/).textContent).toBe("octocat, @github, San Francisco");
  expect(screen.getByRole("link", { name: "octocat" }).getAttribute("href")).toBe("https://github.com/octocat");
  await userEvent.click(button());
  expect(added).toEqual(["octocat"]);
  expect(box().value).toBe("");
  expect(screen.queryByText("The Octocat")).toBeNull();

  // GitHub learns nothing about Slaim: neither the token nor the address.
  expect(asked.every(({ url, init }) => url.host === "api.github.com" && init.referrerPolicy === "no-referrer")).toBe(true);
  expect(JSON.stringify(asked.map((a) => a.init.headers))).not.toMatch(/authorization|secret/i);
});

test("a name typed in full is looked up as well, and Enter adds nobody who is not shown yet", async () => {
  const { added } = open();
  await userEvent.type(box(), "OctoCat{Enter}");
  expect(added).toEqual([]);
  expect(await screen.findByText("The Octocat")).toBeTruthy();
  await userEvent.type(box(), "{Enter}");
  expect(added).toEqual(["octocat"]); // as GitHub writes it
});

test("who has no name on GitHub is shown by their username", async () => {
  open();
  await userEvent.type(box(), "octocatblain");
  await waitFor(() => expect(button().disabled).toBe(false));
  expect(screen.getByRole("status").textContent).toBe("octocatblain");
});

test.each([
  ["nobody-here", /^GitHub has no user of this name\.$/],
  ["octo-org", /^On GitHub this is an organization/],
  ["no_name", /^A GitHub username has only letters, digits and hyphens\.$/],
  ["Octocat", /^Octocat is a user already\.$/],
])("%s cannot be added, and the form says why", async (name, why) => {
  const { added } = open({ users: [{ login: "octocat", isAdmin: false, createdAt: 1 }] });
  await userEvent.type(box(), name);
  expect(await screen.findByText(why)).toBeTruthy();
  await userEvent.type(box(), "{Enter}");
  expect(button().disabled).toBe(true);
  expect(added).toEqual([]);
});

test("when GitHub does not answer, the name can be added as typed", async () => {
  const { added } = open({ status: 403 });
  await userEvent.type(box(), "octocat");
  expect(await screen.findByText("Who this is could not be looked up (GitHub answered 403). The name can be added as typed.")).toBeTruthy();
  await userEvent.click(button());
  expect(added).toEqual(["octocat"]);
});
