import type { Db, ObjectId } from "mongodb";

import { today } from "../marketplace/equipment.js";
import { bookingCollection } from "../marketplace/inventory.js";
import type { Booking } from "../transactions/payments.js";

export const completionOutboxCollection = "bookingCompletionOutbox";
export const completionBatchSize = 25;
const dueOrder = { endDate: 1, _id: 1 } as const;

export type CompletionNotice = {
  _id: string;
  bookingId: ObjectId;
  recipientId: ObjectId;
  role: "customer" | "owner";
  status: "pending" | "sending" | "accepted" | "failed" | "uncertain";
  attempts: number;
  queuedAt: Date;
  nextActionAt?: Date;
  acceptedAt?: Date;
  failure?:
    | "recipient-unavailable"
    | "smtp-transient"
    | "attempts-exhausted"
    | "smtp-rejected"
    | "smtp-uncertain"
    | "lease-expired";
};

export function createRentalCompletion(db: Db, now = () => new Date()) {
  const bookings = db.collection<Booking>(bookingCollection);
  const outbox = db.collection<CompletionNotice>(completionOutboxCollection);
  let indexed: Promise<void> | undefined;

  async function createIndexes() {
    await bookings.createIndex(
      { status: 1, ...dueOrder },
      { name: "bookings_due_for_completion" },
    );
    await outbox.createIndex(
      { status: 1, nextActionAt: 1, _id: 1 },
      { name: "completion_notices_by_action" },
    );
  }

  return {
    async completeBatch() {
      // The driver can retain a closed topology after its first connection attempt fails.
      await db.client.connect();
      indexed ??= createIndexes().catch((error: unknown) => {
        indexed = undefined;
        throw error;
      });
      await indexed;

      const completedAt = now();
      const due = {
        status: "confirmed",
        endDate: { $lt: today(completedAt) },
      } as const;
      const candidates = await bookings
        .find<Pick<Booking, "_id">>(due, { projection: { _id: 1 } })
        .sort(dueOrder)
        .limit(completionBatchSize)
        .toArray();

      let completed = 0;
      for (const { _id } of candidates) {
        const changed = await db.client.withSession((session) =>
          session.withTransaction(
            async () => {
              // Recheck eligibility inside the transaction so completion and cancellation cannot both win.
              const booking = await bookings.findOneAndUpdate(
                { _id, ...due },
                { $set: { status: "completed", completedAt } },
                { session, projection: { customerId: 1, ownerId: 1 } },
              );
              if (!booking) return false;

              const rows = (["customer", "owner"] as const).map((role) => ({
                _id: `${_id.toHexString()}:${role}`,
                bookingId: _id,
                recipientId:
                  role === "customer" ? booking.customerId : booking.ownerId,
                role,
                status: "pending" as const,
                attempts: 0,
                queuedAt: completedAt,
                nextActionAt: completedAt,
              }));
              await outbox.insertMany(rows, { session });
              return true;
            },
            {
              timeoutMS: 10_000,
              writeConcern: { w: "majority" },
            },
          ),
        );
        if (changed) completed += 1;
      }

      return completed;
    },
  };
}
