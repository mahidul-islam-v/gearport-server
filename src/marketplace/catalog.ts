import type { Collection, Db, Document, Filter } from "mongodb";
import type { z } from "zod";

import {
  categoryLabels,
  dateRange,
  type Equipment,
  type PublicEquipment,
  type catalogQuery,
  type detailQuery,
} from "./equipment.js";
import {
  availabilityStages,
  bookingCollection,
  holdCollection,
  currentListings,
  equipmentCollection,
} from "./inventory.js";

type CatalogQuery = z.infer<typeof catalogQuery>;

export const publicListings = {
  ...currentListings,
  status: "approved",
} as const;
export const newest = { createdAt: -1, _id: 1 } as const;

export function escapedRegex(value: string) {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}

function catalogFilter(query: CatalogQuery): Filter<Equipment> {
  const filters: Filter<Equipment>[] = [];
  for (const term of query.q?.split(/\s+/) ?? []) {
    const match = escapedRegex(term);
    const labels = Object.entries(categoryLabels)
      .filter(([key, label]) => match.test(key) || match.test(label))
      .map(([key]) => key as Equipment["category"]);
    filters.push({
      $or: [
        { name: match },
        { area: match },
        { city: match },
        { category: { $in: labels } },
      ],
    });
  }
  for (const term of query.location?.split(/[\s,]+/).filter(Boolean) ?? []) {
    const match = escapedRegex(term);
    filters.push({ $or: [{ area: match }, { city: match }] });
  }
  return {
    ...publicListings,
    ...(filters.length ? { $and: filters } : {}),
    ...(query.category ? { category: query.category } : {}),
    ...(query.rentalType ? { rentalType: query.rentalType } : {}),
    ...(query.min !== undefined || query.max !== undefined
      ? {
          dailyRateMinor: {
            ...(query.min !== undefined ? { $gte: query.min } : {}),
            ...(query.max !== undefined ? { $lte: query.max } : {}),
          },
        }
      : {}),
  };
}

type Page<T> = { data: T[]; count: { total: number }[] };

export async function page<T>(
  collection: Pick<Collection, "aggregate">,
  stages: Document[],
  { page, pageSize }: { page: number; pageSize: number },
  dataStages: Document[] = [],
) {
  const result = await collection
    .aggregate<Page<T>>(
      [
        ...stages,
        {
          $facet: {
            data: [
              { $skip: (page - 1) * pageSize },
              { $limit: pageSize },
              ...dataStages,
            ],
            count: [{ $count: "total" }],
          },
        },
      ],
      { maxTimeMS: 5000 },
    )
    .next();
  return { data: result?.data ?? [], total: result?.count[0]?.total ?? 0 };
}

export function createCatalog(db: Db) {
  const equipment = db.collection<Equipment>(equipmentCollection);
  let indexes: Promise<unknown> | undefined;
  function ready() {
    indexes ??= Promise.all([
      equipment.createIndexes([
        { key: { status: 1, ...newest }, name: "catalog_newest" },
        { key: { ownerId: 1, ...newest }, name: "owner_equipment_newest" },
        {
          key: { status: 1, featured: -1, ...newest },
          name: "catalog_featured",
        },
        {
          key: { status: 1, dailyRateMinor: 1, ...newest },
          name: "catalog_price_asc",
        },
        {
          key: { status: 1, dailyRateMinor: -1, ...newest },
          name: "catalog_price_desc",
        },
      ]),
      db
        .collection(bookingCollection)
        .createIndex({ equipmentId: 1, status: 1, endDate: 1 }),
      db
        .collection(holdCollection)
        .createIndex({ equipmentId: 1, status: 1, endDate: 1 }),
    ]).catch((error: unknown) => {
      indexes = undefined;
      throw error;
    });
    return indexes;
  }

  return {
    equipment,
    ready,
    async list(query: CatalogQuery, now: Date) {
      await ready();
      const sort =
        query.sort === "newest"
          ? newest
          : { dailyRateMinor: query.sort === "price-asc" ? 1 : -1, ...newest };
      const stages: Document[] = [
        { $match: catalogFilter(query) },
        { $sort: sort },
      ];
      const availability = availabilityStages(dateRange(query, now), now);
      const mode =
        query.available ?? (query.start || query.quantity ? "1" : undefined);
      if (mode) {
        const quantity = query.quantity ?? 1;
        stages.push(...availability, {
          $match: {
            availableQuantity:
              mode === "1" ? { $gte: quantity } : { $lt: quantity },
          },
        });
      }
      return page<PublicEquipment>(
        equipment,
        stages,
        query,
        mode ? [] : availability,
      );
    },
    async home(kind: "featured" | "recent", now: Date) {
      await ready();
      return equipment
        .aggregate<PublicEquipment>(
          [
            { $match: publicListings },
            {
              $sort: kind === "featured" ? { featured: -1, ...newest } : newest,
            },
            { $limit: kind === "featured" ? 6 : 2 },
            ...availabilityStages(dateRange({}, now), now),
          ],
          { maxTimeMS: 5000 },
        )
        .toArray();
    },
    async publicDetail(
      id: string,
      query: z.infer<typeof detailQuery>,
      now: Date,
    ) {
      await ready();
      return equipment
        .aggregate<PublicEquipment>(
          [
            { $match: { ...publicListings, _id: id } },
            ...availabilityStages(dateRange(query, now), now),
          ],
          { maxTimeMS: 5000 },
        )
        .next();
    },
  };
}

export type Catalog = ReturnType<typeof createCatalog>;
