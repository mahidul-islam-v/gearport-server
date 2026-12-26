import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import type { Equipment } from "../src/marketplace/equipment.js";
import { date, marketplaceFixture, sample } from "./marketplace-fixture.js";

const range = {
  equipmentId: "gp-checkout",
  start: "2090-01-02",
  end: "2090-01-09",
  quantity: 2,
};

function post(body: unknown) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

test("checkout quote and hold validate price, Dhaka dates, scope and stock", async (context) => {
  let now = new Date("2090-01-01T18:00:00Z");
  const { account, db, request } = await marketplaceFixture(
    context,
    "checkout_holds",
    { checkout: { now: () => now } },
  );
  const [renter, other, owner] = await Promise.all([
    account("Checkout Customer"),
    account("Other Customer"),
    account("Checkout Owner", "owner"),
  ]);
  await db.collection<Equipment>("equipment").insertOne({
    ...sample,
    category: "photography",
    _id: range.equipmentId,
    ownerId: owner.id,
    ownerName: owner.name,
    status: "approved",
    rentalType: "weekly",
    priceMinor: 155_050,
    units: 2,
    revision: 1,
    featured: false,
    createdAt: now,
    updatedAt: now,
  });
  const quote = (token: string | undefined, input: unknown) =>
    request("/customer/checkout/quote", token, post(input));
  assert.equal((await quote(undefined, range)).status, 401);
  assert.equal((await quote(owner.token, range)).status, 403);
  for (const input of [
    { ...range, start: "2090-01-01" },
    { ...range, end: "2090-02-30" },
    { ...range, end: "2092-01-10" },
    { ...range, end: "2090-01-01" },
    { ...range, quantity: 0 },
    { ...range, price: 1 },
  ]) {
    assert.equal((await quote(renter.token, input)).status, 400);
  }
  const result = await quote(renter.token, range);
  assert.equal(result.status, 200);
  const { data } = await result.json();
  assert.equal(data.availableQuantity, 2);
  assert.deepEqual(data.price, {
    currency: "BDT",
    rentalType: "weekly",
    durationDays: 8,
    billingPeriods: 2,
    unitPriceMinor: 155_050,
    totalMinor: 620_200,
  });

  const input = {
    ...range,
    contactNumber: "+880 1700-000000",
    deliveryAddress: "Dhanmondi, Dhaka",
    notes: "Please call first.",
    requestId: randomUUID(),
    expected: {
      rentalType: "weekly",
      unitPriceMinor: 155_050,
      totalMinor: 620_200,
    },
  };
  const reserve = (token: string, body: unknown) =>
    request("/customer/checkout", token, post(body));
  for (const changes of [
    { contactNumber: "abc123" },
    { deliveryAddress: " " },
    { notes: "a".repeat(1001) },
    { requestId: "invalid" },
    { status: "paid" },
  ]) {
    assert.equal(
      (await reserve(renter.token, { ...input, ...changes })).status,
      400,
    );
  }
  const stale = await reserve(renter.token, {
    ...input,
    expected: { ...input.expected, totalMinor: 1 },
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, "PRICE_CHANGED");
  assert.equal(await db.collection("checkoutHolds").countDocuments(), 0);

  const attempts = await Promise.all([
    reserve(renter.token, input),
    reserve(renter.token, input),
    reserve(other.token, input),
  ]);
  assert.equal(
    attempts.filter((response) => response.status === 201).length,
    1,
  );
  const created = attempts.find((response) => response.status === 201)!;
  const hold = (await created.json()).data;
  assert.equal(hold.status, "active");
  assert.equal(hold.expiresAt, "2090-01-01T18:30:00.000Z");
  assert.equal(await db.collection("checkoutHolds").countDocuments(), 1);
  assert.equal(await db.collection("bookings").countDocuments(), 0);
  assert.equal(await db.collection("payments").countDocuments(), 0);
  assert.equal(
    await db.collection("checkoutHolds").countDocuments({
      startDate: date(range.start),
      endDate: date(range.end),
    }),
    1,
  );
  const customer = created === attempts[2] ? other : renter;
  const stranger = created === attempts[2] ? renter : other;
  const repeated = await reserve(customer.token, input);
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).data.id, hold.id);
  const conflicting = await reserve(customer.token, { ...input, notes: "New" });
  assert.equal(conflicting.status, 409);
  assert.equal((await conflicting.json()).error.code, "REQUEST_ID_REUSED");
  assert.equal(
    (await request("/customer/checkout/" + hold.id, stranger.token)).status,
    404,
  );

  const overlapping = { ...input, requestId: randomUUID() };
  assert.equal((await reserve(stranger.token, overlapping)).status, 409);
  now = new Date(hold.expiresAt);
  const prior = await request("/customer/checkout/" + hold.id, customer.token);
  assert.equal((await prior.json()).data.status, "expired");
  assert.equal((await reserve(stranger.token, overlapping)).status, 201);
});

