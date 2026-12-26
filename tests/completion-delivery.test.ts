import assert from "node:assert/strict";
import { test } from "node:test";

import { createDatabase } from "../src/config/mongodb.js";
import { loadCompletionSmtp } from "../src/config/smtp.js";
import { createCompletionDelivery } from "../src/jobs/completion-delivery.js";
import {
  completionOutboxCollection,
  createRentalCompletion,
  type CompletionNotice,
} from "../src/jobs/rental-completion.js";
import { bookingReference } from "../src/transactions/holds.js";
import { createCompletionMailer } from "../src/services/completion-mailer.js";
import { completionFixture, rental } from "./completion-fixture.js";
import { smtpFixture } from "./smtp-fixture.js";

test("SMTP config requires one safe sender, matching credentials, and encryption beyond loopback", () => {
  const base = {
    SMTP_HOST: "smtp.example.test",
    SMTP_PORT: "587",
    SMTP_FROM: "gearport@example.test",
  };
  assert.equal(loadCompletionSmtp({}), undefined);
  assert.equal(loadCompletionSmtp(base)?.security, "starttls");
  assert.equal(
    loadCompletionSmtp({ ...base, SMTP_SECURITY: "tls" })?.security,
    "tls",
  );
  assert.equal(
    loadCompletionSmtp({ ...base, SMTP_SECURITY: "none" }),
    undefined,
  );
  assert.equal(loadCompletionSmtp({ ...base, SMTP_PORT: "587.0" }), undefined);
  assert.equal(
    loadCompletionSmtp({ ...base, SMTP_USER: "fixture-user" }),
    undefined,
  );
  assert.equal(
    loadCompletionSmtp({ ...base, SMTP_PASS: "fixture-pass" }),
    undefined,
  );
  assert.equal(
    loadCompletionSmtp({
      ...base,
      SMTP_FROM: "from@example.test\nBcc: another@example.test",
    }),
    undefined,
  );
  assert.equal(
    loadCompletionSmtp({
      ...base,
      SMTP_FROM: "from@example.test,other@example.test",
    }),
    undefined,
  );
  assert.equal(
    loadCompletionSmtp({ ...base, SMTP_HOST: "smtp://smtp.example.test" }),
    undefined,
  );
  assert.equal(
    loadCompletionSmtp({
      ...base,
      SMTP_HOST: "127.0.0.1",
      SMTP_SECURITY: "none",
      SMTP_USER: "fixture-user",
      SMTP_PASS: "fixture-pass",
    }),
    undefined,
  );
});

test("missing SMTP config preserves both notices and restart delivers each party once without exposing details", async (context) => {
  const { db, uri, name } = await completionFixture(
    context,
    "completion_email",
  );
  const smtp = await smtpFixture(context, (recipient, attempt) =>
    recipient === "owner@example.test" && attempt === 1 ? "retry" : "accept",
  );
  let time = new Date("2027-01-04T00:00:00Z");
  const now = () => time;
  const due = rental();
  await db.collection("bookings").insertOne(due);
  await db.collection("users").insertMany([
    { _id: due.customerId, email: "customer@example.test" },
    { _id: due.ownerId, email: "owner@EXAMPLE.TEST" },
  ]);
  const outbox = db.collection<CompletionNotice>(completionOutboxCollection);
  assert.equal(await createRentalCompletion(db, now).completeBatch(), 1);
  const initial = await outbox.find().sort({ role: 1 }).toArray();
  await createCompletionDelivery(db, undefined, now).dispatchBatch();
  assert.deepEqual(await outbox.find().sort({ role: 1 }).toArray(), initial);
  assert.equal(smtp.messages.length, 0);

  const config = loadCompletionSmtp(smtp.environment);
  assert.ok(config);
  const start = () =>
    createCompletionDelivery(db, createCompletionMailer(config), now);
  await Promise.all([start().dispatchBatch(), start().dispatchBatch()]);
  const customer = await outbox.findOne({ role: "customer" });
  const owner = await outbox.findOne({ role: "owner" });
  assert.equal(customer?.status, "accepted");
  assert.deepEqual(customer.acceptedAt, time);
  assert.equal(customer.attempts, 1);
  assert.equal(owner?.status, "pending");
  assert.equal(owner.acceptedAt, undefined);
  assert.equal(owner.attempts, 1);
  assert.ok(owner.nextActionAt && owner.nextActionAt > time);
  assert.equal(smtp.messages.length, 2);
  await start().dispatchBatch();
  assert.equal(smtp.messages.length, 2);

  time = owner.nextActionAt;
  const restarted = createDatabase(uri, name);
  context.after(restarted.close);
  const resumed = createCompletionDelivery(
    restarted.db,
    createCompletionMailer(config),
    now,
  );
  await resumed.dispatchBatch();
  await resumed.dispatchBatch();
  assert.equal(smtp.messages.length, 3);
  const acceptedOwner = await outbox.findOne({ role: "owner" });
  assert.equal(acceptedOwner?.status, "accepted");
  assert.deepEqual(acceptedOwner.acceptedAt, time);
  assert.equal(acceptedOwner.attempts, 2);
  const customerMessages = smtp.messages.filter(
    ({ recipient }) => recipient === "customer@example.test",
  );
  const ownerMessages = smtp.messages.filter(
    ({ recipient }) => recipient === "owner@example.test",
  );
  assert.equal(customerMessages.length, 1);
  assert.deepEqual(
    ownerMessages.map(({ response }) => response),
    ["retry", "accept"],
  );
  const messageId = (body: string) => /^Message-ID: (.+)$/im.exec(body)?.[1];
  assert.ok(messageId(ownerMessages[0]!.body));
  assert.equal(
    messageId(ownerMessages[0]!.body),
    messageId(ownerMessages[1]!.body),
  );
  assert.notEqual(
    messageId(customerMessages[0]!.body),
    messageId(ownerMessages[0]!.body),
  );
  for (const { body, recipient } of smtp.messages) {
    assert.ok(body.includes(bookingReference(due._id)));
    assert.ok(body.split("\r\n").includes(`To: ${recipient}`));
    const other = recipient.startsWith("customer") ? "owner" : "customer";
    assert.doesNotMatch(
      body,
      new RegExp(
        `${other}@example\\.test|^BCC:|^CC:|Private fixture|Private (owner|customer)|01700000000`,
        "im",
      ),
    );
  }
});

