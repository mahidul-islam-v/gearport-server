import { MongoServerError, ObjectId, type Db } from "mongodb";
import { z } from "zod";

import type { Catalog } from "../marketplace/catalog.js";
import {
  dateRange,
  day,
  dayMs,
  equipmentId,
  periodDays,
  quantityLimit,
  rentalTypes,
  today,
  validRange,
  type Equipment,
} from "../marketplace/equipment.js";
import {
  availableUnits,
  holdCollection,
  withEquipmentInventory,
  type RentalAllocation,
} from "../marketplace/inventory.js";
import { MarketplaceError, notFound } from "../routes/marketplace-errors.js";
import type { StripeOptions } from "./stripe.js";

const selection = z.strictObject({
  equipmentId,
  start: day,
  end: day,
  quantity: z.number().int().min(1).max(quantityLimit),
});
const rangeError = {
  path: ["end"],
  message: "Use rental dates in order, up to 366 days.",
};
export const quoteInput = selection.refine(validRange, rangeError);
export const reserveInput = selection
  .extend({
    contactNumber: z
      .string()
      .trim()
      .max(32)
      .regex(/^\+?[0-9][0-9 ()-]*[0-9]$/)
      .refine((value) => {
        const digits = value.replace(/\D/g, "").length;
        return digits >= 7 && digits <= 15;
      }, "Enter a valid contact number."),
    deliveryAddress: z.string().trim().min(1).max(500),
    notes: z.string().trim().max(1000).default(""),
    requestId: z.uuidv4().transform((value) => value.toLowerCase()),
    expected: z.strictObject({
      rentalType: z.enum(rentalTypes),
      unitPriceMinor: z.number().int().positive(),
      totalMinor: z.number().int().positive(),
    }),
  })
  .refine(validRange, rangeError);
export const recordId = z
  .string()
  .regex(/^[a-f0-9]{24}$/)
  .transform((value) => new ObjectId(value));

type Selection = z.infer<typeof quoteInput>;
type ReserveInput = z.infer<typeof reserveInput>;
type Customer = { id: string; name: string };
type EquipmentSnapshot = Pick<
  Equipment,
  "name" | "area" | "city" | "image" | "terms"
>;
export type Rental = RentalAllocation & {
  equipment: EquipmentSnapshot;
  ownerId: ObjectId;
  ownerName: string;
  customerId: ObjectId;
  customerName: string;
  contactNumber: string;
  deliveryAddress: string;
  notes: string;
  price: ReturnType<typeof price>;
};
export type Hold = Rental & {
  _id: ObjectId;
  requestId: string;
  status: "active" | "processing" | "cancelled" | "expired" | "converted";
  createdAt: Date;
  expiresAt: Date;
  launch?: {
    origin: string;
    expiresAt: number;
    committedAt: Date;
    providerContacted?: boolean;
  };
  stripeSessionId?: string;
  closeReason?: "cancelled" | "expired";
  nextReconciliationAt?: Date;
};
export type CheckoutOptions = { now?: () => Date; provider?: StripeOptions };

export function checkoutMissing() {
  return new MarketplaceError(
    404,
    "CHECKOUT_NOT_FOUND",
    "Checkout was not found.",
  );
}

// Use the Stripe PaymentIntent eight-digit range as GearPort's BDT ceiling.
const maxCheckoutTotalMinor = 99_999_999;

export function supportsCheckoutTotal(totalMinor: number) {
  return (
    Number.isSafeInteger(totalMinor) &&
    totalMinor > 0 &&
    totalMinor <= maxCheckoutTotalMinor
  );
}

export function checkoutTotalUnsupported() {
  return new MarketplaceError(
    422,
    "CHECKOUT_TOTAL_UNSUPPORTED",
    "Checkout requires a positive total up to BDT 999,999.99. Try fewer days or units, or a lower-priced listing.",
  );
}

function price(
  item: Equipment,
  { startDate, endDate, quantity }: Omit<RentalAllocation, "equipmentId">,
) {
  const durationDays = (endDate.getTime() - startDate.getTime()) / dayMs + 1;
  const billingPeriods = Math.ceil(durationDays / periodDays[item.rentalType]);
  const totalMinor = item.priceMinor * billingPeriods * quantity;
  if (!supportsCheckoutTotal(totalMinor)) throw checkoutTotalUnsupported();
  return {
    currency: "BDT" as const,
    rentalType: item.rentalType,
    durationDays,
    billingPeriods,
    unitPriceMinor: item.priceMinor,
    totalMinor,
  };
}

function verifyStart(startDate: Date, now: Date) {
  if (startDate < today(now)) {
    throw new z.ZodError([
      {
        code: "custom",
        path: ["start"],
        message: "Choose today or a future date in Dhaka.",
      },
    ]);
  }
}

function snapshot({ name, area, city, image, terms }: Equipment) {
  return { name, area, city, image, terms };
}

export function rentalSummary(rental: Rental) {
  return {
    equipment: { id: rental.equipmentId, ...rental.equipment },
    customer: {
      id: rental.customerId.toHexString(),
      name: rental.customerName,
    },
    owner: { id: rental.ownerId.toHexString(), name: rental.ownerName },
    start: rental.startDate.toISOString().slice(0, 10),
    end: rental.endDate.toISOString().slice(0, 10),
    quantity: rental.quantity,
    price: rental.price,
  };
}

export function bookingReference(id: ObjectId) {
  return "GP-" + id.toHexString().toUpperCase();
}

