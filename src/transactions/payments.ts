import type { ClientSession, Db, ObjectId } from "mongodb";

import {
  bookingCollection,
  holdCollection,
  withEquipmentInventory,
} from "../marketplace/inventory.js";
import { MarketplaceError } from "../routes/marketplace-errors.js";
import {
  checkoutData,
  checkoutTotalUnsupported,
  recordId,
  supportsCheckoutTotal,
  type Hold,
  type Rental,
} from "./holds.js";
import {
  matchesHold,
  providerUnavailable,
  stripeUrl,
  type StripeProvider,
  type StripeSession,
} from "./stripe.js";

export const paymentCollection = "payments";
export const bookingStatuses = ["confirmed", "completed", "cancelled"] as const;
export type Booking = Rental & {
  _id: ObjectId;
  status: (typeof bookingStatuses)[number];
  createdAt: Date;
  cancelledAt?: Date;
  cancelledBy?: ObjectId;
  completedAt?: Date;
};
export type Payment = {
  _id: ObjectId;
  bookingId: ObjectId;
  equipmentId: string;
  ownerId: ObjectId;
  customerId: ObjectId;
  status: "paid";
  provider: "stripe";
  livemode: false;
  stripeSessionId: string;
  stripePaymentIntentId: string;
  stripeEventId?: string;
  currency: "BDT";
  amountMinor: number;
  price: Rental["price"];
  quantity: number;
  startDate: Date;
  endDate: Date;
  verifiedAt: Date;
};

function rentalRecord(hold: Hold): Rental {
  return {
    equipmentId: hold.equipmentId,
    equipment: hold.equipment,
    ownerId: hold.ownerId,
    ownerName: hold.ownerName,
    customerId: hold.customerId,
    customerName: hold.customerName,
    startDate: hold.startDate,
    endDate: hold.endDate,
    quantity: hold.quantity,
    price: hold.price,
    contactNumber: hold.contactNumber,
    deliveryAddress: hold.deliveryAddress,
    notes: hold.notes,
  };
}

