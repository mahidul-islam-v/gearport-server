import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import type { Equipment } from "../src/marketplace/equipment.js";
import { marketplaceFixture, sample } from "./marketplace-fixture.js";
import { stripeFixture } from "./stripe-fixture.js";

test("booking history scopes records and cancellation preserves the paid transaction", async (context) => {
  const stripe = await stripeFixture(context);
  const now = new Date("2090-01-01T17:30:00Z");
  const { account, db, request } = await marketplaceFixture(
    context,
    "booking_history",
    {
      checkout: { now: () => now, provider: stripe.provider },
    },
  );
  const [customer, other, owner, otherOwner, admin] = await Promise.all([
    account("History Customer"),
    account("History Other Customer"),
    account("History Owner", "owner"),
    account("History Other Owner", "owner"),
    account("History Admin", "admin"),
  ]);
  const equipment = {
    ...sample,
    category: "photography",
    rentalType: "daily",
    status: "approved",
    units: 1,
    revision: 1,
    featured: false,
    createdAt: now,
    updatedAt: now,
  } as const;
  await db.collection<Equipment>("equipment").insertMany([
    {
      ...equipment,
      _id: "gp-historyfirst",
      ownerId: owner.id,
      ownerName: owner.name,
    },
    {
      ...equipment,
      _id: "gp-historysecond",
      ownerId: otherOwner.id,
      ownerName: otherOwner.name,
    },
  ]);
  const bookingInput = (equipmentId: string) => ({
    equipmentId,
    start: "2090-01-02",
    end: "2090-01-04",
    quantity: 1,
    contactNumber: "01700000000",
    deliveryAddress: "Dhanmondi, Dhaka",
    notes: "Please call before arriving.",
    requestId: randomUUID(),
    expected: {
      rentalType: "daily",
      unitPriceMinor: 200_000,
      totalMinor: 600_000,
    },
  });
  const json = (body: unknown, method = "POST") => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const reserve = (body: ReturnType<typeof bookingInput>, token: string) =>
    request("/customer/checkout", token, json(body));
  async function confirm(token: string, equipmentId: string) {
    const response = await reserve(bookingInput(equipmentId), token);
    assert.equal(response.status, 201);
    const { id } = (await response.json()).data;
    const checkout = await request(
      "/customer/checkout/" + id + "/session",
      token,
      { method: "POST" },
    );
    assert.equal(checkout.status, 200);
    const session = [...stripe.sessions.values()].at(-1)!;
    stripe.settle(session);
    assert.equal(
      (await request("/webhooks/stripe", undefined, stripe.event(session)))
        .status,
      200,
    );
    return { id: id as string, session };
  }

  const first = await confirm(customer.token, "gp-historyfirst");
  const second = await confirm(other.token, "gp-historysecond");
  assert.equal((await request("/admin/bookings")).status, 401);
  assert.equal((await request("/admin/bookings", owner.token)).status, 403);
  for (const [role, identity, expected] of [
    ["customer", customer, first.id],
    ["customer", other, second.id],
    ["owner", owner, first.id],
    ["owner", otherOwner, second.id],
  ] as const) {
    const list = await request("/" + role + "/bookings", identity.token);
    assert.equal(list.status, 200);
    const { data, pagination } = await list.json();
    assert.equal(pagination.totalItems, 1);
    assert.equal(data[0].id, expected);
    assert.equal(data[0].deliveryAddress, undefined);
    assert.equal(data[0].paymentStatus, "paid");
    const foreign = expected === first.id ? second.id : first.id;
    assert.equal(
      (await request("/" + role + "/bookings/" + foreign, identity.token))
        .status,
      404,
    );
  }

  const adminList = await request(
    "/admin/bookings?page=2&pageSize=1",
    admin.token,
  );
  assert.equal(adminList.status, 200);
  const { data, pagination } = await adminList.json();
  assert.equal(pagination.totalItems, 2);
  assert.equal(pagination.totalPages, 2);
  assert.equal(data.length, 1);
  const adminPath = "/admin/bookings/" + first.id;
  const booking = (await (await request(adminPath, admin.token)).json()).data;
  assert.equal(booking.deliveryAddress, "Dhanmondi, Dhaka");
  assert.equal(booking.contactNumber, "01700000000");
  assert.equal(booking.notes, "Please call before arriving.");
  assert.equal(booking.price.totalMinor, 600_000);
  assert.equal(booking.status, "confirmed");
  assert.deepEqual(booking.allowedTransitions, ["cancelled"]);
  assert.equal(booking.stripeSessionId, undefined);
  const filtered = await request(
    "/admin/bookings?q=" + booking.reference + "&status=confirmed",
    admin.token,
  );
  assert.deepEqual(
    (await filtered.json()).data.map((record: { id: string }) => record.id),
    [first.id],
  );
  assert.equal(
    (await request("/admin/bookings?pageSize=1000", admin.token)).status,
    400,
  );
  assert.equal(
    (
      await request(
        adminPath,
        customer.token,
        json({ status: "cancelled" }, "PATCH"),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        adminPath,
        admin.token,
        json({ status: "completed" }, "PATCH"),
      )
    ).status,
    400,
  );
  assert.equal(
    (await reserve(bookingInput("gp-historyfirst"), other.token)).status,
    409,
  );
  const cancel = () =>
    request(adminPath, admin.token, json({ status: "cancelled" }, "PATCH"));
  const cancellations = await Promise.all([cancel(), cancel()]);
  for (const response of cancellations) {
    assert.equal(response.status, 200);
    const canceled = (await response.json()).data;
    assert.equal(canceled.status, "cancelled");
    assert.equal(canceled.paymentStatus, "paid");
    assert.deepEqual(canceled.allowedTransitions, []);
  }
  assert.equal(
    (await reserve(bookingInput("gp-historyfirst"), other.token)).status,
    201,
  );
  assert.equal(
    (await request("/webhooks/stripe", undefined, stripe.event(first.session)))
      .status,
    200,
  );
  assert.equal(await db.collection("bookings").countDocuments(), 2);
  assert.equal(await db.collection("payments").countDocuments(), 2);
  const checkoutStatus = (
    await (
      await request("/customer/checkout/" + first.id, customer.token)
    ).json()
  ).data;
  assert.equal(checkoutStatus.booking.status, "cancelled");
  const customerDetail = (
    await (
      await request("/customer/bookings/" + first.id, customer.token)
    ).json()
  ).data;
  assert.equal(customerDetail.status, "cancelled");
  assert.equal(customerDetail.paymentStatus, "paid");
});
