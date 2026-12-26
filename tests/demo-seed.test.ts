import assert from "node:assert/strict";
import test from "node:test";

import { date, marketplaceFixture, sample } from "./marketplace-fixture.js";

test("the explicit local demo seed preserves edits, uses approved assets and requires a real owner", async (context) => {
  const { account, db, request } = await marketplaceFixture(
    context,
    "gearport_demo_fixture",
  );
  const owner = await account("Demo Owner", "owner");
  const customer = await account("Demo Customer");
  const { seedDemoCatalog, localDemoUri } =
    await import("../src/marketplace/demo-seed.js");
  assert.throws(() =>
    localDemoUri("mongodb+srv://example.test/", db.databaseName),
  );
  assert.throws(() =>
    localDemoUri("mongodb://10.0.0.1:27017/", db.databaseName),
  );
  assert.throws(() => localDemoUri("mongodb://127.0.0.1:27017/", "gearport"));
  assert.throws(() =>
    localDemoUri("mongodb://127.0.0.1:27017,10.0.0.1:27017/", db.databaseName),
  );
  assert.equal(
    new URL(
      localDemoUri(
        "mongodb://127.0.0.1:27017/?replicaSet=rs0",
        db.databaseName,
      ),
    ).searchParams.get("directConnection"),
    "true",
  );
  await assert.rejects(seedDemoCatalog(db, customer.id));
  assert.equal(await seedDemoCatalog(db, owner.id), 8);
  const featured = await (await request("/equipment/featured")).json();
  const recent = await (await request("/equipment/recent")).json();
  assert.deepEqual(
    featured.data.map((item: typeof sample & { id: string }) => item.id),
    ["gp-007", "gp-008", "gp-009", "gp-010", "gp-011", "gp-012"],
  );
  assert.equal(featured.data[0].image.src, "/images/equipment/catalog-0.jpg");
  assert.deepEqual(
    recent.data.map((item: typeof sample & { id: string }) => item.id),
    ["gp-013", "gp-014"],
  );
  assert.equal(recent.data[1].available, false);
  const detail = await (
    await request(
      "/equipment/gp-007?start=2027-01-12&end=2027-01-14&quantity=3",
      customer.token,
    )
  ).json();
  assert.equal(detail.data.price, 2000);
  assert.equal(detail.data.availableQuantity, 2);
  assert.equal(detail.data.available, false);

  await db
    .collection<{ _id: string }>("equipment")
    .updateOne({ _id: "gp-007" }, { $set: { deletedAt: date("2027-01-01") } });
  assert.equal(await seedDemoCatalog(db, owner.id), 0);
  assert.equal(
    (await request("/equipment/gp-007", customer.token)).status,
    404,
  );
});
