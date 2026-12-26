import { ObjectId, type Db, type Filter } from "mongodb";
import { z } from "zod";

import { escapedRegex, newest, page } from "../marketplace/catalog.js";
import { paging, searchQuery } from "../marketplace/equipment.js";
import {
  bookingCollection,
  withEquipmentInventory,
} from "../marketplace/inventory.js";
import { MarketplaceError } from "../routes/marketplace-errors.js";
import { bookingReference, rentalSummary } from "./holds.js";
import {
  bookingStatuses,
  paymentCollection,
  type Booking,
  type Payment,
} from "./payments.js";

export const bookingQuery = z.strictObject({
  ...paging,
  q: searchQuery,
  status: z.enum(bookingStatuses).optional(),
  sort: z.enum(["newest", "oldest"]).default("newest"),
});
export const cancelInput = z.strictObject({ status: z.literal("cancelled") });

type Query = z.infer<typeof bookingQuery>;
type Actor = { id: string; role: "customer" | "owner" | "admin" };
export type PaymentSummary = Pick<Payment, "status" | "verifiedAt">;
type HistoryRow = Booking & { payment: PaymentSummary[] };

function bookingMissing() {
  return new MarketplaceError(
    404,
    "BOOKING_NOT_FOUND",
    "Booking was not found.",
  );
}

function scope(actor: Actor): Filter<Booking> {
  if (actor.role === "customer") return { customerId: new ObjectId(actor.id) };
  if (actor.role === "owner") return { ownerId: new ObjectId(actor.id) };
  return {};
}

function search(q: string, actor: Actor) {
  const pattern = escapedRegex(q);
  const id = q.replace(/^gp-/i, "");
  return {
    $or: [
      { "equipment.name": pattern },
      ...(actor.role === "customer" ? [] : [{ customerName: pattern }]),
      ...(/^[0-9a-f]{24}$/i.test(id) ? [{ _id: new ObjectId(id) }] : []),
    ],
  };
}

export function bookingSummary(
  record: Booking,
  payment: PaymentSummary | undefined,
) {
  return {
    ...rentalSummary(record),
    id: record._id.toHexString(),
    reference: bookingReference(record._id),
    bookedAt: record.createdAt,
    status: record.status,
    paymentStatus: payment?.status ?? null,
    paidAt: payment?.verifiedAt ?? null,
  };
}

export function createBookings(db: Db, now = () => new Date()) {
  const bookings = db.collection<Booking>(bookingCollection);
  const payments = db.collection<Payment>(paymentCollection);
  let indexes: Promise<string[]> | undefined;

  function ready() {
    indexes ??= bookings
      .createIndexes([
        { key: { ...newest }, name: "all_bookings_newest" },
        { key: { customerId: 1, ...newest }, name: "customer_bookings_newest" },
        { key: { ownerId: 1, ...newest }, name: "owner_bookings_newest" },
      ])
      .catch((error: unknown) => {
        indexes = undefined;
        throw error;
      });
    return indexes;
  }

  async function detail(record: Booking, role: Actor["role"]) {
    const payment = await payments.findOne(
      { _id: record._id },
      {
        projection: { status: 1, verifiedAt: 1 },
      },
    );
    return {
      ...bookingSummary(record, payment ?? undefined),
      contactNumber: record.contactNumber,
      deliveryAddress: record.deliveryAddress,
      notes: record.notes,
      cancelledAt: record.cancelledAt ?? null,
      completedAt: record.completedAt ?? null,
      ...(role === "admin"
        ? {
            allowedTransitions:
              record.status === "confirmed" ? ["cancelled"] : [],
          }
        : {}),
    };
  }

  return {
    async list(actor: Actor, query: Query) {
      await ready();
      const filter = {
        ...scope(actor),
        ...(query.status ? { status: query.status } : {}),
        ...(query.q ? search(query.q, actor) : {}),
      };
      const sort = query.sort === "newest" ? newest : { createdAt: 1, _id: -1 };
      const { data, total } = await page<HistoryRow>(
        bookings,
        [{ $match: filter }, { $sort: sort }],
        query,
        [
          {
            $lookup: {
              from: paymentCollection,
              localField: "_id",
              foreignField: "_id",
              pipeline: [{ $project: { _id: 0, status: 1, verifiedAt: 1 } }],
              as: "payment",
            },
          },
        ],
      );
      return {
        data: data.map((record) => bookingSummary(record, record.payment[0])),
        total,
      };
    },
    async get(actor: Actor, id: ObjectId) {
      const record = await bookings.findOne({ _id: id, ...scope(actor) });
      if (!record) throw bookingMissing();
      return detail(record, actor.role);
    },
    async cancel(adminId: string, id: ObjectId) {
      const existing = await bookings.findOne({ _id: id });
      if (!existing) throw bookingMissing();
      const record = await withEquipmentInventory(
        db,
        existing.equipmentId,
        async (_item, session) => {
          const current = await bookings.findOne({ _id: id }, { session });
          if (!current) throw bookingMissing();
          if (current.status === "cancelled") return current;
          if (current.status !== "confirmed") {
            throw new MarketplaceError(
              409,
              "BOOKING_STATE_CONFLICT",
              "Only confirmed bookings can be cancelled.",
            );
          }
          const update = {
            status: "cancelled",
            cancelledBy: new ObjectId(adminId),
            cancelledAt: now(),
          } as const;
          const changed = await bookings.updateOne(
            { _id: id, status: "confirmed" },
            { $set: update },
            { session },
          );
          if (!changed.modifiedCount) {
            throw new MarketplaceError(
              409,
              "BOOKING_STATE_CONFLICT",
              "This booking changed. Reload before cancelling.",
            );
          }
          return { ...current, ...update };
        },
        { includeArchived: true },
      );
      if (!record) throw bookingMissing();
      return detail(record, "admin");
    },
  };
}
