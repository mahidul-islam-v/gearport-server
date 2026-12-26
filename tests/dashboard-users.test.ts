import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import type { Equipment } from "../src/marketplace/equipment.js";
import { marketplaceFixture, sample } from "./marketplace-fixture.js";

test("Admin users and role changes enforce live authorization and versioned intent", async (context) => {
  const { account, db, request, restartApi } = await marketplaceFixture(
    context,
    "dashboard_users",
  );
  const firstAdmin = await account("Nadia Admin", "admin");
  const secondAdmin = await account("Other Admin", "admin");
  const customer = await account("Joya Customer");
  const owner = await account("Farhan Owner", "owner");
  const users = db.collection("users");
  await users.updateOne(
    { _id: customer.id },
    {
      $set: {
        name: "Joya [Camera]+ Customer",
        phone: "+8801700000000",
        address: "Dhanmondi, Dhaka",
      },
    },
  );
  const list = (token?: string, query = "") =>
    request("/admin/users" + query, token);
  const patch = (token: string, id: string, body: unknown) =>
    request("/admin/users/" + id + "/role", token, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const change = (
    token: string,
    id: { toHexString(): string },
    role: string,
    expectedRoleVersion = 0,
  ) => patch(token, id.toHexString(), { role, expectedRoleVersion });

  assert.equal((await list()).status, 401);
  assert.equal((await list(owner.token)).status, 403);
  assert.equal((await list(firstAdmin.token, "?pageSize=51")).status, 400);
  assert.equal((await list(firstAdmin.token, "?role=all")).status, 400);

  const page = await list(firstAdmin.token, "?role=admin&pageSize=1&page=2");
  assert.equal(page.status, 200);
  const admins = await page.json();
  assert.deepEqual(admins.pagination, {
    page: 2,
    pageSize: 1,
    totalItems: 2,
    totalPages: 2,
  });
  assert.equal(admins.data[0].id, firstAdmin.id.toHexString());
  assert.equal(admins.data[0].isCurrentUser, true);
  assert.ok(Date.parse(admins.data[0].createdAt));

  const match = await list(
    firstAdmin.token,
    "?q=" + encodeURIComponent("[CAMERA]+"),
  );
  const matches = await match.json();
  assert.equal(matches.pagination.totalItems, 1);
  assert.equal(matches.data[0].id, customer.id.toHexString());
  assert.equal(matches.data[0].roleVersion, 0);
  assert.equal(matches.data[0].isCurrentUser, false);
  assert.equal(matches.data[0].phone, undefined);
  assert.equal(matches.data[0].emailVerified, undefined);
  const email = await list(firstAdmin.token, "?q=farhan.owner@example.test");
  assert.equal((await email.json()).data[0].id, owner.id.toHexString());
  const empty = await list(firstAdmin.token, "?q=does-not-match");
  assert.deepEqual((await empty.json()).data, []);

  const profile = await request("/me", customer.token);
  assert.equal(profile.status, 200);
  assert.equal((await profile.json()).data.phone, "+8801700000000");
  const byId = await request(
    "/users/" + customer.id.toHexString(),
    customer.token,
  );
  assert.equal((await byId.json()).data.address, "Dhanmondi, Dhaka");
  assert.equal(
    (await request("/users/" + customer.id.toHexString(), owner.token)).status,
    403,
  );

  assert.equal((await change(customer.token, owner.id, "admin")).status, 403);
  assert.equal(
    (
      await patch(firstAdmin.token, "invalid", {
        role: "owner",
        expectedRoleVersion: 0,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await patch(firstAdmin.token, customer.id.toHexString(), {
        role: "owner",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await patch(firstAdmin.token, customer.id.toHexString(), {
        role: "owner",
        expectedRoleVersion: 0,
        email: "override@example.test",
      })
    ).status,
    400,
  );
  assert.equal(
    (await change(firstAdmin.token, customer.id, "root")).status,
    400,
  );
  assert.equal(
    (
      await patch(firstAdmin.token, "000000000000000000000001", {
        role: "owner",
        expectedRoleVersion: 0,
      })
    ).status,
    404,
  );

  const promoted = await change(firstAdmin.token, customer.id, "owner");
  assert.equal(promoted.status, 200);
  const update = (await promoted.json()).data;
  assert.equal(update.previousRole, "customer");
  assert.equal(update.user.role, "owner");
  assert.equal(update.user.roleVersion, 1);
  assert.deepEqual(update.changedBy, {
    id: firstAdmin.id.toHexString(),
    name: firstAdmin.name,
  });
  assert.equal(update.changed, true);
  assert.equal(
    (await request("/dashboard/customer", customer.token)).status,
    403,
  );
  assert.equal((await request("/dashboard/owner", customer.token)).status, 200);
  const stale = await change(firstAdmin.token, customer.id, "owner");
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, "ROLE_CHANGED");
  const unchanged = await change(firstAdmin.token, customer.id, "owner", 1);
  assert.equal(unchanged.status, 200);
  const noChange = (await unchanged.json()).data;
  assert.equal(noChange.changed, false);
  assert.equal(noChange.user.roleVersion, 1);

  await restartApi();
  assert.equal(
    (await change(secondAdmin.token, customer.id, "customer", 1)).status,
    200,
  );
  assert.equal(
    (await change(firstAdmin.token, customer.id, "admin")).status,
    409,
  );
  const simultaneous = await Promise.all([
    change(firstAdmin.token, firstAdmin.id, "customer"),
    change(secondAdmin.token, secondAdmin.id, "customer"),
  ]);
  assert.deepEqual(simultaneous.map(({ status }) => status).sort(), [200, 409]);
  const conflict = simultaneous.find(({ status }) => status === 409)!;
  assert.equal((await conflict.json()).error.code, "LAST_ADMIN");
  const survivor = simultaneous[0]!.status === 409 ? firstAdmin : secondAdmin;
  const demoted = simultaneous[0]!.status === 200 ? firstAdmin : secondAdmin;
  assert.equal(await users.countDocuments({ role: "admin" }), 1);
  assert.equal((await list(demoted.token)).status, 403);

  assert.equal(
    (await change(survivor.token, demoted.id, "admin", 1)).status,
    200,
  );
  const crossDemotions = await Promise.all([
    change(survivor.token, demoted.id, "owner", 2),
    change(demoted.token, survivor.id, "owner"),
  ]);
  assert.deepEqual(
    crossDemotions.map(({ status }) => status).sort(),
    [200, 403],
  );
  const finalAdmin = crossDemotions[0]!.status === 200 ? survivor : demoted;
  assert.equal(await users.countDocuments({ role: "admin" }), 1);
  await db.command({
    collMod: "users",
    validator: { $nor: [{ _id: owner.id, role: "admin" }] },
  });
  const failed = await change(finalAdmin.token, owner.id, "admin");
  assert.equal(failed.status, 503);
  const unchangedOwner = await users.findOne({ _id: owner.id });
  assert.equal(unchangedOwner?.role, "owner");
  assert.equal(unchangedOwner?.roleVersion, undefined);
  await db.command({ collMod: "users", validator: {} });
  assert.equal(
    (await change(finalAdmin.token, owner.id, "customer")).status,
    200,
  );
  await db.collection("sessions").deleteMany({ userId: finalAdmin.id });
  assert.equal((await list(finalAdmin.token)).status, 401);
  assert.equal(
    (await change(finalAdmin.token, customer.id, "admin", 2)).status,
    401,
  );
});

test("role changes preserve prior rentals and prevent a former Owner renting their own listing", async (context) => {
  const now = new Date("2090-01-01T12:00:00Z");
  const { account, db, request } = await marketplaceFixture(
    context,
    "dashboard_role_checkout",
    { checkout: { now: () => now } },
  );
  const [admin, owner, customer] = await Promise.all([
    account("Role Admin", "admin"),
    account("Role Owner", "owner"),
    account("Role Customer"),
  ]);
  const itemId = "gp-formerowner";
  await db.collection<Equipment>("equipment").insertOne({
    ...sample,
    category: "photography",
    rentalType: "daily",
    _id: itemId,
    ownerId: owner.id,
    ownerName: owner.name,
    status: "approved",
    featured: false,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  const json = (body: unknown, method = "POST") => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const selection = {
    equipmentId: itemId,
    start: "2090-01-02",
    end: "2090-01-02",
    quantity: 1,
  };
  const rental = {
    ...selection,
    contactNumber: "01700000000",
    deliveryAddress: "Dhanmondi, Dhaka",
    requestId: randomUUID(),
    expected: {
      rentalType: "daily",
      totalMinor: 200_000,
      unitPriceMinor: 200_000,
    },
  };
  const hold = await request(
    "/customer/checkout",
    customer.token,
    json(rental),
  );
  assert.equal(hold.status, 201);
  const holdId = (await hold.json()).data.id;
  const change = (id: string, role: string, expectedRoleVersion: number) =>
    request(
      "/admin/users/" + id + "/role",
      admin.token,
      json({ role, expectedRoleVersion }, "PATCH"),
    );

  assert.equal(
    (await change(owner.id.toHexString(), "customer", 0)).status,
    200,
  );
  assert.equal(
    (await request("/customer/checkout/quote", owner.token, json(selection)))
      .status,
    403,
  );
  const ownRental = await request(
    "/customer/checkout",
    owner.token,
    json(rental),
  );
  assert.equal(ownRental.status, 403);
  assert.equal((await ownRental.json()).error.code, "OWN_EQUIPMENT");
  assert.equal(
    (await request("/customer/checkout/" + holdId, owner.token)).status,
    404,
  );
  assert.equal(await db.collection("checkoutHolds").countDocuments(), 1);
  assert.equal(
    await db.collection("equipment").countDocuments({ ownerId: owner.id }),
    1,
  );

  assert.equal(
    (await change(customer.id.toHexString(), "owner", 0)).status,
    200,
  );
  assert.equal(
    (await request("/customer/checkout/" + holdId, customer.token)).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/customer/checkout/" + holdId + "/session",
        customer.token,
        { method: "POST" },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/customer/checkout/" + holdId + "/reconcile",
        customer.token,
        json({ cancel: true }),
      )
    ).status,
    403,
  );
  assert.equal(
    (await change(customer.id.toHexString(), "customer", 1)).status,
    200,
  );
  assert.equal(
    (await request("/customer/checkout/" + holdId, customer.token)).status,
    200,
  );
});
