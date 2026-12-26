import express, { Router, type RequestHandler } from "express";
import type { Db } from "mongodb";

import { currentIdentity, verifyRenter } from "../auth/middleware.js";
import type { Catalog } from "../marketplace/catalog.js";
import {
  checkoutData,
  createHolds,
  quoteInput,
  recordId,
  reserveInput,
  type CheckoutOptions,
} from "../transactions/holds.js";
import { databaseUnavailable } from "./marketplace-errors.js";

export function checkoutRoutes(
  verifyToken: RequestHandler,
  db?: Db,
  catalog?: Catalog,
  options?: CheckoutOptions,
) {
  const router = Router();
  const base = "/customer/checkout";
  router.use(base, verifyToken, verifyRenter);
  if (!db || !catalog) {
    router.use(base, (_request, response) => databaseUnavailable(response));
    return router;
  }

  const holds = createHolds(db, catalog, options?.now);
  const json = express.json({ limit: "16kb", inflate: false });

  router.post(base + "/quote", json, async (request, response) => {
    response.json({ data: await holds.quote(quoteInput.parse(request.body)) });
  });
  router.post(base, json, async (request, response) => {
    const actor = currentIdentity(response)!;
    const { hold, created } = await holds.reserve(
      actor,
      reserveInput.parse(request.body),
    );
    response
      .location("/api" + base + "/" + hold._id.toHexString())
      .status(created ? 201 : 200)
      .json({ data: checkoutData(hold, holds.now()) });
  });
  router.get(base + "/:id", async (request, response) => {
    const hold = await holds.get(
      currentIdentity(response)!,
      recordId.parse(request.params.id),
    );
    response.json({ data: checkoutData(hold, holds.now()) });
  });
  return router;
}
