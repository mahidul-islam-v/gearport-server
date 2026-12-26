import assert from "node:assert/strict";
import test from "node:test";

import { marketplaceFixture, sample } from "./marketplace-fixture.js";

test("customer favorites are private, idempotent and limited to visible listings", async (context) => {
  const { account, db, request } = await marketplaceFixture(
    context,
    "gearport_favorites",
  );
  const buyer = await account("Favorites Customer");
  const other = await account("Second Customer");
  const owner = await account("Favorites Owner", "owner");
  const administrator = await account("Favorites Admin", "admin");
  const equipment = db.collection<Record<string, unknown> & { _id: string }>(
    "equipment",
  );
  const item = {
    ...sample,
    ownerId: owner.id,
    ownerName: owner.name,
    status: "approved",
    featured: false,
    revision: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await equipment.insertMany([
    { ...item, _id: "gp-001" },
    { ...item, _id: "gp-002" },
    { ...item, _id: "gp-003", status: "pending" },
  ]);

  const path = "/customer/favorites";
  const favorite = path + "/gp-001";
  const post = { method: "POST" };
  const remove = { method: "DELETE" };
  assert.equal((await request(path)).status, 401);
  assert.equal((await request(path, owner.token)).status, 403);
  assert.equal(
    (await request(favorite, administrator.token, post)).status,
    403,
  );
  assert.equal(
    (await request(path + "/gp-003", buyer.token, post)).status,
    404,
  );
  assert.equal(
    (await request(path + "/gp-missing", buyer.token, post)).status,
    404,
  );
  assert.equal(
    (await request(path + "/bad.id", buyer.token, post)).status,
    400,
  );
  assert.equal(
    (await request(path + "?customerId=" + other.id.toHexString(), buyer.token))
      .status,
    400,
  );

  const responses = await Promise.all(
    Array.from({ length: 8 }, () => request(favorite, buyer.token, post)),
  );
  assert.deepEqual(
    responses.map(({ status }) => status),
    Array(8).fill(200),
  );
  assert.deepEqual(await responses[0]?.json(), {
    data: { equipmentId: "gp-001", saved: true },
  });
  const favorites = db.collection("favorites");
  assert.equal(
    await favorites.countDocuments({
      customerId: buyer.id,
      equipmentId: "gp-001",
    }),
    1,
  );
  assert.equal(
    (await request(path + "/gp-002", buyer.token, post)).status,
    200,
  );
  assert.equal((await request(favorite, other.token, post)).status, 200);

  const selected = await (
    await request(path + "?pageSize=1", buyer.token)
  ).json();
  assert.equal(selected.pagination.totalItems, 2);
  assert.equal(selected.data.length, 1);
  assert.equal(typeof selected.data[0].savedAt, "string");
  assert.notEqual(
    (await (await request(path + "?pageSize=1&page=2", buyer.token)).json())
      .data[0].id,
    selected.data[0].id,
  );
  assert.equal(
    (await (await request(path, other.token)).json()).pagination.totalItems,
    1,
  );
  assert.equal(
    (await (await request(favorite, buyer.token)).json()).data.saved,
    true,
  );
  assert.equal(
    (await (await request(path + "/gp-002", other.token)).json()).data.saved,
    false,
  );
  assert.equal((await request(favorite, buyer.token, remove)).status, 204);
  assert.equal((await request(favorite, buyer.token, remove)).status, 204);
  assert.equal(
    (await (await request(favorite, other.token)).json()).data.saved,
    true,
  );

  await equipment.updateOne(
    { _id: "gp-001" },
    { $set: { status: "rejected" } },
  );
  assert.equal(
    (await (await request(path, other.token)).json()).pagination.totalItems,
    0,
  );
  assert.equal(
    (await (await request(favorite, other.token)).json()).data.saved,
    false,
  );
  assert.equal((await request(favorite, other.token, remove)).status, 204);
  assert.equal(await favorites.countDocuments({ customerId: other.id }), 0);
  await db
    .collection("users")
    .updateOne({ _id: buyer.id }, { $set: { role: "owner" } });
  assert.equal((await request(path, buyer.token)).status, 403);
});
