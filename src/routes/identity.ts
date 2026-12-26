import express, { Router, type RequestHandler } from "express";
import { ObjectId } from "mongodb";

import {
  authUnavailable,
  createVerifyToken,
  currentIdentity,
  currentSessionId,
  forbidden,
  unauthenticated,
  verifyAdmin,
  verifyOwner,
  verifyProfileOwner,
  verifyRenter,
  type IdentityOptions,
} from "../auth/middleware.js";
import {
  createUserManagement,
  roleInput,
  usersQuery,
} from "../auth/user-management.js";
import { pagination } from "../marketplace/equipment.js";
import { recordId } from "../transactions/holds.js";
import {
  databaseUnavailable,
  marketplaceErrors,
} from "./marketplace-errors.js";

export function identityRoutes(options?: IdentityOptions) {
  const router = Router();
  const verifyToken: RequestHandler = options
    ? createVerifyToken(options)
    : (_request, response) => authUnavailable(response);
  const profile: RequestHandler = (_request, response) => {
    response.json({ data: currentIdentity(response) });
  };

  router.get("/me", verifyToken, profile);
  router.get("/users/:id", verifyToken, verifyProfileOwner, profile);
  router.get("/dashboard/customer", verifyToken, verifyRenter, profile);
  router.get("/dashboard/owner", verifyToken, verifyOwner, profile);
  router.get("/dashboard/admin", verifyToken, verifyAdmin, profile);

  const users = options ? createUserManagement(options.db) : undefined;
  router.get(
    "/admin/users",
    verifyToken,
    verifyAdmin,
    async (request, response) => {
      if (!users) return databaseUnavailable(response);
      const query = usersQuery.parse(request.query);
      const actorId = new ObjectId(currentIdentity(response)!.id);
      const { data, total } = await users.list(actorId, query);
      response.json({
        data,
        pagination: pagination(query.page, query.pageSize, total),
      });
    },
  );

  router.patch(
    "/admin/users/:id/role",
    verifyToken,
    verifyAdmin,
    express.json({ limit: "4kb", inflate: false }),
    async (request, response) => {
      if (!users) return databaseUnavailable(response);
      const userId = recordId.parse(request.params.id);
      const input = roleInput.parse(request.body);
      const actorId = new ObjectId(currentIdentity(response)!.id);
      const result = await users.changeRole(
        actorId,
        currentSessionId(response)!,
        userId,
        input,
      );
      if (result.error === "unauthenticated") return unauthenticated(response);
      if (result.error === "forbidden") return forbidden(response);
      response.json({ data: result.data });
    },
  );
  router.use(marketplaceErrors);
  return router;
}
