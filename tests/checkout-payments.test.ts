import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import type { Equipment } from "../src/marketplace/equipment.js";
import { createPayments } from "../src/transactions/payments.js";
import {
  createStripeProvider,
  loadStripe,
} from "../src/transactions/stripe.js";
import { marketplaceFixture, sample } from "./marketplace-fixture.js";
import { stripeFixture } from "./stripe-fixture.js";

export const bookingRequest = (equipmentId = "gp-testcheckout") => ({
  equipmentId,
  start: "2090-01-02",
  end: "2090-01-04",
  quantity: 1,
  contactNumber: "01700000000",
  deliveryAddress: "Dhanmondi, Dhaka",
  notes: "Please call first.",
  requestId: randomUUID(),
  expected: {
    rentalType: "daily",
    unitPriceMinor: 200_000,
    totalMinor: 600_000,
  },
});

export const jsonRequest = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

test("Stripe raw events and status checks reconcile a crash, pending payment and paid replay once", async (context) => {
  const provider = await stripeFixture(context);
  let now = new Date("2090-01-01T17:30:00Z");
  const { account, db, request, restartApi } = await marketplaceFixture(
    context,
    "checkout_payments",
    {
      checkout: { now: () => now, provider: provider.provider },
    },
  );
  const [customer, other, owner] = await Promise.all([
    account("Stripe Customer"),
    account("Stripe Other"),
    account("Stripe Owner", "owner"),
  ]);
  const input = bookingRequest();
  await db.collection<Equipment>("equipment").insertOne({
    ...sample,
    category: "photography",
    rentalType: "daily",
    _id: input.equipmentId,
    ownerId: owner.id,
    ownerName: owner.name,
    status: "approved",
    units: 1,
    revision: 1,
    featured: false,
    createdAt: now,
    updatedAt: now,
  });
  const reserve = (token = customer.token, body = input) =>
    request("/customer/checkout", token, jsonRequest(body));
  const created = await reserve();
  assert.equal(created.status, 201);
  const id = (await created.json()).data.id as string;
  const path = "/customer/checkout/" + id;
  const launch = (token = customer.token) =>
    request(path + "/session", token, { method: "POST" });
  const webhook = (body: RequestInit) =>
    request("/webhooks/stripe", undefined, body);
  const refresh = (cancel = false) =>
    request(path + "/reconcile", customer.token, jsonRequest({ cancel }));
  assert.equal((await launch(other.token)).status, 404);
  assert.equal((await launch(owner.token)).status, 403);

  provider.controls.loseCreateResponse = true;
  provider.controls.discoveryUnavailable = true;
  assert.equal((await launch()).status, 503);
  assert.equal(provider.sessions.size, 1);
  const holds = db.collection("checkoutHolds");
  assert.equal(
    (await holds.findOne({ _id: new ObjectId(id) }))?.stripeSessionId,
    undefined,
  );
  provider.controls.discoveryUnavailable = false;
  provider.controls.loseCreateResponse = false;
  await restartApi();
  const started = await launch();
  assert.equal(started.status, 200);
  const data = (await started.json()).data;
  assert.equal(data.paymentStatus, "pending");
  const session = [...provider.sessions.values()][0]!;
  assert.equal(data.checkoutUrl, session.url);
  assert.equal((await launch()).status, 200);
  assert.equal(provider.sessions.size, 1);
  const staleExpiry = provider.event(
    { ...session, status: "expired" },
    "checkout.session.expired",
  );
  assert.equal((await webhook(staleExpiry)).status, 200);
  assert.equal(
    (await (await request(path + "?paid=true", customer.token)).json()).data
      .booking,
    null,
  );

  provider.settle(session, "processing");
  const pending = provider.event(session);
  assert.equal(
    (await webhook({ ...pending, body: pending.body + " " })).status,
    400,
  );
  assert.equal(
    (await webhook(provider.event(session, undefined, true))).status,
    400,
  );
  assert.equal(
    (await webhook(provider.event({ ...session, amount_total: 1 }))).status,
    400,
  );
  assert.equal((await webhook(pending)).status, 200);
  assert.equal(await db.collection("bookings").countDocuments(), 0);
  now = new Date("2090-01-01T18:01:00Z");
  provider.controls.readUnavailable = true;
  const canceled = await refresh(true);
  assert.equal(canceled.status, 503);
  assert.equal((await reserve(other.token)).status, 409);
  provider.controls.readUnavailable = false;
  assert.equal((await (await refresh()).json()).data.status, "processing");

  provider.settle(session);
  const paid = provider.event(
    session,
    "checkout.session.async_payment_succeeded",
  );
  const intent = session.payment_intent!;
  intent.amount_received -= 1;
  assert.equal((await webhook(paid)).status, 503);
  assert.equal(await db.collection("payments").countDocuments(), 0);
  intent.amount_received += 1;
  await db.createCollection("payments", {
    validator: { fixtureRejectPayment: { $exists: true } },
  });
  assert.equal((await webhook(paid)).status, 503);
  assert.equal(await db.collection("bookings").countDocuments(), 0);
  assert.equal(await db.collection("payments").countDocuments(), 0);
  assert.equal(
    (await holds.findOne({ _id: new ObjectId(id) }))?.status,
    "processing",
  );
  await db.command({ collMod: "payments", validator: {} });
  const responses = await Promise.all([
    webhook(paid),
    webhook(paid),
    webhook(pending),
    refresh(),
  ]);
  assert.ok(responses.every((response) => response.status === 200));
  assert.equal(await db.collection("bookings").countDocuments(), 1);
  assert.equal(await db.collection("payments").countDocuments(), 1);
  assert.equal(
    (await db.collection("payments").findOne({ _id: new ObjectId(id) }))
      ?.amountMinor,
    600_000,
  );
  assert.equal(
    (await (await request(path, customer.token)).json()).data.booking.id,
    id,
  );
  await restartApi();
  assert.equal((await webhook(paid)).status, 200);
  assert.equal(await db.collection("payments").countDocuments(), 1);
  assert.equal((await reserve(other.token)).status, 409);
});

