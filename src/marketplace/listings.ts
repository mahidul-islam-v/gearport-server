import { type ClientSession, type Db, type Filter, ObjectId } from "mongodb";
import { z } from "zod";

import { MarketplaceError, notFound } from "../routes/marketplace-errors.js";
import { type Catalog, escapedRegex, newest, page } from "./catalog.js";
import {
  categories,
  type Equipment,
  equipmentId,
  paging,
  periodDays,
  quantityLimit,
  rentalTypes,
  searchQuery,
  statuses,
  today,
} from "./equipment.js";
import {
  bookingCollection,
  consumingHold,
  currentListings,
  holdCollection,
  liveBooking,
  withEquipmentInventory,
} from "./inventory.js";
import type { Photos } from "./photos.js";

const label = (length: number) => z.string().trim().min(1).max(length);
const photoId = z.string().regex(/^[a-f0-9]{24}$/);
const listingFields = z.strictObject({
  name: label(120),
  category: z.enum(categories),
  area: label(80),
  city: label(80),
  description: label(3000),
  terms: label(3000),
  condition: label(100),
  brand: label(100),
  model: label(100),
  units: z.number().int().min(0).max(quantityLimit),
  rentalType: z.enum(rentalTypes),
  price: z.number().min(0.01).max(9_999_999).multipleOf(0.01),
  photoId,
});

const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const createListing = listingFields;
export const editListing = listingFields
  .partial()
  .extend({ revision })
  .refine((value) => Object.keys(value).length > 1, {
    message: "Provide at least one listing field to update.",
  });
export const reviewListing = z.discriminatedUnion("status", [
  z.strictObject({ revision, status: z.literal("approved") }),
  z.strictObject({
    revision,
    status: z.literal("rejected"),
    reason: label(500),
  }),
]);
export const deleteListing = z.strictObject({
  revision: z
    .string()
    .regex(/^\d{1,16}$/)
    .transform(Number)
    .pipe(revision),
});
export const listingQuery = z.strictObject({
  ...paging,
  q: searchQuery,
  status: z.enum(statuses).optional(),
});

export const listingParams = z.object({ id: equipmentId });

type Actor = { id: string; name: string; role: "owner" | "admin" | "customer" };
type ListingInput = z.infer<typeof createListing>;
type ListingPatch = z.infer<typeof editListing>;
type Review = z.infer<typeof reviewListing>;

function ownerScope(actor: Actor) {
  return actor.role === "owner" ? new ObjectId(actor.id) : undefined;
}

function requireRevision(item: Equipment, expected: number) {
  if (item.revision !== expected) {
    throw new MarketplaceError(
      409,
      "LISTING_CHANGED",
      "This listing has changed. Reload it before saving.",
    );
  }
}

function blocked() {
  return new MarketplaceError(
    409,
    "LISTING_RESERVED",
    "This listing has an active reservation or booking.",
  );
}

function priceFields(priceMinor: number, rentalType: Equipment["rentalType"]) {
  return {
    priceMinor,
    dailyRateMinor: Math.round(priceMinor / periodDays[rentalType]),
  };
}

