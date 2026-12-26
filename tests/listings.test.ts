import assert from "node:assert/strict";
import test from "node:test";

import { marketplaceFixture, sample } from "./marketplace-fixture.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
  "base64",
);

const { priceMinor, dailyRateMinor, image, ...fields } = sample;
assert.equal(priceMinor, dailyRateMinor);
const listingForm = { ...fields, price: priceMinor / 100 };
const json = (method: string, data: unknown) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(data),
});
const photo = (body: Buffer = png, type = "image/png") => ({
  method: "POST",
  headers: { "Content-Type": type },
  body: new Uint8Array(body),
});

test("listing photos are owner-bound and all listing and moderation paths enforce current role and revision", async (context) => {
  let uploads = 0;
  const { account, db, request } = await marketplaceFixture(
    context,
    "gearport_listing",
    {
      imageUpload: {
        key: "local-provider-test",
        async fetcher(url, init) {
          assert.equal(new URL(String(url)).hostname, "api.imgbb.com");
          assert.equal(init?.redirect, "error");
          assert.ok(init?.body instanceof FormData);
          const body = init.body;
          assert.equal(
            new URL(String(url)).searchParams.get("key"),
            "local-provider-test",
          );
          const file = body.get("image");
          assert.ok(file instanceof File);
          assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
          uploads++;
          return Response.json({
            success: true,
            data: { image: { url: "https://i.ibb.co/fixture/picture.png" } },
          });
        },
      },
    },
  );
  const owner = await account("Listing Owner", "owner");
  const other = await account("Second Owner", "owner");
  const buyer = await account("Listing Customer");
  const admin = await account("Listing Admin", "admin");

  const uploadRoute = "/owner/equipment/photos";
  assert.equal((await request(uploadRoute, undefined, photo())).status, 401);
  assert.equal((await request(uploadRoute, buyer.token, photo())).status, 403);
  assert.equal(
    (await request(uploadRoute, owner.token, photo(png, "image/svg+xml")))
      .status,
    415,
  );
  assert.equal(
    (await request(uploadRoute, owner.token, photo(Buffer.from("fake.png"))))
      .status,
    400,
  );
  assert.equal(
    (
      await request(
        uploadRoute,
        owner.token,
        photo(Buffer.alloc(5 * 1024 * 1024 + 1)),
      )
    ).status,
    413,
  );
  assert.equal(uploads, 0);
  const uploaded = await request(uploadRoute, owner.token, photo());
  assert.equal(uploaded.status, 201);
  const photoId = (await uploaded.json()).data.photoId;
  assert.equal(uploads, 1);

  const route = "/owner/equipment";
  const input = { ...listingForm, photoId };
  assert.equal(
    (await request(route, buyer.token, json("POST", input))).status,
    403,
  );
  assert.equal(
    (
      await request(
        route,
        owner.token,
        json("POST", { ...input, status: "approved" }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await request(
        route,
        owner.token,
        json("POST", { ...input, ownerId: other.id }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await request(
        route,
        owner.token,
        json("POST", { ...input, price: 0.001 }),
      )
    ).status,
    400,
  );
  assert.equal(
    (await request(route, other.token, json("POST", input))).status,
    409,
  );
  const created = await request(route, owner.token, json("POST", input));
  assert.equal(created.status, 201);
  const { data: item } = await created.json();
  assert.equal(item.status, "pending");
  assert.equal(item.revision, 1);
  assert.equal(item.owner, owner.name);
  assert.equal(item.image.src, "https://i.ibb.co/fixture/picture.png");
  const ownItem = route + "/" + item.id;
  const publicItem = "/equipment/" + item.id;
  const adminItem = "/admin/equipment/" + item.id;
  const review = adminItem + "/moderation";

  assert.equal(
    (await request(route, owner.token, json("POST", input))).status,
    409,
  );
  assert.equal((await request(publicItem, buyer.token)).status, 404);
  assert.equal((await request(ownItem, other.token)).status, 404);
  assert.equal(
    (
      await request(
        ownItem,
        other.token,
        json("PATCH", { revision: 1, terms: "Changed" }),
      )
    ).status,
    404,
  );
  assert.equal(
    (await request(ownItem + "?revision=1", other.token, { method: "DELETE" }))
      .status,
    404,
  );
  assert.equal(
    (await request(ownItem, owner.token, json("PATCH", { revision: 1, image })))
      .status,
    400,
  );
  assert.equal(
    (
      await request(
        review,
        owner.token,
        json("PATCH", { revision: 1, status: "approved" }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        review,
        admin.token,
        json("PATCH", { revision: 1, status: "rejected" }),
      )
    ).status,
    400,
  );

  const inventory = await request(
    route + "?q=sony&status=pending&pageSize=1",
    owner.token,
  );
  assert.equal((await inventory.json()).pagination.totalItems, 1);
  assert.equal(
    (await (await request(route, other.token)).json()).pagination.totalItems,
    0,
  );
  const queue = await request("/admin/equipment?status=pending", admin.token);
  assert.equal((await queue.json()).data[0].owner, owner.name);
  const rejected = await request(
    review,
    admin.token,
    json("PATCH", {
      revision: 1,
      status: "rejected",
      reason: "Show the ports.",
    }),
  );
  assert.equal(rejected.status, 200);
  assert.equal(
    (await rejected.json()).data.moderation.reason,
    "Show the ports.",
  );

  const revised = await request(
    ownItem,
    owner.token,
    json("PATCH", {
      revision: 2,
      description: "Camera kit with both ports documented.",
    }),
  );
  assert.equal(revised.status, 200);
  assert.equal((await revised.json()).data.status, "pending");
  const approved = await request(
    review,
    admin.token,
    json("PATCH", { revision: 3, status: "approved" }),
  );
  assert.equal(approved.status, 200);
  assert.equal((await request(publicItem, buyer.token)).status, 200);

  const same = await request(
    ownItem,
    owner.token,
    json("PATCH", { revision: 4, price: 2000 }),
  );
  assert.equal(same.status, 200);
  assert.equal((await same.json()).data.revision, 4);
  const updates = await Promise.all([
    request(ownItem, owner.token, json("PATCH", { revision: 4, price: 2200 })),
    request(
      adminItem,
      admin.token,
      json("PATCH", { revision: 4, brand: "Sony Alpha" }),
    ),
  ]);
  assert.deepEqual(updates.map(({ status }) => status).sort(), [200, 409]);
  const afterEdit = await (await request(adminItem, admin.token)).json();
  assert.equal(afterEdit.data.status, "pending");
  assert.equal((await request(publicItem, buyer.token)).status, 404);
  assert.equal(
    (
      await request(
        review,
        admin.token,
        json("PATCH", { revision: 4, status: "approved" }),
      )
    ).status,
    409,
  );

  await db
    .collection("users")
    .updateOne({ _id: owner.id }, { $set: { role: "customer" } });
  assert.equal((await request(ownItem, owner.token)).status, 403);
  assert.equal(
    (
      await request(adminItem + "?revision=5", admin.token, {
        method: "DELETE",
      })
    ).status,
    204,
  );
  assert.equal((await request(adminItem, admin.token)).status, 404);
});

test("rejected uploads and active reservations leave equipment and historical bookings intact", async (context) => {
  let providerFailure = false;
  const { account, db, request } = await marketplaceFixture(
    context,
    "gearport_listing_guards",
    {
      imageUpload: {
        key: "local-provider-test",
        async fetcher() {
          return Response.json({
            success: true,
            data: {
              image: {
                url: providerFailure
                  ? "https://untrusted.example/picture.png"
                  : "https://i.ibb.co/fixture/picture.png",
              },
            },
          });
        },
      },
    },
  );
  const owner = await account("Guarded Owner", "owner");
  const admin = await account("Guarded Admin", "admin");
  const upload = "/owner/equipment/photos";
  providerFailure = true;
  assert.equal((await request(upload, owner.token, photo())).status, 502);
  assert.equal(await db.collection("equipmentPhotos").countDocuments(), 0);
  providerFailure = false;
  const photoId = (await (await request(upload, owner.token, photo())).json())
    .data.photoId;
  const created = await request(
    "/owner/equipment",
    owner.token,
    json("POST", { ...listingForm, photoId }),
  );
  assert.equal(created.status, 201);
  const {
    data: { id },
  } = await created.json();
  const ownerRoute = "/owner/equipment/" + id;
  const adminRoute = "/admin/equipment/" + id;
  assert.equal(
    (
      await request(
        adminRoute + "/moderation",
        admin.token,
        json("PATCH", { revision: 1, status: "approved" }),
      )
    ).status,
    200,
  );

  const startDate = new Date("2099-01-01");
  const endDate = new Date("2099-01-02");
  const holds = db.collection("checkoutHolds");
  const booking = { equipmentId: id, startDate, endDate, quantity: 2 };
  const { insertedId: holdId } = await holds.insertOne({
    ...booking,
    status: "active",
    expiresAt: new Date(Date.now() + 60_000),
  });
  const remove = { method: "DELETE" };
  assert.equal(
    (await request(ownerRoute + "?revision=2", owner.token, remove)).status,
    409,
  );
  assert.equal(
    (
      await request(
        adminRoute + "/moderation",
        admin.token,
        json("PATCH", {
          revision: 2,
          status: "rejected",
          reason: "Review required.",
        }),
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await request(
        adminRoute,
        admin.token,
        json("PATCH", { revision: 2, units: 1 }),
      )
    ).status,
    409,
  );
  await holds.updateOne(
    { _id: holdId },
    { $set: { status: "processing", expiresAt: new Date(0) } },
  );
  assert.equal(
    (await request(ownerRoute + "?revision=2", owner.token, remove)).status,
    409,
  );
  await holds.updateOne({ _id: holdId }, { $set: { status: "active" } });

  const bookings = db.collection("bookings");
  const { insertedId: bookingId } = await bookings.insertOne({
    ...booking,
    status: "confirmed",
  });
  assert.equal(
    (
      await request(
        ownerRoute,
        owner.token,
        json("PATCH", { revision: 2, units: 1 }),
      )
    ).status,
    409,
  );
  await bookings.updateOne(
    { _id: bookingId },
    { $set: { status: "completed" } },
  );
  assert.equal(
    (await request(ownerRoute + "?revision=2", owner.token, remove)).status,
    204,
  );
  assert.equal((await request(ownerRoute, owner.token)).status, 404);
  assert.equal(
    (await bookings.findOne({ _id: bookingId }))?.status,
    "completed",
  );
  const history = await db
    .collection<Record<string, unknown> & { _id: string }>("equipment")
    .findOne({ _id: id });
  assert.ok(history?.deletedAt instanceof Date);
  assert.equal(history?.name, listingForm.name);
});

test("equipment mutations and future checkout allocation use the same transaction lock", async (context) => {
  const { account, db, request } = await marketplaceFixture(
    context,
    "gearport_inventory_lock",
  );
  const { availableUnits, withEquipmentInventory } =
    await import("../src/marketplace/inventory.js");
  const owner = await account("Race Owner", "owner");
  const equipment = db.collection<Record<string, unknown> & { _id: string }>(
    "equipment",
  );
  const item = {
    ...sample,
    units: 1,
    ownerId: owner.id,
    ownerName: owner.name,
    status: "approved",
    featured: false,
    revision: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await equipment.insertMany([
    { ...item, _id: "gp-checkout" },
    { ...item, _id: "gp-deleterace" },
  ]);
  const range = {
    startDate: new Date("2099-01-01"),
    endDate: new Date("2099-01-02"),
  };
  const reserve = (id: string) =>
    withEquipmentInventory(db, id, async (item, session) => {
      const now = new Date();
      if (
        item.status !== "approved" ||
        !(await availableUnits(db, id, range, now, session))
      )
        return false;
      await db.collection("checkoutHolds").insertOne(
        {
          equipmentId: id,
          ...range,
          status: "active",
          quantity: 1,
          expiresAt: new Date(now.getTime() + 30 * 60_000),
        },
        { session },
      );
      return true;
    });
  const competingBuyers = await Promise.all([
    reserve("gp-checkout"),
    reserve("gp-checkout"),
  ]);
  assert.deepEqual(competingBuyers.sort(), [false, true]);
  assert.equal(
    await db
      .collection("checkoutHolds")
      .countDocuments({ equipmentId: "gp-checkout" }),
    1,
  );

  const [checkout, removal] = await Promise.all([
    reserve("gp-deleterace"),
    request("/owner/equipment/gp-deleterace?revision=1", owner.token, {
      method: "DELETE",
    }),
  ]);
  assert.equal(removal.status, checkout ? 409 : 204);
  assert.equal(
    await db
      .collection("checkoutHolds")
      .countDocuments({ equipmentId: "gp-deleterace" }),
    checkout ? 1 : 0,
  );
});
