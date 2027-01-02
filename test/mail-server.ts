import { createServer, type AddressInfo, type Socket } from "node:net";

export interface ReceivedMail {
  from: string;
  to: string;
  subject: string;
  text: string;
}

const unfold = (header: string) => header.replace(/\r\n[ \t]+/g, " ");
/** Encoded words (RFC 2047), as in a subject that is not ASCII. */
const decodeWords = (text: string) =>
  text.replace(/=\?utf-8\?(q|b)\?(.*?)\?=\s*/gi, (_, kind: string, word: string) => (kind.toLowerCase() === "b" ? Buffer.from(word, "base64").toString() : quoted(word.replaceAll("_", " "))));
const quoted = (text: string) => Buffer.from(text.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), "latin1").toString();

/** A mail server that keeps what it is given. It speaks no TLS. `refuse` may answer in place of the usual: to a command, by its first words. */
export async function startMailServer() {
  const server = {
    port: 0,
    mails: [] as ReceivedMail[],
    /** Everything that clients said but for the mails' text. */
    said: [] as string[],
    refuse: {} as Record<string, string>,
    close: () => {},
  };
  const sockets = new Set<Socket>();
  const listener = createServer((socket) => {
    sockets.add(socket.on("close", () => sockets.delete(socket)).on("error", () => {}));
    let input = "";
    let mail: { from: string; to: string } | null = null;
    let inData = false;
    const answer = (line: string) => socket.write(`${line}\r\n`);
    const command = (line: string) => {
      server.said.push(line);
      const refusal = Object.entries(server.refuse).find(([start]) => line.startsWith(start))?.[1];
      if (refusal) return answer(refusal);
      const address = /<(.*)>/.exec(line)?.[1] ?? "";
      if (line.startsWith("EHLO")) answer("250-test\r\n250 AUTH PLAIN LOGIN");
      else if (line.startsWith("MAIL FROM")) (mail = { from: address, to: "" }, answer("250 ok"));
      else if (line.startsWith("RCPT TO")) (mail!.to = address, answer("250 ok"));
      else if (line === "DATA") (inData = true, answer("354 go on"));
      else if (line === "QUIT") (answer("221 bye"), socket.end());
      else answer(line === "RSET" ? "250 ok" : "502 no such command");
    };
    const data = (raw: string) => {
      const end = raw.indexOf("\r\n\r\n");
      const head = `\r\n${unfold(raw.slice(0, end))}`;
      const field = (name: string) => new RegExp(`\r\n${name}: (.*)`, "i").exec(head)?.[1] ?? "";
      const body = raw.slice(end + 4);
      const encoding = field("content-transfer-encoding");
      const text = encoding === "base64" ? Buffer.from(body, "base64").toString() : encoding === "quoted-printable" ? quoted(body) : body;
      server.mails.push({ ...mail!, subject: decodeWords(field("subject")), text: text.replaceAll("\r\n", "\n").trim() });
    };
    answer("220 test");
    socket.on("data", (chunk) => {
      input += chunk.toString("latin1");
      for (;;) {
        const mark = inData ? "\r\n.\r\n" : "\r\n";
        const end = input.indexOf(mark);
        if (end < 0) return;
        const part = input.slice(0, end);
        input = input.slice(end + mark.length);
        if (inData) (data(part), (inData = false), answer("250 taken"));
        else command(part);
      }
    });
  });
  await new Promise<void>((ready) => listener.listen(0, "127.0.0.1", ready));
  server.port = (listener.address() as AddressInfo).port;
  server.close = () => (sockets.forEach((s) => s.destroy()), void listener.close());
  return server;
}