test("Stripe configuration requires test-mode credentials", () => {
  assert.equal(loadStripe({}), undefined);
  assert.throws(
    () =>
      loadStripe({
        STRIPE_SECRET_KEY: "sk_live_fixture",
        STRIPE_WEBHOOK_SECRET: "whsec_fixture",
      }),
    /test-mode/,
  );
  assert.throws(
    () => loadStripe({ STRIPE_SECRET_KEY: "sk_test_fixture" }),
    /STRIPE_WEBHOOK_SECRET/,
  );
});

test("verified expiry releases stock while payment wins a race against cancellation", async (context) => {
  const provider = await stripeFixture(context);
  let now = new Date("2090-01-01T17:30:00Z");
  const { account, db, request } = await marketplaceFixture(
    context,
    "checkout_close",
    {
      checkout: { now: () => now, provider: provider.provider },
    },
  );
  const [customer, owner] = await Promise.all([
    account("Close Customer"),
    account("Close Owner", "owner"),
  ]);
  const input = bookingRequest();
  await db.collection<Equipment>("equipment").insertOne({
    ...sample,
    category: "photography",
    rentalType: "daily",
    _id: input.equipmentId,
    ownerId: owner.id,
    ownerName: owner.name,
    status: "approved",
    units: 1,
    revision: 1,
    featured: false,
    createdAt: now,
    updatedAt: now,
  });
  const reserve = async () => {
    const response = await request(
      "/customer/checkout",
      customer.token,
      jsonRequest({ ...input, requestId: randomUUID() }),
    );
    assert.equal(response.status, 201);
    return "/customer/checkout/" + (await response.json()).data.id;
  };
  const first = await reserve();
  assert.equal(
    (await request(first + "/session", customer.token, { method: "POST" }))
      .status,
    200,
  );
  now = new Date("2090-01-01T18:00:00Z");
  const second = await reserve();
  const expired = (await (await request(first, customer.token)).json()).data;
  assert.equal(expired.status, "expired");
  assert.equal(expired.paymentStatus, "unpaid");
  assert.equal(provider.controls.expireCalls, 1);
  assert.equal(await db.collection("bookings").countDocuments(), 0);

  const cancellation = await request(
    second + "/reconcile",
    customer.token,
    jsonRequest({ cancel: true }),
  );
  assert.equal((await cancellation.json()).data.status, "cancelled");
  const third = await reserve();
  assert.equal(
    (await request(third + "/session", customer.token, { method: "POST" }))
      .status,
    200,
  );
  const lastSession = [...provider.sessions.values()].at(-1)!;
  const stale = provider.event(
    { ...lastSession, status: "expired" },
    "checkout.session.expired",
  );
  provider.controls.payOnExpire = true;
  const winner = await request(
    third + "/reconcile",
    customer.token,
    jsonRequest({ cancel: true }),
  );
  assert.equal((await winner.json()).data.paymentStatus, "paid");
  assert.equal(
    (await request("/webhooks/stripe", undefined, stale)).status,
    200,
  );
  assert.equal(await db.collection("bookings").countDocuments(), 1);
  assert.equal(await db.collection("payments").countDocuments(), 1);
});

