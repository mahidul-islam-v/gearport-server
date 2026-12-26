import assert from "node:assert/strict";
import { test } from "node:test";

import { ObjectId } from "mongodb";

import type { Equipment } from "../src/marketplace/equipment.js";
import type { Booking, Payment } from "../src/transactions/payments.js";
import { date, marketplaceFixture, sample } from "./marketplace-fixture.js";

test("dashboard summaries use scoped records and Dhaka reporting months", async (context) => {
  const now = new Date("2027-01-01T18:00:00Z"); // January 2 in Dhaka
  const { account, db, request } = await marketplaceFixture(
    context,
    "dashboard_overview",
    { checkout: { now: () => now }, mongoTestCommands: true },
  );
  const [customer, otherCustomer, owner, otherOwner, admin] = await Promise.all(
    [
      account("Dashboard Customer"),
      account("Dashboard Other Customer"),
      account("Dashboard Owner", "owner"),
      account("Dashboard Other Owner", "owner"),
      account("Dashboard Admin", "admin"),
    ],
  );
  const overview = (role: string, token?: string) =>
    request("/dashboard/" + role + "/overview", token);
  async function data(role: string, token: string) {
    const response = await overview(role, token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return (await response.json()).data;
  }
  assert.equal((await overview("admin")).status, 401);
  assert.equal((await overview("admin", customer.token)).status, 403);
  assert.equal((await overview("owner", admin.token)).status, 403);
  assert.equal((await overview("customer", owner.token)).status, 403);
  assert.equal(
    (
      await request(
        "/dashboard/owner/overview?ownerId=" + otherOwner.id,
        owner.token,
      )
    ).status,
    400,
  );

  const months = [
    "2026-08",
    "2026-09",
    "2026-10",
    "2026-11",
    "2026-12",
    "2027-01",
  ];
  assert.deepEqual(await data("customer", customer.token), {
    upcomingRentals: 0,
    completedRentals: 0,
    favorites: 0,
    upcomingRental: null,
    recentFavorites: [],
  });
  const emptyOwner = await data("owner", owner.token);
  assert.deepEqual(emptyOwner, {
    listedEquipment: 0,
    listingStatuses: { approved: 0, pending: 0, rejected: 0 },
    completedRentals: 0,
    totalEarningsMinor: 0,
    currentMonthEarningsMinor: 0,
    monthlyEarnings: months.map((month) => ({ month, amountMinor: 0 })),
    nextRental: null,
    currency: "BDT",
  });
  const emptyAdmin = await data("admin", admin.token);
  assert.equal(emptyAdmin.totalUsers, 5);
  assert.equal(emptyAdmin.totalEquipment, 0);
  assert.equal(emptyAdmin.totalBookings, 0);
  assert.equal(emptyAdmin.pendingApprovals, 0);
  assert.deepEqual(emptyAdmin.rentalActivity, {
    confirmed: 0,
    inProgress: 0,
    completed: 0,
    cancelled: 0,
  });
  assert.equal(emptyAdmin.totalRevenueMinor, 0);
  assert.deepEqual(
    emptyAdmin.monthlyBookings,
    months.map((month) => ({ month, count: 0 })),
  );
  assert.equal(emptyAdmin.nextPendingListing, null);

  const item = (
    id: string,
    status: Equipment["status"],
    createdAt = now,
    seller = owner,
  ): Equipment => ({
    ...sample,
    _id: id,
    name: id,
    rentalType: "daily",
    category: "photography",
    ownerId: seller.id,
    ownerName: seller.name,
    status,
    featured: false,
    revision: 1,
    createdAt,
    updatedAt: now,
  });
  const a = item("gp-dashboarda", "approved");
  const b = item("gp-dashboardb", "approved", now, otherOwner);
  const pending = item("gp-dashboardpending", "pending", date("2026-11-10"));
  const archived = {
    ...item("gp-dashboardarchived", "approved"),
    deletedAt: now,
  };
  await db
    .collection<Equipment>("equipment")
    .insertMany([
      a,
      b,
      pending,
      archived,
      item("gp-dashboardrejected", "rejected"),
      item("gp-dashboardlater", "pending", now, otherOwner),
    ]);
  await db.collection("favorites").insertMany([
    { equipmentId: b._id, customerId: customer.id, savedAt: now },
    {
      equipmentId: a._id,
      customerId: customer.id,
      savedAt: date("2026-12-22"),
    },
    { equipmentId: archived._id, customerId: customer.id, savedAt: now },
    { equipmentId: pending._id, customerId: customer.id, savedAt: now },
    { equipmentId: a._id, customerId: otherCustomer.id, savedAt: now },
  ]);

  const bookings = db.collection<Booking>("bookings");
  const payments = db.collection<Payment>("payments");
  async function booking(
    status: Booking["status"],
    start: string,
    end: string,
    createdAt: Date,
    amountMinor?: number,
    parties = { listing: a, renter: customer },
    verifiedAt = createdAt,
  ) {
    const { listing, renter } = parties;
    const rental: Booking = {
      _id: new ObjectId(),
      equipmentId: listing._id,
      equipment: {
        name: listing.name,
        area: listing.area,
        city: listing.city,
        image: listing.image,
        terms: listing.terms,
      },
      ownerId: listing.ownerId,
      ownerName: listing.ownerName,
      customerId: renter.id,
      customerName: renter.name,
      startDate: date(start),
      endDate: date(end),
      quantity: 1,
      price: {
        currency: "BDT",
        rentalType: "daily",
        durationDays: 1,
        billingPeriods: 1,
        unitPriceMinor: 200_000,
        totalMinor: 200_000,
      },
      contactNumber: "01700000000",
      deliveryAddress: "Private delivery address",
      notes: "Private notes",
      status,
      createdAt,
    };
    await bookings.insertOne(rental);
    if (amountMinor !== undefined) {
      await payments.insertOne({
        _id: rental._id,
        bookingId: rental._id,
        equipmentId: listing._id,
        ownerId: listing.ownerId,
        customerId: renter.id,
        status: "paid",
        provider: "stripe",
        livemode: false,
        stripeSessionId: "cs_test_" + rental._id.toHexString(),
        stripePaymentIntentId: "pi_" + rental._id.toHexString(),
        currency: "BDT",
        amountMinor,
        price: rental.price,
        quantity: 1,
        startDate: rental.startDate,
        endDate: rental.endDate,
        verifiedAt,
      });
    }
    return rental._id.toHexString();
  }
  const december = new Date("2026-12-31T17:59:59.999Z");
  const january = new Date("2026-12-31T18:00:00.000Z");
  await booking("completed", "2026-12-30", "2026-12-30", december, 1100);
  await booking(
    "completed",
    "2026-12-31",
    "2026-12-31",
    december,
    2200,
    undefined,
    january,
  );
  await booking("completed", "2026-07-09", "2026-07-09", date("2026-07-01"));
  await booking(
    "completed",
    "2026-06-21",
    "2026-06-21",
    date("2026-06-20"),
    1200,
  );
  await booking("confirmed", "2027-01-01", "2027-01-03", december, 4000);
  await booking("confirmed", "2027-01-05", "2027-01-05", january);
  const next = await booking(
    "confirmed",
    "2027-01-02",
    "2027-01-02",
    january,
    6000,
  );
  await booking("cancelled", "2027-01-02", "2027-01-02", january, 3300);
  await booking(
    "completed",
    "2026-10-01",
    "2026-10-01",
    date("2026-09-25"),
    5000,
    { listing: b, renter: otherCustomer },
  );
  await db.collection("checkoutHolds").insertOne({
    status: "active",
    customerId: customer.id,
    ownerId: owner.id,
  });

  const customerData = await data("customer", customer.token);
  assert.equal(customerData.upcomingRentals, 2);
  assert.equal(customerData.completedRentals, 4);
  assert.equal(customerData.favorites, 2);
  assert.deepEqual(
    customerData.recentFavorites.map(({ id }: { id: string }) => id),
    [b._id, a._id],
  );
  assert.equal(customerData.upcomingRental.id, next);
  assert.equal(customerData.upcomingRental.start, "2027-01-02");
  assert.equal(customerData.upcomingRental.paymentStatus, "paid");
  assert.equal(customerData.upcomingRental.deliveryAddress, undefined);
  assert.equal(customerData.upcomingRental.stripeSessionId, undefined);
  const otherCustomerData = await data("customer", otherCustomer.token);
  assert.equal(otherCustomerData.upcomingRental, null);
  assert.equal(otherCustomerData.completedRentals, 1);
  assert.equal(otherCustomerData.favorites, 1);

  const ownerData = await data("owner", owner.token);
  assert.equal(ownerData.listedEquipment, 3);
  assert.deepEqual(ownerData.listingStatuses, {
    approved: 1,
    pending: 1,
    rejected: 1,
  });
  assert.equal(ownerData.completedRentals, 4);
  assert.equal(ownerData.totalEarningsMinor, 4500);
  assert.equal(ownerData.currentMonthEarningsMinor, 2200);
  assert.deepEqual(
    ownerData.monthlyEarnings,
    months.map((month, index) => ({
      month,
      amountMinor: [0, 0, 0, 0, 1100, 2200][index],
    })),
  );
  assert.equal(ownerData.nextRental.id, next);
  const otherOwnerData = await data("owner", otherOwner.token);
  assert.equal(otherOwnerData.listedEquipment, 2);
  assert.equal(otherOwnerData.completedRentals, 1);
  assert.equal(otherOwnerData.totalEarningsMinor, 5000);
  assert.equal(otherOwnerData.currentMonthEarningsMinor, 0);
  assert.equal(otherOwnerData.nextRental, null);

  const adminData = await data("admin", admin.token);
  assert.equal(adminData.totalUsers, 5);
  assert.equal(adminData.totalEquipment, 5);
  assert.equal(adminData.totalBookings, 9);
  assert.equal(adminData.pendingApprovals, 2);
  assert.equal(adminData.totalRevenueMinor, 22_800);
  assert.deepEqual(adminData.rentalActivity, {
    confirmed: 1,
    inProgress: 2,
    completed: 5,
    cancelled: 1,
  });
  assert.deepEqual(
    adminData.monthlyBookings,
    months.map((month, index) => ({ month, count: [0, 1, 0, 0, 3, 3][index] })),
  );
  assert.deepEqual(adminData.nextPendingListing, {
    id: pending._id,
    name: pending.name,
    owner: owner.name,
    image: pending.image,
  });

  await db
    .collection<Equipment>("equipment")
    .updateOne({ _id: pending._id }, { $set: { status: "approved" } });
  const refreshed = await data("admin", admin.token);
  assert.equal(refreshed.pendingApprovals, 1);
  assert.equal(refreshed.nextPendingListing.id, "gp-dashboardlater");
  await db.admin().command({
    configureFailPoint: "failCommand",
    mode: { times: 1 },
    data: { failCommands: ["aggregate"], errorCode: 50 },
  });
  const failed = await overview("admin", admin.token);
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), {
    error: {
      code: "DATABASE_UNAVAILABLE",
      message: "Database is unavailable.",
    },
  });
  assert.equal((await data("admin", admin.token)).totalRevenueMinor, 22_800);
  await db
    .collection("users")
    .updateOne({ _id: owner.id }, { $set: { role: "customer" } });
  assert.equal((await overview("owner", owner.token)).status, 403);
});
