import type { NodemailerError } from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import SMTPConnection from "nodemailer/lib/smtp-connection";

import type { CompletionSmtpConfig } from "../config/smtp.js";
import type { CompletionNotice } from "../jobs/rental-completion.js";
import { bookingReference } from "../transactions/holds.js";

type MailOutcome = "accepted" | "retry" | "rejected" | "uncertain";

export type CompletionMailer = (
  notice: Pick<CompletionNotice, "bookingId" | "role">,
  recipient: string,
) => Promise<MailOutcome>;

function hasCompleteReply(response: string | undefined, code: number) {
  const lines = response?.split(/\r?\n/);
  if (!lines) return false;
  const final = lines.pop();
  return (
    (final === String(code) || final?.startsWith(`${code} `) === true) &&
    lines.every((line) => line.startsWith(`${code}-`))
  );
}

function failureOutcome(
  error: NodemailerError,
  submitting: boolean,
): MailOutcome {
  const { response, responseCode, code, command } = error;
  // Nodemailer may attach an unterminated reply fragment to a connection error.
  if (
    responseCode &&
    responseCode >= 400 &&
    responseCode < 600 &&
    (command !== "CONN" || code === "EPROTOCOL") &&
    hasCompleteReply(response, responseCode)
  ) {
    return responseCode < 500 ? "retry" : "rejected";
  }
  if (code === "EAUTH" || code === "ENOAUTH" || code === "ETLS")
    return "rejected";
  return submitting ? "uncertain" : "retry";
}

function submitMessage(
  config: CompletionSmtpConfig,
  recipient: string,
  message: Buffer,
) {
  const connection = new SMTPConnection({
    host: config.host,
    port: config.port,
    secure: config.security === "tls",
    requireTLS: config.security === "starttls",
    ignoreTLS: config.security === "none",
    dnsTimeout: 5_000,
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 10_000,
  });

  return new Promise<MailOutcome>((resolve) => {
    let submitting = false;
    let finished = false;

    function finish(outcome: MailOutcome) {
      if (finished) return;
      finished = true;
      connection.close();
      resolve(outcome);
    }

    function fail(error: NodemailerError) {
      finish(failureOutcome(error, submitting));
    }

    function submit() {
      if (finished) return;
      // A failed handshake is safe to retry. Once send starts, a lost reply can hide acceptance.
      submitting = true;
      connection.send(
        { from: config.from, to: [recipient] },
        message,
        (error, result) => {
          if (error) return fail(error);
          const confirmed =
            /^(?:250-[^\r\n]*\r?\n)*250(?: [^\r\n]*)?$/.test(result.response) &&
            result.accepted.length === 1 &&
            result.accepted[0] === recipient &&
            result.rejected.length === 0;
          finish(confirmed ? "accepted" : "uncertain");
        },
      );
    }

    connection.on("error", fail);
    connection.once("end", () => finish(submitting ? "uncertain" : "retry"));
    connection.connect((error) => {
      if (finished) return;
      if (error) return fail(error);
      if (config.user && config.pass && connection.allowsAuth) {
        connection.login({ user: config.user, pass: config.pass }, (error) => {
          if (error) return fail(error);
          submit();
        });
      } else {
        submit();
      }
    });
  });
}

export function createCompletionMailer(
  config: CompletionSmtpConfig,
): CompletionMailer {
  const senderDomain = config.from.slice(config.from.lastIndexOf("@") + 1);

  return async ({ bookingId, role }, recipient) => {
    const reference = bookingReference(bookingId);
    const subject = `GearPort rental ${reference} completed`;
    const text =
      role === "customer"
        ? `Your GearPort rental ${reference} is complete. You can view it in your rentals.`
        : `GearPort rental ${reference} for your equipment is complete. You can view it in your rental records.`;
    const message = await new MailComposer({
      from: config.from,
      to: recipient,
      messageId: `<gearport-${bookingId.toHexString()}-${role}@${senderDomain}>`,
      subject,
      text,
      disableFileAccess: true,
      disableUrlAccess: true,
    })
      .compile()
      .build();
    return submitMessage(config, recipient, message);
  };
}
