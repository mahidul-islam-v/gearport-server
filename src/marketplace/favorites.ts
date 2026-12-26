import {
  type Db,
  type Document,
  MongoServerError,
  type ObjectId,
} from "mongodb";

import { notFound } from "../routes/marketplace-errors.js";
import { type Catalog, page, publicListings } from "./catalog.js";
import { dateRange, type PublicEquipment } from "./equipment.js";
import { availabilityStages, equipmentCollection } from "./inventory.js";

type Favorite = { customerId: ObjectId; equipmentId: string; savedAt: Date };
type FavoriteEquipment = PublicEquipment & Pick<Favorite, "savedAt">;

export function createFavorites(db: Db, catalog: Catalog) {
  const favorites = db.collection<Favorite>("favorites");
  let indexes: Promise<string[]> | undefined;
  async function ready() {
    indexes ??= favorites
      .createIndexes([
        {
          key: { customerId: 1, equipmentId: 1 },
          unique: true,
          name: "favorites_customer_equipment",
        },
        {
          key: { customerId: 1, savedAt: -1, equipmentId: 1 },
          name: "favorites_customer_recent",
        },
      ])
      .catch((error: unknown) => {
        indexes = undefined;
        throw error;
      });
    await indexes;
  }

  async function visible(id: string) {
    return catalog.equipment.findOne(
      { ...publicListings, _id: id },
      { projection: { _id: 1 } },
    );
  }

  return {
    async add(customerId: ObjectId, equipmentId: string) {
      if (!(await visible(equipmentId))) throw notFound();
      await ready();
      const key = { customerId, equipmentId };
      try {
        await favorites.updateOne(
          key,
          { $setOnInsert: { ...key, savedAt: new Date() } },
          { upsert: true },
        );
      } catch (error) {
        // Competing inserts can reach the unique index before the winner is visible.
        if (!(error instanceof MongoServerError && error.code === 11000))
          throw error;
        await favorites.updateOne(
          key,
          { $setOnInsert: { ...key, savedAt: new Date() } },
          { upsert: true },
        );
      }
    },
    async remove(customerId: ObjectId, equipmentId: string) {
      await ready();
      await favorites.deleteOne({ customerId, equipmentId });
    },
    async isSaved(customerId: ObjectId, equipmentId: string) {
      await ready();
      const [favorite, equipment] = await Promise.all([
        favorites.findOne(
          { customerId, equipmentId },
          { projection: { _id: 1 } },
        ),
        visible(equipmentId),
      ]);
      return Boolean(favorite && equipment);
    },
    async list(
      customerId: ObjectId,
      query: { page: number; pageSize: number },
      now: Date,
    ) {
      await Promise.all([ready(), catalog.ready()]);
      const visibleFavorites: Document[] = [
        { $match: { customerId } },
        { $sort: { savedAt: -1, equipmentId: 1 } },
        {
          $lookup: {
            from: equipmentCollection,
            localField: "equipmentId",
            foreignField: "_id",
            as: "equipment",
            pipeline: [{ $match: publicListings }],
          },
        },
        { $unwind: "$equipment" },
      ];
      return page<FavoriteEquipment>(favorites, visibleFavorites, query, [
        {
          $replaceWith: {
            $mergeObjects: ["$equipment", { savedAt: "$savedAt" }],
          },
        },
        ...availabilityStages(dateRange({}, now), now),
      ]);
    },
  };
}
