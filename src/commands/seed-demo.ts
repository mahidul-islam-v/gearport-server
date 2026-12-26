import { ObjectId } from "mongodb";

import { loadConfig } from "../config/env.js";
import { createDatabase } from "../config/mongodb.js";
import { localDemoUri, seedDemoCatalog } from "../marketplace/demo-seed.js";

async function main() {
  const [flag, ownerId, ...extra] = process.argv.slice(2);
  if (
    flag !== "--local-demo" ||
    !ownerId ||
    !/^[a-f0-9]{24}$/i.test(ownerId) ||
    extra.length
  ) {
    throw new Error(
      "Run npm run seed:demo -- --local-demo <existing-owner-id>.",
    );
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("The demo seed is available for local use only.");
  }
  const { mongoUri, mongoDb } = loadConfig(process.env);
  const uri = localDemoUri(mongoUri ?? "", mongoDb);
  const database = createDatabase(uri, mongoDb);
  try {
    const inserted = await seedDemoCatalog(database.db, new ObjectId(ownerId));
    console.log("GearPort demo listings inserted:", inserted);
  } finally {
    await database.close();
  }
}

try {
  await main();
} catch (error) {
  const message =
    error instanceof Error && error.constructor === Error
      ? error.message
      : "The local GearPort demo seed could not be completed.";
  console.error(message);
  process.exitCode = 1;
}
