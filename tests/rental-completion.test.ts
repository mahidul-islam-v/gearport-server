import assert from "node:assert/strict";
import { test } from "node:test";

import { ObjectId } from "mongodb";

import { createDatabase } from "../src/config/mongodb.js";
import {
  completionBatchSize,
  completionOutboxCollection,
  createRentalCompletion,
  type CompletionNotice,
} from "../src/jobs/rental-completion.js";
import { startCompletionSchedule } from "../src/jobs/completion-schedule.js";
import type { Equipment } from "../src/marketplace/equipment.js";
import { createBookings } from "../src/transactions/bookings.js";
import type { Booking } from "../src/transactions/payments.js";
import { completionFixture, rental } from "./completion-fixture.js";
import { date, sample } from "./marketplace-fixture.js";

test("completion respects the inclusive Dhaka end day and queues one row per party", async (context) => {
  const { db } = await completionFixture(context, "completion_boundary");
  const bookings = db.collection<Booking>("bookings");
  const outbox = db.collection<CompletionNotice>(completionOutboxCollection);
  const due = rental();
  const future = rental({ endDate: date("2027-01-02") });
  const cancelled = rental({ status: "cancelled" });
  const completedAt = date("2026-12-25");
  const previous = rental({ status: "completed", completedAt });
  await bookings.insertMany([due, future, cancelled, previous]);

  let now = new Date("2027-01-01T17:59:59.999Z");
  const firstWorker = createRentalCompletion(db, () => now);
  assert.equal(await firstWorker.completeBatch(), 0);
  assert.equal(await outbox.countDocuments(), 0);
  assert.equal((await bookings.findOne({ _id: due._id }))?.status, "confirmed");

  now = new Date("2027-01-01T18:00:00.000Z");
  const secondWorker = createRentalCompletion(db, () => now);
  const counts = await Promise.all([
    firstWorker.completeBatch(),
    secondWorker.completeBatch(),
  ]);
  assert.equal(
    counts.reduce((total, count) => total + count),
    1,
  );
  assert.deepEqual(await bookings.findOne({ _id: due._id }), {
    ...due,
    status: "completed",
    completedAt: now,
  });
  for (const unchanged of [future, cancelled, previous]) {
    assert.deepEqual(await bookings.findOne({ _id: unchanged._id }), unchanged);
  }
  const rows = await outbox.find().sort({ role: 1 }).toArray();
  assert.deepEqual(
    rows.map(({ bookingId, recipientId, role, status, attempts }) => ({
      bookingId,
      recipientId,
      role,
      status,
      attempts,
    })),
    [
      {
        bookingId: due._id,
        recipientId: due.customerId,
        role: "customer",
        status: "pending",
        attempts: 0,
      },
      {
        bookingId: due._id,
        recipientId: due.ownerId,
        role: "owner",
        status: "pending",
        attempts: 0,
      },
    ],
  );
  now = new Date("2027-01-01T19:00:00Z");
  assert.equal(await createRentalCompletion(db, () => now).completeBatch(), 0);
  assert.deepEqual(await outbox.find().sort({ role: 1 }).toArray(), rows);
});

test("completion drains bounded batches and rolls back if either outbox insert is rejected", async (context) => {
  const { db } = await completionFixture(context, "completion_batches");
  const bookings = db.collection<Booking>("bookings");
  const outbox = db.collection<CompletionNotice>(completionOutboxCollection);
  const now = new Date("2027-01-04T00:00:00Z");
  const job = createRentalCompletion(db, () => now);

  await db.createCollection(completionOutboxCollection, {
    validator: { role: "customer" },
  });
  const due = Array.from({ length: completionBatchSize + 1 }, () => rental());
  await bookings.insertMany(due);
  await assert.rejects(job.completeBatch(), { code: 121 });
  assert.equal(
    await bookings.countDocuments({ status: "confirmed" }),
    due.length,
  );
  assert.equal(await outbox.countDocuments(), 0);

  await db.command({ collMod: completionOutboxCollection, validator: {} });
  assert.equal(await job.completeBatch(), completionBatchSize);
  assert.equal(await bookings.countDocuments({ status: "confirmed" }), 1);
  assert.equal(await outbox.countDocuments(), completionBatchSize * 2);
  assert.equal(await job.completeBatch(), 1);
  assert.equal(await outbox.countDocuments(), due.length * 2);
});