test("an ambiguous SMTP outcome or an expired in-flight claim never creates a receipt or retries", async (context) => {
  const { db } = await completionFixture(context, "completion_email_uncertain");
  const smtp = await smtpFixture(context, (recipient) =>
    recipient === "drop@example.test" ? "dropAfterData" : "partialReply",
  );
  let time = new Date("2027-01-04T00:00:00Z");
  const now = () => time;
  const due = rental();
  const stranded = rental();
  await db.collection("bookings").insertMany([due, stranded]);
  await db.collection("users").insertMany([
    { _id: due.customerId, email: "drop@example.test" },
    { _id: due.ownerId, email: "reject@example.test" },
    { _id: stranded.ownerId, email: "two@example.test,leak@example.test" },
  ]);
  const outbox = db.collection<CompletionNotice>(completionOutboxCollection);
  await createRentalCompletion(db, now).completeBatch();
  await outbox.updateOne(
    { bookingId: stranded._id, role: "customer" },
    { $set: { status: "sending", attempts: 1, nextActionAt: time } },
  );

  const config = loadCompletionSmtp(smtp.environment);
  assert.ok(config);
  const worker = createCompletionDelivery(
    db,
    createCompletionMailer(config),
    now,
  );
  await worker.dispatchBatch();
  time = new Date("2027-01-05T00:00:00Z");
  await createCompletionDelivery(
    db,
    createCompletionMailer(config),
    now,
  ).dispatchBatch();

  assert.deepEqual(
    smtp.messages.map(({ recipient, response }) => ({ recipient, response })),
    [
      { recipient: "drop@example.test", response: "dropAfterData" },
      { recipient: "reject@example.test", response: "partialReply" },
    ],
  );
  const rows = await outbox.find().sort({ _id: 1 }).toArray();
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.acceptedAt, undefined);
    assert.equal(row.nextActionAt, undefined);
  }
  assert.deepEqual(
    rows.map(({ recipientId, status, failure, attempts }) => ({
      recipientId,
      status,
      failure,
      attempts,
    })),
    [
      {
        recipientId: due.customerId,
        status: "uncertain",
        failure: "smtp-uncertain",
        attempts: 1,
      },
      {
        recipientId: due.ownerId,
        status: "uncertain",
        failure: "smtp-uncertain",
        attempts: 1,
      },
      {
        recipientId: stranded.customerId,
        status: "uncertain",
        failure: "lease-expired",
        attempts: 1,
      },
      {
        recipientId: stranded.ownerId,
        status: "failed",
        failure: "recipient-unavailable",
        attempts: 0,
      },
    ],
  );
});