test("monthly quote bills partial months and disjoint holds share available stock", async (context) => {
  const now = new Date("2090-01-01T17:59:59Z");
  const { account, db, request } = await marketplaceFixture(
    context,
    "checkout_monthly",
    { checkout: { now: () => now } },
  );
  const [renter, owner] = await Promise.all([
    account("Monthly Renter"),
    account("Monthly Owner", "owner"),
  ]);
  await db.collection<Equipment>("equipment").insertOne({
    ...sample,
    category: "photography",
    _id: range.equipmentId,
    ownerId: owner.id,
    ownerName: owner.name,
    status: "approved",
    rentalType: "monthly",
    priceMinor: 111_000,
    units: 2,
    revision: 1,
    featured: false,
    createdAt: now,
    updatedAt: now,
  });
  const monthly = {
    ...range,
    start: "2090-01-01",
    end: "2090-01-31",
    quantity: 1,
  };
  const quote = () =>
    request("/customer/checkout/quote", renter.token, post(monthly));
  const initial = await quote();
  assert.equal(initial.status, 200);
  assert.equal((await initial.json()).data.price.totalMinor, 222_000);
  for (const [start, end] of [
    ["2090-01-01", "2090-01-15"],
    ["2090-01-16", "2090-01-31"],
  ]) {
    const response = await request(
      "/customer/checkout",
      renter.token,
      post({
        ...monthly,
        start,
        end,
        contactNumber: "01700000000",
        deliveryAddress: "Dhaka",
        requestId: randomUUID(),
        expected: {
          rentalType: "monthly",
          unitPriceMinor: 111_000,
          totalMinor: 111_000,
        },
      }),
    );
    assert.equal(response.status, 201);
  }
  assert.equal((await (await quote()).json()).data.availableQuantity, 1);
});

test("checkout rejects a total above the BDT limit without allocating stock", async (context) => {
  const now = new Date("2090-01-01T17:30:00Z");
  const { account, db, request } = await marketplaceFixture(
    context,
    "checkout_total_limit",
    { checkout: { now: () => now } },
  );
  const [renter, other, owner] = await Promise.all([
    account("Limit Renter"),
    account("Limit Other Renter"),
    account("Limit Owner", "owner"),
  ]);
  const equipment = db.collection<Equipment>("equipment");
  const listing = {
    ...sample,
    category: "photography",
    rentalType: "daily",
    ownerId: owner.id,
    ownerName: owner.name,
    status: "approved",
    revision: 1,
    featured: false,
    createdAt: now,
    updatedAt: now,
  } as const;
  await equipment.insertMany([
    { ...listing, _id: "gp-amount", priceMinor: 1_000_000, units: 999 },
    { ...listing, _id: "gp-boundary", priceMinor: 99_999_999, units: 1 },
  ]);

  const selection = {
    equipmentId: "gp-amount",
    start: "2092-01-01",
    end: "2092-12-31",
    quantity: 999,
  };
  const oversized = {
    ...selection,
    contactNumber: "01700000000",
    deliveryAddress: "Dhaka",
    requestId: randomUUID(),
    expected: {
      rentalType: "daily",
      unitPriceMinor: 1_000_000,
      totalMinor: 365_634_000_000,
    },
  };
  for (const [path, inputs] of [
    ["/customer/checkout/quote", selection],
    ["/customer/checkout", oversized],
  ] as const) {
    const response = await request(path, renter.token, post(inputs));
    assert.equal(response.status, 422);
    const { error } = await response.json();
    assert.equal(error.code, "CHECKOUT_TOTAL_UNSUPPORTED");
    assert.match(error.message, /BDT 999,999\.99/);
  }
  assert.equal(await db.collection("checkoutHolds").countDocuments(), 0);

  const reduced = await request(
    "/customer/checkout",
    other.token,
    post({
      ...oversized,
      end: selection.start,
      quantity: 1,
      requestId: randomUUID(),
      expected: { ...oversized.expected, totalMinor: 1_000_000 },
    }),
  );
  assert.equal(reduced.status, 201);

  const boundary = {
    ...selection,
    equipmentId: "gp-boundary",
    end: selection.start,
    quantity: 1,
  };
  const maxQuote = await request(
    "/customer/checkout/quote",
    renter.token,
    post(boundary),
  );
  assert.equal(maxQuote.status, 200);
  assert.equal((await maxQuote.json()).data.price.totalMinor, 99_999_999);
  await equipment.updateOne(
    { _id: boundary.equipmentId },
    { $inc: { priceMinor: 1 } },
  );
  const aboveMax = await request(
    "/customer/checkout/quote",
    renter.token,
    post(boundary),
  );
  assert.equal(aboveMax.status, 422);
  await equipment.updateOne(
    { _id: boundary.equipmentId },
    { $inc: { priceMinor: -1 } },
  );
  const maxReserve = await request(
    "/customer/checkout",
    renter.token,
    post({
      ...oversized,
      ...boundary,
      requestId: randomUUID(),
      expected: {
        rentalType: "daily",
        unitPriceMinor: 99_999_999,
        totalMinor: 99_999_999,
      },
    }),
  );
  assert.equal(maxReserve.status, 201);
});
