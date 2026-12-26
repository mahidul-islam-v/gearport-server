import { ObjectId, type Db } from "mongodb";
import { z } from "zod";

import { escapedRegex, newest, page } from "../marketplace/catalog.js";
import { paging, searchQuery } from "../marketplace/equipment.js";
import { MarketplaceError } from "../routes/marketplace-errors.js";
import { findActiveSession, roles, type Role } from "./middleware.js";

export const usersQuery = z.strictObject({
  ...paging,
  q: searchQuery,
  role: z.enum(roles).optional(),
  sort: z.enum(["newest", "oldest"]).default("newest"),
});

export const roleInput = z.strictObject({
  role: z.enum(roles),
  expectedRoleVersion: z.int().nonnegative(),
});

type User = {
  _id: ObjectId;
  name: string;
  email: string;
  image?: string | null;
  role: Role;
  roleVersion?: number;
  createdAt: Date;
};

const userFields = {
  name: 1,
  email: 1,
  image: 1,
  role: 1,
  roleVersion: 1,
  createdAt: 1,
} as const;

function userRow(user: User, actorId: ObjectId) {
  return {
    id: user._id.toHexString(),
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    role: user.role,
    roleVersion: user.roleVersion ?? 0,
    createdAt: user.createdAt,
    isCurrentUser: user._id.equals(actorId),
  };
}

export function createUserManagement(db: Db) {
  const users = db.collection<User>("users");
  const setup = db.collection<{ _id: string; revision: number }>(
    "identitySetup",
  );
  const lock = { _id: "admin-role-changes" };

  return {
    async list(actorId: ObjectId, query: z.infer<typeof usersQuery>) {
      const pattern = query.q ? escapedRegex(query.q) : null;
      const filter = {
        ...(query.role ? { role: query.role } : {}),
        ...(pattern ? { $or: [{ name: pattern }, { email: pattern }] } : {}),
      };
      const sort = query.sort === "newest" ? newest : { createdAt: 1, _id: 1 };
      const { data, total } = await page<User>(
        users,
        [{ $match: filter }, { $sort: sort }],
        query,
        [{ $project: userFields }],
      );
      return { data: data.map((user) => userRow(user, actorId)), total };
    },

    async changeRole(
      actorId: ObjectId,
      actorSessionId: ObjectId,
      userId: ObjectId,
      { role, expectedRoleVersion }: z.infer<typeof roleInput>,
    ) {
      // A seed outside the transaction lets concurrent first requests update
      // the same existing document even when no roles have changed before.
      await setup.updateOne(
        lock,
        { $setOnInsert: { revision: 0 } },
        { upsert: true },
      );
      return db.client.withSession((session) =>
        session.withTransaction(async () => {
          // Serializes all role decisions and prevents concurrent Admin demotions
          // from each counting the other Admin in an older snapshot.
          await setup.updateOne(lock, { $inc: { revision: 1 } }, { session });
          if (
            !(await findActiveSession(db, actorId, actorSessionId, session))
          ) {
            return { error: "unauthenticated" } as const;
          }
          const actor = await users.findOne(
            { _id: actorId },
            { session, projection: { name: 1, role: 1 } },
          );
          if (!actor) return { error: "unauthenticated" } as const;
          if (actor.role !== "admin") return { error: "forbidden" } as const;

          const target = await users.findOne(
            { _id: userId },
            { session, projection: userFields },
          );
          if (!target) {
            throw new MarketplaceError(
              404,
              "USER_NOT_FOUND",
              "User was not found.",
            );
          }
          const roleVersion = target.roleVersion ?? 0;
          if (roleVersion !== expectedRoleVersion) {
            throw new MarketplaceError(
              409,
              "ROLE_CHANGED",
              "This role changed. Reload the user before saving.",
            );
          }
          const changed = target.role !== role;
          if (changed && target.role === "admin") {
            const another = await users.findOne(
              { _id: { $ne: userId }, role: "admin" },
              { session, projection: { _id: 1 } },
            );
            if (!another) {
              throw new MarketplaceError(
                409,
                "LAST_ADMIN",
                "At least one Admin must remain.",
              );
            }
          }
          const user = {
            ...target,
            role,
            roleVersion: roleVersion + Number(changed),
          };
          if (changed) {
            await users.updateOne(
              { _id: userId },
              {
                $set: {
                  role,
                  roleVersion: user.roleVersion,
                  updatedAt: new Date(),
                },
              },
              { session },
            );
          }
          return {
            data: {
              user: userRow(user, actorId),
              previousRole: target.role,
              changedBy: { id: actorId.toHexString(), name: actor.name },
              changed,
            },
          };
        }),
      );
    },
  };
}
