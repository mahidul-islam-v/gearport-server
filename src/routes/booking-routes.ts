import express, { Router, type RequestHandler } from "express";
import type { Db } from "mongodb";

import {
  currentIdentity,
  verifyAdmin,
  verifyOwner,
  verifyRenter,
} from "../auth/middleware.js";
import { pagination } from "../marketplace/equipment.js";
import {
  bookingQuery,
  cancelInput,
  createBookings,
} from "../transactions/bookings.js";
import { recordId } from "../transactions/holds.js";
import { databaseUnavailable } from "./marketplace-errors.js";

export function bookingRoutes(
  verifyToken: RequestHandler,
  db?: Db,
  now?: () => Date,
) {
  const router = Router();
  const roles = {
    customer: verifyRenter,
    owner: verifyOwner,
    admin: verifyAdmin,
  };
  const bookings = db ? createBookings(db, now) : undefined;

  for (const [role, guard] of Object.entries(roles)) {
    const base = "/" + role + "/bookings";
    router.get(base, verifyToken, guard, async (request, response) => {
      if (!bookings) return databaseUnavailable(response);
      const query = bookingQuery.parse(request.query);
      const { data, total } = await bookings.list(
        currentIdentity(response)!,
        query,
      );
      response.json({
        data,
        pagination: pagination(query.page, query.pageSize, total),
      });
    });
    router.get(base + "/:id", verifyToken, guard, async (request, response) => {
      if (!bookings) return databaseUnavailable(response);
      const data = await bookings.get(
        currentIdentity(response)!,
        recordId.parse(request.params.id),
      );
      response.json({ data });
    });
  }

  const json = express.json({ limit: "4kb", inflate: false });
  router.patch(
    "/admin/bookings/:id",
    verifyToken,
    verifyAdmin,
    json,
    async (request, response) => {
      if (!bookings) return databaseUnavailable(response);
      cancelInput.parse(request.body);
      const data = await bookings.cancel(
        currentIdentity(response)!.id,
        recordId.parse(request.params.id),
      );
      response.json({ data });
    },
  );

  return router;
}
