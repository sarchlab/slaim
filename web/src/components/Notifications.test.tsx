import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import type { Notifications as View } from "../api/types.ts";
import { json, serveMachines } from "../test/machines.ts";
import { renderApp } from "../test/render.tsx";
import { Notifications } from "./Notifications.tsx";

const WEBHOOK = "/api/notifications/webhook";
const MAIL = "/api/notifications/mail";
const URL = "https://example.com/slaim";
const hook = (over: Partial<NonNullable<View["webhook"]>> = {}) => ({ url: URL, deliveredAt: null, error: null, waiting: 0, ...over });
const mail = (over: Partial<NonNullable<View["mail"]>> = {}) => ({ address: null, asked: null, error: null, ...over });
const part = async (name: string) => within(await screen.findByRole("region", { name }));
const button = (name: string) => screen.findByRole("button", { name });

/** A head that answers with what `view` is at the time. */
function serve(view: View, routes: Record<string, () => Response> = {}) {
  const now = { view };
  return { now, writes: serveMachines([], { "GET /api/notifications": () => json(now.view), ...routes }) };
}

test("a user sets a webhook, sees its secret once, and no word of mail while there is no server for it", async () => {
  let taken = false;
  const { now, writes } = serve({ webhook: null, mail: null }, {
    [`PUT ${WEBHOOK}`]: () => (taken ? json({ ...(now.view = { webhook: hook(), mail: null }), secret: "whsec_abc" }) : json({ error: "url: the address must begin with https://" }, 400)),
  });
  renderApp(<Notifications />);
  await userEvent.type(await screen.findByLabelText("Address"), URL);
  expect(screen.queryByText("Mail")).toBeNull();
  expect(screen.getByRole("link", { name: "what it sends" }).getAttribute("href")).toBe("/notifications.md");
  await userEvent.click(await button("Save"));
  expect(await screen.findByText("url: the address must begin with https://")).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>("Address").value).toBe(URL);
  taken = true;
  await userEvent.click(await button("Save"));
  expect(await screen.findByText("whsec_abc")).toBeTruthy();
  expect(await screen.findByText("not called yet")).toBeTruthy();
  expect(screen.queryByLabelText("Address")).toBeNull();
  expect(writes.at(-1)).toEqual({ path: `PUT ${WEBHOOK}`, body: { url: URL } });
  await userEvent.click(await button("Dismiss"));
  expect(screen.queryByText("whsec_abc")).toBeNull();
});

test("what is wrong with a webhook is shown, and it can be tested, changed and removed", async () => {
  const { now, writes } = serve({ webhook: hook({ error: "it answered 500", waiting: 3 }), mail: null }, {
    [`POST ${WEBHOOK}/test`]: () => ((now.view = { webhook: hook({ deliveredAt: Date.now() }), mail: null }), json({ ok: true })),
    [`DELETE ${WEBHOOK}`]: () => json((now.view = { webhook: null, mail: null })),
  });
  renderApp(<Notifications />);
  expect(await screen.findByText("does not work")).toBeTruthy();
  expect(screen.getByText("it answered 500")).toBeTruthy();
  expect(screen.getByText("3 waiting")).toBeTruthy();
  await userEvent.click(await button("Send a test"));
  expect(await screen.findByText("The webhook took the test")).toBeTruthy();
  expect(await screen.findByText("works")).toBeTruthy();
  await userEvent.click(await button("Change webhook"));
  expect(screen.getByLabelText("Address")).toBeTruthy();
  await userEvent.click(await button("Cancel"));
  await userEvent.click(await button("Remove webhook"));
  expect(await screen.findByLabelText("Address")).toBeTruthy();
  expect(writes.map((w) => w.path)).toEqual([`POST ${WEBHOOK}/test`, `DELETE ${WEBHOOK}`]);
});

test("a user gives a mail address, and is told to open the link; then mail goes there", async () => {
  const { now, writes } = serve({ webhook: null, mail: mail() }, {
    [`PUT ${MAIL}`]: () => json((now.view = { webhook: null, mail: mail({ asked: "me@example.com" }) })),
  });
  const { queryClient } = renderApp(<Notifications />);
  await userEvent.type((await part("Mail")).getByLabelText("Mail address"), " me@example.com");
  await userEvent.click(await button("Send link"));
  expect(await screen.findByText("Open the link that was sent to me@example.com")).toBeTruthy();
  expect(screen.queryByLabelText("Mail address")).toBeNull();
  expect(writes).toEqual([{ path: `PUT ${MAIL}`, body: { address: "me@example.com" } }]);
  now.view = { webhook: null, mail: mail({ address: "me@example.com" }) };
  await queryClient.invalidateQueries();
  expect(await (await part("Mail")).findByText("on")).toBeTruthy();
  now.view = { webhook: null, mail: mail({ address: "me@example.com", error: "550 no such mailbox", asked: "you@example.com" }) };
  await queryClient.invalidateQueries();
  expect(await screen.findByText("550 no such mailbox")).toBeTruthy();
  expect(screen.getByText(/Until then mail goes to me@example.com/)).toBeTruthy();
});

test("the link in a mail confirms the address, once, and leaves the page's address without its code", async () => {
  const { now, writes } = serve({ webhook: null, mail: mail({ asked: "me@example.com" }) }, {
    [`POST ${MAIL}/confirm`]: () => json((now.view = { webhook: null, mail: mail({ address: "me@example.com" }) })),
  });
  const { address } = renderApp(<Notifications />, "/account?confirm=slaim_mail_1");
  expect(await screen.findByText("Mail goes to me@example.com from now on")).toBeTruthy();
  await waitFor(() => expect(address()).toBe("/account"));
  expect(await screen.findByText("on")).toBeTruthy();
  expect(writes).toEqual([{ path: `POST ${MAIL}/confirm`, body: { code: "slaim_mail_1" } }]);
});

test("a link that is not valid is told as such", async () => {
  serve({ webhook: null, mail: mail() }, { [`POST ${MAIL}/confirm`]: () => json({ error: "this link is not valid for you" }, 409) });
  renderApp(<Notifications />, "/account?confirm=old");
  expect(await screen.findByText("Your mail address is not confirmed")).toBeTruthy();
  expect(screen.getByText("this link is not valid for you")).toBeTruthy();
});