test("cancellation and completion race on the confirmed booking without queuing a cancelled rental", async (context) => {
  const { db } = await completionFixture(context, "completion_race");
  const bookings = db.collection<Booking>("bookings");
  const outbox = db.collection<CompletionNotice>(completionOutboxCollection);
  const due = rental();
  const now = new Date("2027-01-04T00:00:00Z");
  await bookings.insertOne(due);
  await db.collection<Equipment>("equipment").insertOne({
    ...sample,
    _id: due.equipmentId,
    ownerId: due.ownerId,
    ownerName: due.ownerName,
    category: "photography",
    rentalType: "daily",
    status: "approved",
    featured: false,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  const admin = new ObjectId();
  const job = createRentalCompletion(db, () => now);
  await job.completeBatch();
  const concurrent = rental({ ownerId: due.ownerId });
  await bookings.insertOne(concurrent);
  const cancellation = createBookings(db, () => now).cancel(
    admin.toHexString(),
    concurrent._id,
  );
  const [result, count] = await Promise.allSettled([
    cancellation,
    job.completeBatch(),
  ]);
  const record = await bookings.findOne({ _id: concurrent._id });
  const noticeCount = await outbox.countDocuments({
    bookingId: concurrent._id,
  });
  if (result.status === "fulfilled") {
    assert.equal(record?.status, "cancelled");
    assert.deepEqual(record.cancelledBy, admin);
    assert.equal(record.completedAt, undefined);
    assert.deepEqual(count, { status: "fulfilled", value: 0 });
    assert.equal(noticeCount, 0);
  } else {
    assert.equal(result.reason.code, "BOOKING_STATE_CONFLICT");
    assert.equal(record?.status, "completed");
    assert.equal(record.cancelledAt, undefined);
    assert.deepEqual(count, { status: "fulfilled", value: 1 });
    assert.equal(noticeCount, 2);
  }
});

test("startup catches up overdue bookings and the same scheduler recovers from an offline replica", async (context) => {
  const { db, replica, uri, name } = await completionFixture(
    context,
    "completion_restart",
  );
  const due = rental();
  const bookings = db.collection<Booking>("bookings");
  await bookings.insertOne(due);
  await replica.stop({ doCleanup: false });

  const restarted = createDatabase(uri, name);
  context.after(restarted.close);
  const job = createRentalCompletion(
    restarted.db,
    () => new Date("2027-01-04T00:00:00Z"),
  );
  const errors: string[] = [];
  const onError = (error: unknown) => {
    errors.push(error instanceof Error ? error.name : "unknown error");
  };
  const scheduled = startCompletionSchedule(async () => {
    await job.completeBatch();
  }, onError);
  context.after(scheduled.stop);
  await scheduled.run();
  assert.deepEqual(errors, ["MongoServerSelectionError"]);

  await replica.start();
  await replica.waitUntilRunning();
  const first = scheduled.run();
  assert.strictEqual(scheduled.run(), first);
  await first;
  assert.deepEqual(errors, ["MongoServerSelectionError"]);
  assert.equal((await bookings.findOne({ _id: due._id }))?.status, "completed");
  await scheduled.stop();

  const next = rental();
  await bookings.insertOne(next);
  const startup = startCompletionSchedule(async () => {
    await job.completeBatch();
  }, onError);
  await startup.stop(); // Waits for the startup pass without calling run explicitly.
  assert.deepEqual(errors, ["MongoServerSelectionError"]);
  assert.equal(
    (await bookings.findOne({ _id: next._id }))?.status,
    "completed",
  );
  assert.equal(
    await db.collection(completionOutboxCollection).countDocuments(),
    4,
  );
});