export function createPayments(
  db: Db,
  provider?: StripeProvider,
  origin?: string,
  now = () => new Date(),
) {
  const holds = db.collection<Hold>(holdCollection);
  const bookings = db.collection<Booking>(bookingCollection);
  const payments = db.collection<Payment>(paymentCollection);
  let indexes: Promise<string[]> | undefined;
  let reconciliationIndex: Promise<string> | undefined;

  function ready() {
    indexes ??= payments
      .createIndexes([
        {
          key: { stripeSessionId: 1 },
          name: "payment_stripe_session",
          unique: true,
        },
        {
          key: { stripePaymentIntentId: 1 },
          name: "payment_stripe_intent",
          unique: true,
        },
      ])
      .catch((error: unknown) => {
        indexes = undefined;
        throw error;
      });
    return indexes;
  }

  async function locked(
    hold: Hold,
    change: (current: Hold, session: ClientSession) => Promise<Hold>,
  ) {
    const result = await withEquipmentInventory(
      db,
      hold.equipmentId,
      async (_item, session) => {
        const current = await holds.findOne({ _id: hold._id }, { session });
        if (!current) throw providerUnavailable();
        return change(current, session);
      },
    );
    // Terminal holds can outlive an archived listing while another request is in flight.
    if (!result) {
      const current = await holds.findOne({ _id: hold._id });
      if (current && current.status !== "processing") return current;
      throw providerUnavailable();
    }
    return result;
  }

  async function bind(hold: Hold, id: string) {
    return locked(hold, async (current, session) => {
      if (current.stripeSessionId && current.stripeSessionId !== id)
        throw providerUnavailable();
      if (current.status !== "processing" || current.stripeSessionId)
        return current;
      await holds.updateOne(
        { _id: current._id },
        { $set: { stripeSessionId: id } },
        { session },
      );
      return { ...current, stripeSessionId: id };
    });
  }

  async function apply(hold: Hold, stripe: StripeSession, eventId?: string) {
    const intent = stripe.payment_intent;
    const paid =
      stripe.status === "complete" &&
      stripe.payment_status === "paid" &&
      intent?.status === "succeeded" &&
      intent.amount_received === hold.price.totalMinor;
    if (stripe.payment_status === "paid" && !paid) throw providerUnavailable();

    const unpaid =
      stripe.payment_status === "unpaid" &&
      ((stripe.status === "expired" &&
        (!intent ||
          (intent.amount_received === 0 &&
            ["canceled", "requires_payment_method"].includes(
              intent.status,
            )))) ||
        (stripe.status === "complete" &&
          intent?.status === "canceled" &&
          intent.amount_received === 0));
    if (paid) await ready();

    return locked(hold, async (current, session) => {
      if (!matchesHold(current, stripe)) throw providerUnavailable();
      if (current.status !== "processing") return current;
      if (paid) {
        const verifiedAt = now();
        const { _id } = current;
        await bookings.insertOne(
          {
            ...rentalRecord(current),
            _id,
            status: "confirmed",
            createdAt: verifiedAt,
          },
          { session },
        );
        await payments.insertOne(
          {
            _id,
            bookingId: _id,
            equipmentId: current.equipmentId,
            ownerId: current.ownerId,
            customerId: current.customerId,
            status: "paid",
            provider: "stripe",
            livemode: false,
            stripeSessionId: stripe.id,
            stripePaymentIntentId: intent.id,
            stripeEventId: eventId,
            currency: "BDT",
            amountMinor: current.price.totalMinor,
            price: current.price,
            quantity: current.quantity,
            startDate: current.startDate,
            endDate: current.endDate,
            verifiedAt,
          },
          { session },
        );
      }
      const status = paid
        ? "converted"
        : unpaid
          ? (current.closeReason ??
            (stripe.status === "expired" ? "expired" : "cancelled"))
          : "processing";
      const update = { status, stripeSessionId: stripe.id } as const;
      await holds.updateOne(
        { _id: current._id },
        { $set: update },
        { session },
      );
      return { ...current, ...update };
    });
  }

  async function claim(hold: Hold, open: boolean, cancel: boolean) {
    return locked(hold, async (current, session) => {
      if (current.status !== "active" && current.status !== "processing")
        return current;
      const time = now();
      const due = current.expiresAt <= time;
      const unopened =
        current.launch?.providerContacted === false && !current.stripeSessionId;
      if (current.status === "active" || unopened) {
        if (cancel || due || !supportsCheckoutTotal(current.price.totalMinor)) {
          const status = due ? "expired" : "cancelled";
          await holds.updateOne(
            { _id: current._id },
            { $set: { status } },
            { session },
          );
          return { ...current, status };
        }
        if (!open || !origin || current.status === "processing") return current;
        const launch = {
          origin,
          committedAt: time,
          providerContacted: false,
          // Stripe requires at least a 30-minute session. GearPort asks Stripe
          // to close earlier at expiresAt, while this bounds late create retries.
          expiresAt: Math.ceil(current.expiresAt.getTime() / 1000) + 31 * 60,
        };
        const update = {
          status: "processing",
          launch,
          nextReconciliationAt: current.expiresAt,
        } as const;
        await holds.updateOne(
          { _id: current._id },
          { $set: update },
          { session },
        );
        return { ...current, ...update };
      }
      if ((cancel || due) && !current.closeReason) {
        const closeReason = due ? "expired" : "cancelled";
        await holds.updateOne(
          { _id: current._id },
          { $set: { closeReason } },
          { session },
        );
        return { ...current, closeReason };
      }
      return current;
    });
  }

  async function authorizeProviderContact(hold: Hold) {
    return locked(hold, async (current, session) => {
      if (
        current.status !== "processing" ||
        current.closeReason ||
        current.expiresAt <= now() ||
        current.launch?.providerContacted !== false
      )
        return current;
      const launch = { ...current.launch, providerContacted: true };
      await holds.updateOne(
        { _id: current._id },
        { $set: { launch } },
        { session },
      );
      return { ...current, launch };
    });
  }

  async function verify(hold: Hold, open: boolean, cancel: boolean) {
    const supported = supportsCheckoutTotal(hold.price.totalMinor);
    if (open && supported && (!provider || !origin))
      throw providerUnavailable();
    let current = await claim(hold, open, cancel);
    if (current.status !== "processing") {
      if (open && !supported && current.status !== "converted") {
        throw checkoutTotalUnsupported();
      }
      return { hold: current };
    }
    if (!provider) throw providerUnavailable();

    let stripe: StripeSession;
    try {
      if (!current.stripeSessionId) {
        let id: string | undefined;
        if (
          open &&
          supported &&
          !current.closeReason &&
          current.expiresAt > now()
        ) {
          // This write must commit before any call that could create a session.
          // A crash before it leaves an explicitly unopened and releasable hold.
          current = await authorizeProviderContact(current);
          if (
            current.status !== "processing" ||
            current.launch?.providerContacted === false
          )
            return { hold: current };
          id = current.stripeSessionId;
          if (!id && !current.closeReason && current.expiresAt > now()) {
            try {
              id = await provider.create(current);
            } catch {
              id = await provider.discover(current);
              if (!id) throw providerUnavailable();
            }
          }
        }
        if (!id) {
          if (current.launch?.providerContacted === false)
            return { hold: current };
          id = await provider.discover(current);
          if (!id) return { hold: current };
        }
        current = await bind(current, id);
        if (current.status !== "processing") return { hold: current };
      }
      const id = current.stripeSessionId!;
      stripe = await provider.retrieve(id);
      if (!matchesHold(current, stripe)) throw providerUnavailable();
      if (
        stripe.status === "open" &&
        (current.closeReason || current.expiresAt <= now())
      ) {
        try {
          await provider.expire(id);
        } catch {
          // Completion can win the race. The current provider object decides.
        }
        stripe = await provider.retrieve(id);
        if (!matchesHold(current, stripe)) throw providerUnavailable();
        if (stripe.status === "open") throw providerUnavailable();
      }
    } catch {
      throw providerUnavailable();
    }
    const updated = await apply(current, stripe);
    const checkoutUrl =
      open &&
      supported &&
      updated.status === "processing" &&
      !updated.closeReason &&
      updated.expiresAt > now() &&
      stripe.status === "open"
        ? stripeUrl(stripe)
        : undefined;
    return { hold: updated, checkoutUrl };
  }

  return {
    verify,
    async reconcileDue() {
      if (!provider) return;
      reconciliationIndex ??= holds
        .createIndex(
          { status: 1, nextReconciliationAt: 1, expiresAt: 1, _id: 1 },
          { name: "checkout_reconciliation_due" },
        )
        .catch((error: unknown) => {
          reconciliationIndex = undefined;
          throw error;
        });
      await reconciliationIndex;
      const time = now();
      const due = await holds
        .find({
          status: "processing",
          expiresAt: { $lte: time },
          $or: [
            { nextReconciliationAt: { $lte: time } },
            { nextReconciliationAt: { $exists: false } },
          ],
        })
        .sort({ nextReconciliationAt: 1, expiresAt: 1, _id: 1 })
        .limit(5)
        .toArray();
      const outcomes = await Promise.allSettled(
        due.map(async (hold) => {
          try {
            await verify(hold, false, false);
          } catch (error) {
            if (!(error instanceof MarketplaceError && error.status === 503))
              throw error;
          } finally {
            await holds.updateOne(
              { _id: hold._id, status: "processing" },
              {
                $set: {
                  nextReconciliationAt: new Date(now().getTime() + 60_000),
                },
              },
            );
          }
        }),
      );
      if (outcomes.some((outcome) => outcome.status === "rejected")) {
        throw new Error("Checkout reconciliation did not complete.");
      }
    },
    async reconcileOverlaps(input: {
      equipmentId: string;
      start: string;
      end: string;
    }) {
      if (!provider) return false;
      const due = await holds
        .find({
          equipmentId: input.equipmentId,
          status: "processing",
          expiresAt: { $lte: now() },
          startDate: { $lte: new Date(input.end + "T00:00:00Z") },
          endDate: { $gte: new Date(input.start + "T00:00:00Z") },
        })
        .sort({ expiresAt: 1 })
        .limit(3)
        .toArray();
      for (const hold of due) {
        try {
          await verify(hold, false, false);
        } catch (error) {
          if (!(error instanceof MarketplaceError && error.status === 503))
            throw error;
        }
      }
      return due.length > 0;
    },
    async webhook(body: unknown, signature: string | undefined) {
      if (!provider) throw providerUnavailable();
      const event = provider.event(body, signature);
      if (!event) return;
      const reference = recordId.safeParse(
        event.session.metadata.gearportHoldId,
      );
      if (!reference.success)
        throw new MarketplaceError(
          400,
          "INVALID_STRIPE_EVENT",
          "Stripe event could not be accepted.",
        );
      const hold = await holds.findOne({ _id: reference.data });
      if (!hold) return;
      if (!matchesHold(hold, event.session)) {
        throw new MarketplaceError(
          400,
          "STRIPE_EVENT_MISMATCH",
          "Stripe event does not match this checkout.",
        );
      }
      if (hold.status !== "processing") {
        if (
          event.session.payment_status === "paid" &&
          hold.status !== "converted"
        ) {
          throw new MarketplaceError(
            409,
            "PAYMENT_STATE_CONFLICT",
            "A paid Stripe event reached a closed checkout.",
          );
        }
        return;
      }
      let current: StripeSession;
      try {
        current = await provider.retrieve(event.session.id);
        if (!matchesHold(hold, current)) throw providerUnavailable();
        if (event.session.payment_status === "paid") {
          const intent = event.session.payment_intent;
          const id = typeof intent === "string" ? intent : intent?.id;
          if (
            !id ||
            current.payment_status !== "paid" ||
            current.payment_intent?.id !== id
          ) {
            throw providerUnavailable();
          }
        }
      } catch {
        throw providerUnavailable();
      }
      await apply(hold, current, event.id);
    },
    async view(hold: Hold, checkoutUrl?: string) {
      const record =
        hold.status === "converted"
          ? await bookings.findOne({ _id: hold._id })
          : null;
      if (hold.status === "converted" && !record) throw providerUnavailable();
      return {
        ...checkoutData(hold, now()),
        checkoutUrl: checkoutUrl ?? null,
        booking: record
          ? { id: record._id.toHexString(), status: record.status }
          : null,
      };
    },
  };
}