test("reconciliation after restart closes an abandoned checkout without a browser request", async (context) => {
  const provider = await stripeFixture(context);
  let now = new Date("2090-01-01T17:30:00Z");
  const { account, db, request, restartApi } = await marketplaceFixture(
    context,
    "checkout_maintenance",
    { checkout: { now: () => now, provider: provider.provider } },
  );
  const [customer, owner] = await Promise.all([
    account("Maintenance Customer"),
    account("Maintenance Owner", "owner"),
  ]);
  const input = bookingRequest();
  await db.collection<Equipment>("equipment").insertOne({
    ...sample,
    category: "photography",
    rentalType: "daily",
    _id: input.equipmentId,
    ownerId: owner.id,
    ownerName: owner.name,
    status: "approved",
    units: 1,
    revision: 1,
    featured: false,
    createdAt: now,
    updatedAt: now,
  });
  const held = await request(
    "/customer/checkout",
    customer.token,
    jsonRequest(input),
  );
  assert.equal(held.status, 201);
  const { id } = (await held.json()).data;
  const path = "/customer/checkout/" + id;
  assert.equal(
    (await request(path + "/session", customer.token, { method: "POST" }))
      .status,
    200,
  );
  const seedInterruptedLaunch = async (
    start: string,
    end: string,
    providerContacted: boolean,
  ) => {
    const reserved = await request(
      "/customer/checkout",
      customer.token,
      jsonRequest({
        ...input,
        requestId: randomUUID(),
        start,
        end,
      }),
    );
    assert.equal(reserved.status, 201);
    const { id } = (await reserved.json()).data;
    await db.collection("checkoutHolds").updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          status: "processing",
          launch: {
            origin: "http://127.0.0.1:3000",
            committedAt: now,
            expiresAt: Math.floor(now.getTime() / 1000) + 61 * 60,
            providerContacted,
          },
        },
      },
    );
    return "/customer/checkout/" + id;
  };
  const neverContacted = await seedInterruptedLaunch(
    "2090-01-05",
    "2090-01-07",
    false,
  );
  const contactUncertain = await seedInterruptedLaunch(
    "2090-01-08",
    "2090-01-10",
    true,
  );
  const reconciler = () =>
    createPayments(
      db,
      createStripeProvider(provider.provider),
      undefined,
      () => now,
    );
  await reconciler().reconcileDue();
  assert.equal(provider.controls.expireCalls, 0);
  now = new Date("2090-01-01T18:00:00Z");
  await restartApi();
  await reconciler().reconcileDue();
  assert.equal(provider.controls.expireCalls, 1);
  assert.equal(provider.sessions.size, 1);
  assert.equal(
    (await (await request(path, customer.token)).json()).data.status,
    "expired",
  );
  assert.equal(
    (await (await request(neverContacted, customer.token)).json()).data.status,
    "expired",
  );
  assert.equal(
    (await (await request(contactUncertain, customer.token)).json()).data
      .status,
    "processing",
  );
});

test("old oversized checkouts release only when provider contact was impossible", async (context) => {
  const provider = await stripeFixture(context);
  const now = new Date("2090-01-01T17:30:00Z");
  const { account, db, request } = await marketplaceFixture(
    context,
    "checkout_legacy_limit",
    {
      checkout: { now: () => now, provider: provider.provider },
    },
  );
  const [customer, other, owner] = await Promise.all([
    account("Legacy Amount Renter"),
    account("Legacy Amount Other"),
    account("Legacy Amount Owner", "owner"),
  ]);
  const input = bookingRequest();
  await db.collection<Equipment>("equipment").insertOne({
    ...sample,
    category: "photography",
    rentalType: "daily",
    _id: input.equipmentId,
    ownerId: owner.id,
    ownerName: owner.name,
    status: "approved",
    units: 1,
    revision: 1,
    featured: false,
    createdAt: now,
    updatedAt: now,
  });

  for (const [start, providerContacted] of [
    ["2090-01-02", undefined],
    ["2090-01-03", false],
    ["2090-01-04", true],
  ] as const) {
    const booking = {
      ...input,
      requestId: randomUUID(),
      start,
      end: start,
      expected: {
        ...input.expected,
        totalMinor: input.expected.unitPriceMinor,
      },
    };
    const reserved = await request(
      "/customer/checkout",
      customer.token,
      jsonRequest(booking),
    );
    assert.equal(reserved.status, 201);
    const { id } = (await reserved.json()).data;
    await db.collection("checkoutHolds").updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          "price.totalMinor": 100_000_000,
          ...(providerContacted === undefined
            ? {}
            : {
                status: "processing",
                launch: {
                  providerContacted,
                  committedAt: now,
                  expiresAt: Math.floor(now.getTime() / 1000) + 61 * 60,
                },
              }),
        },
      },
    );

    const path = "/customer/checkout/" + id;
    const opened = await request(path + "/session", customer.token, {
      method: "POST",
    });
    if (providerContacted) {
      assert.equal(opened.status, 200);
      assert.equal((await opened.json()).data.status, "processing");
    } else {
      assert.equal(opened.status, 422);
      assert.equal(
        (await opened.json()).error.code,
        "CHECKOUT_TOTAL_UNSUPPORTED",
      );
      assert.equal(
        (await (await request(path, customer.token)).json()).data.status,
        "cancelled",
      );
    }
    const replacement = await request(
      "/customer/checkout",
      other.token,
      jsonRequest({
        ...booking,
        requestId: randomUUID(),
      }),
    );
    assert.equal(replacement.status, providerContacted ? 409 : 201);
  }
  assert.equal(provider.controls.createCalls, 0);
  assert.equal(await db.collection("payments").countDocuments(), 0);
});
