import { z } from "zod";
import type { ObjectId } from "mongodb";

export const categoryLabels = {
  photography: "Photography",
  construction: "Construction",
  "camping-outdoors": "Camping & outdoors",
  transport: "Transport",
  agriculture: "Agriculture",
  "gaming-vr": "Gaming & VR",
  events: "Events",
  electronics: "Electronics",
} as const;
export const categories = Object.keys(
  categoryLabels,
) as (keyof typeof categoryLabels)[];
export const rentalTypes = ["daily", "weekly", "monthly"] as const;
export const statuses = ["pending", "approved", "rejected"] as const;
export const periodDays = { daily: 1, weekly: 7, monthly: 30 } as const;

export type EquipmentImage = { src: string; alt: string };

export type Equipment = {
  _id: string;
  name: string;
  category: keyof typeof categoryLabels;
  area: string;
  city: string;
  description: string;
  condition: string;
  brand: string;
  model: string;
  terms: string;
  units: number;
  rentalType: (typeof rentalTypes)[number];
  priceMinor: number;
  dailyRateMinor: number;
  image: EquipmentImage;
  ownerId: ObjectId;
  ownerName: string;
  status: (typeof statuses)[number];
  featured: boolean;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date;
  moderation?: { reviewedBy: ObjectId; reviewedAt: Date; reason?: string };
  inventoryVersion?: number;
};

export type PublicEquipment = Equipment & { availableQuantity: number };

export function summary(item: PublicEquipment, quantity = 1) {
  return {
    id: item._id,
    name: item.name,
    category: item.category,
    area: item.area,
    city: item.city,
    image: item.image,
    price: item.priceMinor / 100,
    rentalType: item.rentalType,
    dailyRate: item.dailyRateMinor / 100,
    currency: "BDT" as const,
    available: item.availableQuantity >= quantity,
  };
}

export function detail(item: PublicEquipment, quantity = 1) {
  return {
    ...summary(item, quantity),
    gallery: [item.image],
    description: item.description,
    included: item.description,
    condition: item.condition,
    brand: item.brand,
    model: item.model,
    terms: item.terms,
    owner: item.ownerName,
    units: item.units,
    availableQuantity: item.availableQuantity,
  };
}

export const dayMs = 86_400_000;
export const dhakaTimeZone = "Asia/Dhaka";
const dhakaDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: dhakaTimeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function calendarDate(key: string) {
  return new Date(key + "T00:00:00Z");
}

export function today(now: Date) {
  return calendarDate(dhakaDate.format(now));
}

export const day = z.iso.date().refine((value) => value >= "1900-01-01");
const range = {
  start: day.optional(),
  end: day.optional(),
};

export function validRange({ start, end }: { start?: string; end?: string }) {
  if (!start || !end) return start === end;
  return (
    start <= end &&
    calendarDate(end).getTime() - calendarDate(start).getTime() < 366 * dayMs
  );
}

export function dateRange(query: { start?: string; end?: string }, now: Date) {
  const defaultDate = today(now);
  return {
    startDate: query.start ? calendarDate(query.start) : defaultDate,
    endDate: query.end ? calendarDate(query.end) : defaultDate,
  };
}

const queryInteger = (max: number) =>
  z
    .string()
    .regex(/^\d{1,8}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(max));
const queryAmount = z
  .string()
  .regex(/^\d{1,7}(?:\.\d{1,2})?$/)
  .transform((value) => Math.round(Number(value) * 100));

export const quantityLimit = 999;
export const paging = {
  page: queryInteger(100_000).prefault("1"),
  pageSize: queryInteger(50).prefault("6"),
};
export const searchQuery = z.string().trim().max(120).optional();
export const catalogQuery = z
  .strictObject({
    ...paging,
    ...range,
    q: searchQuery,
    location: z.string().trim().max(100).optional(),
    category: z.enum(categories).optional(),
    rentalType: z.enum(rentalTypes).optional(),
    min: queryAmount.optional(),
    max: queryAmount.optional(),
    available: z.enum(["0", "1"]).optional(),
    quantity: queryInteger(quantityLimit).optional(),
    sort: z.enum(["newest", "price-asc", "price-desc"]).default("newest"),
  })
  .refine(validRange, {
    path: ["end"],
    message: "Use paired rental dates in order, up to 366 days.",
  })
  .refine(
    ({ min, max }) => min === undefined || max === undefined || min <= max,
    {
      path: ["max"],
      message: "Maximum price must be at least the minimum price.",
    },
  );

export const detailQuery = z
  .strictObject({
    ...range,
    quantity: queryInteger(quantityLimit).prefault("1"),
  })
  .refine(validRange, {
    path: ["end"],
    message: "Use paired rental dates in order, up to 366 days.",
  });

export const equipmentId = z
  .string()
  .regex(/^(?:[a-f0-9]{24}|gp-[a-z0-9]{1,20})$/);

export function pagination(page: number, pageSize: number, totalItems: number) {
  return {
    page,
    pageSize,
    totalItems,
    totalPages: Math.ceil(totalItems / pageSize),
  };
}