export function privateListing(item: Equipment) {
  return {
    id: item._id,
    name: item.name,
    category: item.category,
    area: item.area,
    city: item.city,
    description: item.description,
    terms: item.terms,
    condition: item.condition,
    brand: item.brand,
    model: item.model,
    units: item.units,
    rentalType: item.rentalType,
    currency: "BDT" as const,
    price: item.priceMinor / 100,
    dailyRate: item.dailyRateMinor / 100,
    status: item.status,
    revision: item.revision,
    owner: item.ownerName,
    ownerId: item.ownerId.toHexString(),
    image: item.image,
    moderation: item.moderation
      ? {
          reviewedAt: item.moderation.reviewedAt,
          reason: item.moderation.reason ?? null,
        }
      : null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export function createListings(db: Db, catalog: Catalog, photos: Photos) {
  const equipment = catalog.equipment;
  const bookings = db.collection(bookingCollection);
  const holds = db.collection(holdCollection);

  async function mutate<T>(
    id: string,
    actor: Actor,
    expected: number,
    action: (item: Equipment, session: ClientSession) => Promise<T>,
  ) {
    const result = await withEquipmentInventory(
      db,
      id,
      async (item, session) => {
        requireRevision(item, expected);
        return action(item, session);
      },
      { ownerId: ownerScope(actor) },
    );
    if (result === null) throw notFound();
    return result;
  }

  async function requireNoLiveRentals(
    equipmentId: string,
    session: ClientSession,
  ) {
    const now = new Date();
    const booking = await bookings.findOne(
      { equipmentId, ...liveBooking, endDate: { $gte: today(now) } },
      { session, projection: { _id: 1 } },
    );
    if (booking) throw blocked();
    const hold = await holds.findOne(
      { equipmentId, ...consumingHold(now) },
      { session, projection: { _id: 1 } },
    );
    if (hold) throw blocked();
  }

  return {
    async list(actor: Actor, query: z.infer<typeof listingQuery>) {
      await catalog.ready();
      const ownerId = ownerScope(actor);
      const match: Filter<Equipment> = {
        ...currentListings,
        ...(ownerId ? { ownerId } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.q ? { name: escapedRegex(query.q) } : {}),
      };
      return page<Equipment>(
        equipment,
        [{ $match: match }, { $sort: newest }],
        query,
      );
    },
    async get(id: string, actor: Actor) {
      const ownerId = ownerScope(actor);
      const item = await equipment.findOne({
        ...currentListings,
        _id: id,
        ...(ownerId ? { ownerId } : {}),
      });
      if (!item) throw notFound();
      return item;
    },
    async create(actor: Actor, input: ListingInput) {
      await catalog.ready();
      return db.client.withSession((session) =>
        session.withTransaction(async () => {
          const { price, photoId, ...fields } = input;
          const ownerId = new ObjectId(actor.id);
          const src = await photos.claim(photoId, ownerId, session);
          const now = new Date();
          const item: Equipment = {
            ...fields,
            ...priceFields(Math.round(price * 100), input.rentalType),
            _id: new ObjectId().toHexString(),
            image: { src, alt: input.name },
            ownerId,
            ownerName: actor.name,
            status: "pending",
            featured: false,
            revision: 1,
            createdAt: now,
            updatedAt: now,
          };
          await equipment.insertOne(item, { session });
          return item;
        }),
      );
    },
    edit(id: string, actor: Actor, input: ListingPatch) {
      return mutate(id, actor, input.revision, async (item, session) => {
        const { photoId, price, revision, ...changes } = input;
        const priceMinor =
          price === undefined ? item.priceMinor : Math.round(price * 100);
        const changed = Object.entries(changes).some(
          ([key, value]) => item[key as keyof Equipment] !== value,
        );
        if (!changed && !photoId && priceMinor === item.priceMinor) return item;

        await requireNoLiveRentals(id, session);
        const src = photoId
          ? await photos.claim(photoId, new ObjectId(actor.id), session)
          : item.image.src;
        const next: Partial<Equipment> = {
          ...changes,
          ...priceFields(priceMinor, changes.rentalType ?? item.rentalType),
          image: { src, alt: changes.name ?? item.image.alt },
          status: "pending",
          revision: revision + 1,
          updatedAt: new Date(),
        };
        await equipment.updateOne(
          { _id: id },
          { $set: next, $unset: { moderation: "" } },
          { session },
        );
        return { ...item, ...next, moderation: undefined };
      });
    },
    review(id: string, actor: Actor, input: Review) {
      return mutate(id, actor, input.revision, async (item, session) => {
        const reason = input.status === "rejected" ? input.reason : undefined;
        if (item.status === input.status && item.moderation?.reason === reason)
          return item;
        if (input.status === "rejected")
          await requireNoLiveRentals(id, session);
        const now = new Date();
        const next = {
          status: input.status,
          revision: input.revision + 1,
          updatedAt: now,
          moderation: {
            reviewedAt: now,
            reviewedBy: new ObjectId(actor.id),
            ...(reason ? { reason } : {}),
          },
        };
        await equipment.updateOne({ _id: id }, { $set: next }, { session });
        return { ...item, ...next };
      });
    },
    remove(id: string, actor: Actor, revision: number) {
      return mutate(id, actor, revision, async (_item, session) => {
        await requireNoLiveRentals(id, session);
        const now = new Date();
        await equipment.updateOne(
          { _id: id },
          { $set: { deletedAt: now, updatedAt: now }, $inc: { revision: 1 } },
          { session },
        );
      });
    },
  };
}
