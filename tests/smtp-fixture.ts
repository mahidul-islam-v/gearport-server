import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import type { TestContext } from "node:test";

type Response =
  | "accept"
  | "retry"
  | "reject"
  | "badSequence"
  | "closing"
  | "dropAfterData"
  | "partialReply";

export async function smtpFixture(
  context: TestContext,
  respond: (recipient: string, attempt: number) => Response = () => "accept",
  options?: {
    disconnectBeforeGreeting?: boolean;
    startTlsUnavailable?: boolean;
  },
) {
  const sockets = new Set<Socket>();
  const connections = { count: 0, bytesReceived: 0 };
  const commands = { startTls: 0, mailFrom: 0 };
  const messages: { recipient: string; body: string; response: Response }[] =
    [];
  const server = createServer((socket) => {
    connections.count += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer | string) => {
      connections.bytesReceived += Buffer.byteLength(chunk);
    });
    if (options?.disconnectBeforeGreeting) {
      socket.end();
      return;
    }
    socket.setEncoding("utf8");
    socket.write("220 fixture.test ESMTP\r\n");
    let buffer = "";
    let recipient = "";
    let data: string[] | undefined;

    function lineReceived(line: string) {
      if (data) {
        if (line !== ".") {
          data.push(line);
          return;
        }
        const attempt =
          1 +
          messages.filter((message) => message.recipient === recipient).length;
        const response = respond(recipient, attempt);
        messages.push({ recipient, body: data.join("\r\n"), response });
        data = undefined;
        if (response === "dropAfterData") socket.destroy();
        if (response === "partialReply") socket.end("451 Truncated reply");
        if (response === "retry") socket.write("451 Retry later\r\n");
        if (response === "reject") socket.write("550 Message refused\r\n");
        if (response === "badSequence")
          socket.write("503 Bad sequence of commands\r\n");
        if (response === "closing") socket.end("221 Closing connection\r\n");
        if (response === "accept") socket.write("250 Queued\r\n");
      } else if (line.startsWith("EHLO ") && options?.startTlsUnavailable) {
        socket.write("250-fixture.test\r\n250 STARTTLS\r\n");
      } else if (line === "STARTTLS" && options?.startTlsUnavailable) {
        commands.startTls += 1;
        socket.write("454 TLS temporarily unavailable\r\n");
      } else if (/^(?:EHLO |HELO |MAIL FROM:)/.test(line)) {
        if (line.startsWith("MAIL FROM:")) commands.mailFrom += 1;
        socket.write("250 OK\r\n");
      } else if (line.startsWith("RCPT TO:")) {
        const match = /^RCPT TO:<([^>]+)>$/.exec(line);
        if (!match?.[1] || recipient) {
          socket.write("550 Expected one recipient\r\n");
          return;
        }
        recipient = match[1];
        socket.write("250 OK\r\n");
      } else if (line === "DATA") {
        data = [];
        socket.write("354 Enter message\r\n");
      } else if (line === "QUIT") {
        socket.end("221 Bye\r\n");
      } else {
        socket.write("500 Unsupported fixture command\r\n");
      }
    }

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let end = buffer.indexOf("\r\n");
      while (end >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        lineReceived(line);
        end = buffer.indexOf("\r\n");
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  return {
    commands,
    connections,
    messages,
    environment: {
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: String(address.port),
      SMTP_SECURITY: "none",
      SMTP_FROM: "gearport@fixture.test",
    },
  };
}