test("explicit permanent rejection stops immediately and repeated temporary failures stop after backoff", async (context) => {
  const { db } = await completionFixture(
    context,
    "completion_email_rejections",
  );
  const smtp = await smtpFixture(context, (recipient) =>
    recipient === "temporary@example.test" ? "retry" : "reject",
  );
  let time = new Date("2027-01-04T00:00:00Z");
  const now = () => time;
  const due = rental();
  await db.collection("bookings").insertOne(due);
  await db.collection("users").insertMany([
    { _id: due.customerId, email: "temporary@example.test" },
    { _id: due.ownerId, email: "permanent@example.test" },
  ]);
  const outbox = db.collection<CompletionNotice>(completionOutboxCollection);
  await createRentalCompletion(db, now).completeBatch();
  const config = loadCompletionSmtp(smtp.environment);
  assert.ok(config);
  const worker = createCompletionDelivery(
    db,
    createCompletionMailer(config),
    now,
  );

  for (const delay of [60_000, 120_000, 240_000, 480_000]) {
    await worker.dispatchBatch();
    const pending = await outbox.findOne({ role: "customer" });
    assert.equal(pending?.status, "pending");
    assert.equal(pending.acceptedAt, undefined);
    time = new Date(time.getTime() + delay);
    assert.deepEqual(pending.nextActionAt, time);
  }
  await worker.dispatchBatch();
  time = new Date("2027-01-05T00:00:00Z");
  await worker.dispatchBatch();

  const customer = await outbox.findOne({ role: "customer" });
  const owner = await outbox.findOne({ role: "owner" });
  assert.equal(customer?.status, "failed");
  assert.equal(customer.attempts, 5);
  assert.equal(customer.failure, "attempts-exhausted");
  assert.equal(customer.nextActionAt, undefined);
  assert.equal(customer.acceptedAt, undefined);
  assert.equal(owner?.status, "failed");
  assert.equal(owner.attempts, 1);
  assert.equal(owner.failure, "smtp-rejected");
  assert.equal(owner.acceptedAt, undefined);
  assert.equal(smtp.messages.length, 6);
});

test("a relay disconnect before greeting retries without transmitting a message", async (context) => {
  const { db } = await completionFixture(
    context,
    "completion_email_pre_greeting",
  );
  const smtp = await smtpFixture(context, undefined, {
    disconnectBeforeGreeting: true,
  });
  const time = new Date("2027-01-04T00:00:00Z");
  const now = () => time;
  const due = rental();
  await db.collection("bookings").insertOne(due);
  await db
    .collection("users")
    .insertOne({ _id: due.customerId, email: "customer@example.test" });
  await createRentalCompletion(db, now).completeBatch();
  const config = loadCompletionSmtp(smtp.environment);
  assert.ok(config);

  await createCompletionDelivery(
    db,
    createCompletionMailer(config),
    now,
  ).dispatchBatch();
  const row = await db
    .collection<CompletionNotice>(completionOutboxCollection)
    .findOne({ role: "customer" });
  assert.deepEqual(smtp.connections, { count: 1, bytesReceived: 0 });
  assert.equal(row?.status, "pending");
  assert.equal(row.failure, "smtp-transient");
  assert.equal(row.attempts, 1);
  assert.deepEqual(row.nextActionAt, new Date(time.getTime() + 60_000));
  assert.equal(row.acceptedAt, undefined);
});

test("an explicit STARTTLS 454 retries without sending plaintext mail", async (context) => {
  const smtp = await smtpFixture(context, undefined, {
    startTlsUnavailable: true,
  });
  const config = loadCompletionSmtp({
    ...smtp.environment,
    SMTP_SECURITY: "starttls",
  });
  assert.ok(config);

  const result = await createCompletionMailer(config)(
    { bookingId: rental()._id, role: "customer" },
    "customer@example.test",
  );
  assert.deepEqual(smtp.commands, { startTls: 1, mailFrom: 0 });
  assert.equal(smtp.messages.length, 0);
  assert.equal(result, "retry");
});

test("final DATA reply 503 is terminal and 221 never records SMTP acceptance", async (context) => {
  const { db } = await completionFixture(
    context,
    "completion_email_final_reply",
  );
  const smtp = await smtpFixture(context, (recipient) =>
    recipient === "customer@example.test" ? "badSequence" : "closing",
  );
  let time = new Date("2027-01-04T00:00:00Z");
  const now = () => time;
  const due = rental();
  await db.collection("bookings").insertOne(due);
  await db.collection("users").insertMany([
    { _id: due.customerId, email: "customer@example.test" },
    { _id: due.ownerId, email: "owner@example.test" },
  ]);
  const outbox = db.collection<CompletionNotice>(completionOutboxCollection);
  await createRentalCompletion(db, now).completeBatch();
  const config = loadCompletionSmtp(smtp.environment);
  assert.ok(config);
  const delivery = createCompletionDelivery(
    db,
    createCompletionMailer(config),
    now,
  );
  await delivery.dispatchBatch();
  time = new Date("2027-01-05T00:00:00Z");
  await delivery.dispatchBatch();

  const rows = await outbox.find().sort({ role: 1 }).toArray();
  assert.deepEqual(
    rows.map(({ status, failure }) => ({ status, failure })),
    [
      { status: "failed", failure: "smtp-rejected" },
      { status: "uncertain", failure: "smtp-uncertain" },
    ],
  );
  for (const row of rows) {
    assert.equal(row.attempts, 1);
    assert.equal(row.acceptedAt, undefined);
    assert.equal(row.nextActionAt, undefined);
  }
  assert.deepEqual(
    smtp.messages.map(({ response }) => response),
    ["badSequence", "closing"],
  );
});
