import type { TestContext } from "node:test";

import { ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";

import { createDatabase } from "../src/config/mongodb.js";
import type { Booking } from "../src/transactions/payments.js";
import { date, sample } from "./marketplace-fixture.js";

export async function completionFixture(context: TestContext, name: string) {
  const replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, ip: "127.0.0.1" },
  });
  context.after(() => replica.stop());
  const uri = replica.getUri();
  const database = createDatabase(uri, name);
  context.after(database.close);
  return { ...database, replica, uri, name };
}

export function rental(overrides: Partial<Booking> = {}): Booking {
  return {
    _id: new ObjectId(),
    equipmentId: "gp-completion",
    equipment: {
      name: "Rental Fixture",
      image: sample.image,
      city: "Dhaka",
      area: "Dhanmondi",
      terms: "Private fixture terms",
    },
    ownerId: new ObjectId(),
    ownerName: "Private owner name",
    customerId: new ObjectId(),
    customerName: "Private customer name",
    startDate: date("2027-01-01"),
    endDate: date("2027-01-01"),
    quantity: 1,
    price: {
      currency: "BDT",
      rentalType: "daily",
      durationDays: 1,
      billingPeriods: 1,
      unitPriceMinor: 100_000,
      totalMinor: 100_000,
    },
    contactNumber: "01700000000",
    deliveryAddress: "Private fixture address",
    notes: "Private fixture notes",
    status: "confirmed",
    createdAt: date("2026-12-30"),
    ...overrides,
  };
}
