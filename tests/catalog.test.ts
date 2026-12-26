import assert from "node:assert/strict";
import test from "node:test";

import { date, marketplaceFixture, sample } from "./marketplace-fixture.js";

test("public MongoDB catalog returns approved records, combined search and stable pages", async (context) => {
  const { account, db, request } = await marketplaceFixture(
    context,
    "gearport_catalog",
  );
  const buyer = await account("Catalog Buyer");
  const owner = await account("Catalog Owner", "owner");
  const equipment = db.collection<Record<string, unknown> & { _id: string }>(
    "equipment",
  );
  const base = {
    ...sample,
    ownerId: owner.id,
    ownerName: owner.name,
    status: "approved",
    featured: true,
    revision: 1,
    createdAt: date("2026-12-24"),
    updatedAt: date("2026-12-24"),
  };
  await equipment.insertMany([
    ...Array.from({ length: 8 }, (_, i) => ({
      ...base,
      _id: "gp-00" + i,
      name: "Sony Camera " + i,
    })),
    { ...base, _id: "gp-pending", status: "pending", city: "Sylhet" },
    { ...base, _id: "gp-rejected", status: "rejected" },
    { ...base, _id: "gp-deleted", deletedAt: date("2026-12-25") },
    {
      ...base,
      _id: "gp-recent",
      featured: false,
      date: date("2026-12-25"),
      createdAt: date("2026-12-25"),
      name: "Portable speaker",
      category: "events",
      area: "Banani",
      rentalType: "weekly",
      priceMinor: 700_000,
      dailyRateMinor: 100_000,
    },
  ]);
  const planned = await request(
    "/equipment?q=SoNy%20Photography&location=dhaka%20dhanmondi&category=photography&rentalType=daily&min=2000&max=2000&sort=price-asc&pageSize=3&page=2",
  );
  assert.equal(planned.status, 200);
  const result = await planned.json();
  assert.deepEqual(result.pagination, {
    page: 2,
    pageSize: 3,
    totalItems: 8,
    totalPages: 3,
  });
  assert.deepEqual(
    result.data.map((item: { id: string }) => item.id),
    ["gp-003", "gp-004", "gp-005"],
  );
  assert.equal(result.data[0].description, undefined);
  assert.equal(result.data[0].ownerId, undefined);
  assert.equal(
    (await (await request("/equipment?q=.%2B")).json()).pagination.totalItems,
    0,
  );
  assert.equal(
    (await (await request("/equipment?q=sylhet")).json()).pagination.totalItems,
    0,
  );
  assert.equal(
    (
      await (
        await request("/equipment?rentalType=weekly&sort=price-asc")
      ).json()
    ).data[0].dailyRate,
    1000,
  );

  const featured = await (await request("/equipment/featured")).json();
  assert.equal(featured.data.length, 6);
  assert.deepEqual(
    featured.data.map((item: { id: string }) => item.id),
    ["gp-000", "gp-001", "gp-002", "gp-003", "gp-004", "gp-005"],
  );
  assert.equal(
    (await (await request("/equipment/recent")).json()).data[0].id,
    "gp-recent",
  );

  assert.equal((await request("/equipment/gp-000")).status, 401);
  const detail = await request("/equipment/gp-000", buyer.token);
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).data.owner, owner.name);
  assert.equal(
    (await request("/equipment/gp-pending", buyer.token)).status,
    404,
  );
  assert.equal(
    (await request("/equipment/gp-deleted", buyer.token)).status,
    404,
  );

  for (const query of [
    "min=3&max=2",
    "page=0",
    "page=1&page=2",
    "pageSize=51",
    "start=2027-02-30&end=2027-03-02",
    "start=2027-01-01",
    "start=2027-02-02&end=2027-01-01",
    "quantity=1.5",
    "available=yes",
    "sort=ownerId",
    "status=pending",
  ]) {
    const response = await request("/equipment?" + query);
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).error.code, "INVALID_INPUT", query);
  }
});

test("availability uses peak concurrent units over inclusive dates and distinguishes expired from unresolved holds", async (context) => {
  const { account, db, request } = await marketplaceFixture(
    context,
    "gearport_availability",
  );
  const customer = await account("Availability Customer");
  const equipment = db.collection<Record<string, unknown> & { _id: string }>(
    "equipment",
  );
  const base = {
    ...sample,
    ownerId: customer.id,
    ownerName: "Local equipment owner",
    status: "approved",
    featured: false,
    revision: 1,
    createdAt: date("2026-12-24"),
    updatedAt: date("2026-12-24"),
  };
  await equipment.insertMany([
    { ...base, _id: "gp-load" },
    { ...base, _id: "gp-clear", units: 2 },
  ]);
  const booking = (start: string, end: string, quantity: number) => ({
    equipmentId: "gp-load",
    startDate: date(start),
    endDate: date(end),
    quantity,
    status: "confirmed",
  });
  await db
    .collection("bookings")
    .insertMany([
      booking("2027-01-10", "2027-01-12", 2),
      booking("2027-01-14", "2027-01-16", 2),
      { ...booking("2027-01-13", "2027-01-15", 9), status: "cancelled" },
    ]);
  await db.collection("checkoutHolds").insertMany([
    {
      ...booking("2027-01-11", "2027-01-11", 5),
      status: "active",
      expiresAt: new Date(Date.now() - 60_000),
    },
    {
      ...booking("2027-01-12", "2027-01-12", 1),
      status: "active",
      expiresAt: new Date(Date.now() + 60_000),
    },
    {
      ...booking("2027-01-15", "2027-01-15", 1),
      status: "processing",
      expiresAt: new Date(Date.now() - 60_000),
    },
    {
      ...booking("2027-01-13", "2027-01-15", 6),
      status: "released",
      expiresAt: new Date(Date.now() + 60_000),
    },
  ]);
  const available = async (start: string, end: string) => {
    const response = await request(
      "/equipment/gp-load?start=" + start + "&end=" + end,
      customer.token,
    );
    assert.equal(response.status, 200);
    return (await response.json()).data.availableQuantity;
  };
  assert.equal(await available("2027-01-11", "2027-01-11"), 1);
  assert.equal(await available("2027-01-11", "2027-01-12"), 0);
  assert.equal(await available("2027-01-13", "2027-01-14"), 1);
  assert.equal(await available("2027-01-15", "2027-01-15"), 0);
  assert.equal(await available("2027-01-17", "2027-01-17"), 3);
  await db
    .collection("checkoutHolds")
    .updateMany({}, { $set: { status: "released" } });
  assert.equal(await available("2027-01-10", "2027-01-16"), 1);

  const narrowed = await request(
    "/equipment?start=2027-01-10&end=2027-01-16&quantity=2&available=1&pageSize=1",
  );
  assert.equal(narrowed.status, 200);
  const matches = await narrowed.json();
  assert.equal(matches.pagination.totalItems, 1);
  assert.equal(matches.data[0].id, "gp-clear");
  const unavailable = await (
    await request(
      "/equipment?start=2027-01-10&end=2027-01-16&quantity=2&available=0",
    )
  ).json();
  assert.equal(unavailable.data[0].id, "gp-load");
  assert.equal(unavailable.data[0].available, false);
});
