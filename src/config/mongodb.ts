import { MongoClient } from "mongodb";

export function createDatabase(uri: string, name: string) {
  let client: MongoClient;
  try {
    client = new MongoClient(uri, {
      connectTimeoutMS: 1500,
      serverSelectionTimeoutMS: 1500,
      socketTimeoutMS: 2000,
    });
  } catch {
    throw new Error("Invalid environment configuration (MONGODB_URI).");
  }

  const db = client.db(name);
  return {
    client,
    db,
    ping: async () => {
      await db.command({ ping: 1 });
    },
    close: () => client.close(),
  };
}
