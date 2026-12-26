import { MongoServerError, ObjectId } from "mongodb";

import type { createDatabase } from "../config/mongodb.js";

export async function bootstrapAdmin(
  { client, db }: ReturnType<typeof createDatabase>,
  userId: string,
) {
  if (!/^[a-f0-9]{24}$/i.test(userId)) {
    throw new Error("Provide the ID of the Customer account you control.");
  }
  const id = new ObjectId(userId);
  const users = db.collection("users");
  const setup = db.collection<{
    _id: string;
    userId: ObjectId;
    completedAt: Date;
  }>("identitySetup");

  try {
    await client.withSession((session) =>
      session.withTransaction(async () => {
        await setup.insertOne(
          { _id: "initial-admin", userId: id, completedAt: new Date() },
          { session },
        );
        if (
          await users.findOne(
            { role: "admin" },
            { session, projection: { _id: 1 } },
          )
        ) {
          throw new Error("An Admin already exists.");
        }
        const result = await users.updateOne(
          { _id: id, role: "customer" },
          { $set: { role: "admin", updatedAt: new Date() } },
          { session },
        );
        if (result.modifiedCount !== 1)
          throw new Error("The specified Customer account was not found.");
      }),
    );
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) {
      throw new Error("Initial Admin setup already completed.", {
        cause: error,
      });
    }
    throw error;
  }
}