export function checkoutData(hold: Hold, now: Date) {
  const status =
    hold.status === "active" && hold.expiresAt <= now ? "expired" : hold.status;
  return {
    ...rentalSummary(hold),
    id: hold._id.toHexString(),
    reference: bookingReference(hold._id),
    status,
    contactNumber: hold.contactNumber,
    deliveryAddress: hold.deliveryAddress,
    notes: hold.notes,
    expiresAt: hold.expiresAt,
    checkoutUrl: null as string | null,
    paymentStatus:
      status === "converted"
        ? "paid"
        : status === "processing"
          ? "pending"
          : "unpaid",
  };
}

function samePrice(
  actual: Rental["price"],
  expected: ReserveInput["expected"],
) {
  return (
    actual.rentalType === expected.rentalType &&
    actual.unitPriceMinor === expected.unitPriceMinor &&
    actual.totalMinor === expected.totalMinor
  );
}

function replay(
  existing: Hold,
  input: ReserveInput,
  dates: ReturnType<typeof dateRange>,
) {
  if (
    existing.equipmentId !== input.equipmentId ||
    existing.startDate.getTime() !== dates.startDate.getTime() ||
    existing.endDate.getTime() !== dates.endDate.getTime() ||
    existing.quantity !== input.quantity ||
    existing.contactNumber !== input.contactNumber ||
    existing.deliveryAddress !== input.deliveryAddress ||
    existing.notes !== input.notes ||
    !samePrice(existing.price, input.expected)
  ) {
    throw new MarketplaceError(
      409,
      "REQUEST_ID_REUSED",
      "Use a new request ID for a changed booking.",
    );
  }
  return { hold: existing, created: false };
}

function checkRentalOwnership(customerId: ObjectId, ownerId: ObjectId) {
  if (customerId.equals(ownerId)) {
    throw new MarketplaceError(
      403,
      "OWN_EQUIPMENT",
      "You cannot rent your own equipment.",
    );
  }
}

export function createHolds(db: Db, catalog: Catalog, now = () => new Date()) {
  const holds = db.collection<Hold>(holdCollection);
  let indexes: Promise<string> | undefined;
  function ready() {
    indexes ??= holds
      .createIndex(
        { customerId: 1, requestId: 1 },
        {
          name: "checkout_customer_request",
          unique: true,
          partialFilterExpression: { requestId: { $type: "string" } },
        },
      )
      .catch((error: unknown) => {
        indexes = undefined;
        throw error;
      });
    return indexes;
  }
  return {
    now,
    holds,
    async quote(customer: Customer, input: Selection) {
      const time = now();
      const dates = dateRange(input, time);
      verifyStart(dates.startDate, time);
      const item = await catalog.publicDetail(input.equipmentId, input, time);
      if (!item) throw notFound();
      checkRentalOwnership(new ObjectId(customer.id), item.ownerId);
      return {
        equipment: { id: item._id, ...snapshot(item) },
        start: input.start,
        end: input.end,
        quantity: input.quantity,
        availableQuantity: item.availableQuantity,
        price: price(item, { ...dates, quantity: input.quantity }),
      };
    },
    async reserve(customer: Customer, input: ReserveInput) {
      const customerId = new ObjectId(customer.id);
      const key = { customerId, requestId: input.requestId };
      const dates = dateRange(input, now());
      await Promise.all([catalog.ready(), ready()]);
      const existing = await holds.findOne(key);
      if (existing) return replay(existing, input, dates);
      try {
        const result = await withEquipmentInventory(
          db,
          input.equipmentId,
          async (item, session) => {
            const existing = await holds.findOne(key, { session });
            if (existing) return replay(existing, input, dates);
            if (item.status !== "approved") throw notFound();
            checkRentalOwnership(customerId, item.ownerId);
            const time = now();
            verifyStart(dates.startDate, time);
            const current = price(item, { ...dates, quantity: input.quantity });
            if (!samePrice(current, input.expected)) {
              throw new MarketplaceError(
                409,
                "PRICE_CHANGED",
                "The rental price changed. Review a new quote.",
              );
            }
            const available = await availableUnits(
              db,
              item._id,
              dates,
              time,
              session,
            );
            if (available < input.quantity) {
              throw new MarketplaceError(
                409,
                "INSUFFICIENT_INVENTORY",
                "The requested quantity is unavailable for those dates.",
              );
            }
            const hold: Hold = {
              _id: new ObjectId(),
              ...key,
              ...dates,
              equipmentId: item._id,
              equipment: snapshot(item),
              ownerId: item.ownerId,
              ownerName: item.ownerName,
              customerName: customer.name,
              contactNumber: input.contactNumber,
              deliveryAddress: input.deliveryAddress,
              notes: input.notes,
              quantity: input.quantity,
              price: current,
              status: "active",
              createdAt: time,
              expiresAt: new Date(time.getTime() + 30 * 60_000),
            };
            await holds.insertOne(hold, { session });
            return { hold, created: true };
          },
        );
        if (!result) throw notFound();
        return result;
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000) {
          const winner = await holds.findOne(key);
          if (winner) return replay(winner, input, dates);
        }
        throw error;
      }
    },
    async get(customer: Customer, id: ObjectId) {
      const hold = await holds.findOne({
        _id: id,
        customerId: new ObjectId(customer.id),
      });
      if (!hold) throw checkoutMissing();
      return hold;
    },
  };
}
