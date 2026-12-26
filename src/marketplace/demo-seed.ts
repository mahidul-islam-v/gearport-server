import type { Db, ObjectId } from "mongodb";

import { calendarDate, type Equipment } from "./equipment.js";
import { equipmentCollection } from "./inventory.js";

type SeedListing = Pick<
  Equipment,
  | "_id"
  | "name"
  | "category"
  | "area"
  | "city"
  | "brand"
  | "model"
  | "rentalType"
  | "units"
  | "priceMinor"
  | "dailyRateMinor"
  | "description"
> & { photo: string };

const demo: readonly SeedListing[] = [
  {
    _id: "gp-007",
    name: "Sony A7 III + 28–70mm lens",
    category: "photography",
    area: "Dhanmondi",
    city: "Dhaka",
    brand: "Sony",
    model: "A7 III",
    units: 2,
    rentalType: "daily",
    priceMinor: 200_000,
    dailyRateMinor: 200_000,
    description:
      "A full-frame mirrorless camera with a 28–70mm zoom lens, two batteries, a charger and a padded carry bag.",
    photo: "/images/equipment/catalog-0.jpg",
  },
  {
    _id: "gp-008",
    name: "Cordless drill kit",
    category: "construction",
    area: "Uttara",
    city: "Dhaka",
    brand: "DeWalt",
    model: "20V Max",
    units: 3,
    rentalType: "daily",
    priceMinor: 55_000,
    dailyRateMinor: 55_000,
    description:
      "A cordless drill, two batteries, a charger and a drill-bit set in a rigid case.",
    photo: "/images/equipment/catalog-1.jpg",
  },
  {
    _id: "gp-009",
    name: "4-person camping tent",
    category: "camping-outdoors",
    area: "Zindabazar",
    city: "Sylhet",
    brand: "Quechua",
    model: "MH100",
    units: 2,
    rentalType: "daily",
    priceMinor: 80_000,
    dailyRateMinor: 80_000,
    description:
      "A four-person dome tent with rainfly, stakes, guy lines and carrying bag.",
    photo: "/images/equipment/catalog-2.jpg",
  },
  {
    _id: "gp-010",
    name: "Portable PA speaker",
    category: "events",
    area: "Banani",
    city: "Dhaka",
    brand: "JBL",
    model: "EON ONE Compact",
    units: 2,
    rentalType: "daily",
    priceMinor: 70_000,
    dailyRateMinor: 70_000,
    description:
      "A portable PA speaker with its power charger and audio cable.",
    photo: "/images/equipment/catalog-3.jpg",
  },
  {
    _id: "gp-011",
    name: "Mini camera drone",
    category: "electronics",
    area: "Khulshi",
    city: "Chattogram",
    brand: "DJI",
    model: "Mini 3",
    units: 2,
    rentalType: "daily",
    priceMinor: 160_000,
    dailyRateMinor: 160_000,
    description:
      "A compact camera drone with controller, spare battery and travel case.",
    photo: "/images/equipment/catalog-4.jpg",
  },
  {
    _id: "gp-012",
    name: "VR headset",
    category: "gaming-vr",
    area: "Mirpur",
    city: "Dhaka",
    brand: "Meta",
    model: "Quest 2",
    units: 1,
    rentalType: "daily",
    priceMinor: 95_000,
    dailyRateMinor: 95_000,
    description:
      "A standalone VR headset with two controllers and charging cable.",
    photo: "/images/equipment/catalog-5.jpg",
  },
  {
    _id: "gp-013",
    name: "Camera tripod",
    category: "photography",
    area: "Dhanmondi",
    city: "Dhaka",
    brand: "Manfrotto",
    model: "Compact",
    units: 4,
    rentalType: "weekly",
    priceMinor: 175_000,
    dailyRateMinor: 25_000,
    description:
      "An adjustable travel tripod with a quick-release head and soft carrying case.",
    photo: "/images/home/15.jpg",
  },
  {
    _id: "gp-014",
    name: "HD projector",
    category: "electronics",
    area: "Banani",
    city: "Dhaka",
    brand: "Epson",
    model: "EH-TW750",
    units: 0,
    rentalType: "monthly",
    priceMinor: 2_700_000,
    dailyRateMinor: 90_000,
    description:
      "A home cinema projector with remote, power cable and HDMI cable.",
    photo: "/images/home/16.jpg",
  },
];

function isDemoDatabase(name: string) {
  return /^gearport_demo(?:_[a-z0-9]+)*$/.test(name);
}

export function localDemoUri(uri: string, database: string) {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new Error("The demo seed requires a loopback MongoDB connection.");
  }
  if (
    !isDemoDatabase(database) ||
    url.protocol !== "mongodb:" ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw new Error(
      "Use an explicit loopback URI and a database named gearport_demo or gearport_demo_<label>.",
    );
  }
  // Do not discover or connect to additional hosts from the replica configuration.
  const result = new URL("mongodb://" + url.host + "/");
  const replicaSet = url.searchParams.get("replicaSet");
  if (replicaSet) result.searchParams.set("replicaSet", replicaSet);
  result.searchParams.set("directConnection", "true");
  return result.href;
}

export async function seedDemoCatalog(db: Db, ownerId: ObjectId) {
  if (!isDemoDatabase(db.databaseName))
    throw new Error("A local demo database is required.");
  const owner = await db
    .collection<{ name: string; role: string }>("users")
    .findOne({ _id: ownerId, role: "owner" }, { projection: { name: 1 } });
  if (!owner?.name)
    throw new Error(
      "Provide the ID of an existing GearPort Owner in the demo database.",
    );

  const date = calendarDate("2026-12-25").getTime();
  const result = await db.collection<Equipment>(equipmentCollection).bulkWrite(
    demo.map(({ photo, ...item }, index) => {
      const featured = index < 6;
      const createdAt = new Date(
        date + (featured ? -index : 2 - (index - 6)) * 60_000,
      );
      const { _id, ...fields } = item;
      return {
        updateOne: {
          filter: { _id },
          update: {
            $setOnInsert: {
              ...fields,
              ownerId,
              ownerName: owner.name,
              image: { src: photo, alt: item.name },
              condition: "Excellent",
              terms:
                "Return the complete kit in its case at the end of the rental.",
              status: "approved",
              featured,
              revision: 1,
              createdAt,
              updatedAt: createdAt,
            },
          },
          upsert: true,
        },
      };
    }),
  );
  return result.upsertedCount;
}
