/** Requests to addresses that users give: they lead to the internet, and not into the network that the head is in. */
import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, buildConnector, request, type Dispatcher } from "undici";

const own4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3], // multicast, reserved and broadcast
] as const) own4.addSubnet(net, prefix, "ipv4");

const own6 = new BlockList();
for (const [net, prefix] of [
  // All but 2000::/3, from which public addresses are given out: so an IPv4 address in the form of an IPv6 one is none.
  ["::", 3], ["4000::", 2], ["8000::", 1],
  // For special uses, among them tunnels that lead to an IPv4 address.
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) own6.addSubnet(net, prefix, "ipv6");

/** Whether an IP address is not a public one: it is this computer, one in a private network, or nobody's. */
export const isOwnNetwork = (address: string): boolean => (isIP(address) === 4 ? own4.check(address, "ipv4") : own6.check(address, "ipv6"));

const notPublic = (host: string) => new Error(`${host} has no public address: Slaim does not go into its own network for a user`);

/** Finds the addresses of a name, and fails if one of them is not public: what is checked here is what is connected to. */
const publicLookup: LookupFunction = (host, options, callback) =>
  lookup(host, { ...options, all: true }, (error, found) => {
    const [first] = found ?? [];
    if (error || !first) callback(error ?? notPublic(host), []);
    else if (found.some((f) => isOwnNetwork(f.address))) callback(notPublic(host), []);
    else if (options.all) callback(null, found);
    else callback(null, first.address, first.family);
  });

/** A connection that takes this long to come about does not. */
const CONNECT_MS = 10_000;
/** For so long an answer may stand still. */
const STILL_MS = 60_000;
const MAX_REDIRECTS = 5;

/** What an error says, on one line. */
export const reasonOf = (e: unknown): string => {
  const { message, code } = e as NodeJS.ErrnoException;
  return (message || code || String(e)).replace(/\s+/g, " ").trim();
};

type Headers = Record<string, string>;
export type Answer = Dispatcher.ResponseData;

export class Outside {
  /** Whether addresses in the head's own network, and `http`, are allowed too: for tests, and to try a service on one's own computer. */
  private anywhere: boolean;
  private agent: Agent;

  constructor(anywhere: boolean) {
    this.anywhere = anywhere;
    const connect = buildConnector({ timeout: CONNECT_MS, allowH2: false, ...(!anywhere && { lookup: publicLookup }) });
    this.agent = new Agent({
      headersTimeout: STILL_MS,
      bodyTimeout: STILL_MS,
      connect: (options, callback) => {
        // An address in place of a name is not looked up.
        const host = options.hostname.replace(/^\[|\]$/g, "");
        if (!anywhere && isIP(host) && isOwnNetwork(host)) callback(notPublic(host), null);
        else connect(options, callback);
      },
    });
  }

  /** Throws, with the reason, if the head does not go to this address, as far as its text tells. */
  url(text: string, base?: URL): URL {
    if (!URL.canParse(text, base)) throw new Error("not a full address");
    const url = new URL(text, base);
    if (url.protocol !== "https:" && !(this.anywhere && url.protocol === "http:")) throw new Error("the address must begin with https://");
    if (url.username || url.password) throw new Error("the address must not have a username or password in it");
    return url;
  }

  /** Sends a request and gives the answer as it comes, whatever it is; a redirect is an answer like any other. */
  send(url: URL, options: { method: "GET" | "POST"; headers: Headers; body?: string; signal: AbortSignal }): Promise<Answer> {
    return request(url, { ...options, dispatcher: this.agent });
  }

  /** Asks for a file, and goes where redirects lead. `headers` tells for each address on the way what is sent there. */
  async get(url: URL, headers: (url: URL) => Headers, signal: AbortSignal): Promise<Answer> {
    for (let redirects = 0; ; redirects++) {
      const answer = await this.send(url, { method: "GET", headers: headers(url), signal });
      const to = answer.headers.location;
      if (![301, 302, 303, 307, 308].includes(answer.statusCode) || typeof to !== "string") return answer;
      await answer.body.dump();
      if (redirects === MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects`);
      url = this.url(to, url);
    }
  }

  /** Breaks off what is under way. */
  async close(): Promise<void> {
    await this.agent.destroy();
  }
}
