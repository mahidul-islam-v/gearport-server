import express, { Router, type RequestHandler } from "express";
import type { Db } from "mongodb";
import { z } from "zod";

import { currentIdentity, verifyRenter } from "../auth/middleware.js";
import type { Catalog } from "../marketplace/catalog.js";
import {
  createHolds,
  quoteInput,
  recordId,
  reserveInput,
  type CheckoutOptions,
} from "../transactions/holds.js";
import { createPayments } from "../transactions/payments.js";
import { createStripeProvider } from "../transactions/stripe.js";
import { databaseUnavailable, MarketplaceError } from "./marketplace-errors.js";

const reconcileInput = z.strictObject({ cancel: z.boolean().default(false) });

export function checkoutRoutes(
  verifyToken: RequestHandler,
  db?: Db,
  catalog?: Catalog,
  options?: CheckoutOptions,
  origin?: string,
) {
  const router = Router();
  const base = "/customer/checkout";
  router.use(base, verifyToken, verifyRenter);
  if (!db || !catalog) {
    router.use(base, (_request, response) => databaseUnavailable(response));
    router.post("/webhooks/stripe", (_request, response) =>
      databaseUnavailable(response),
    );
    return router;
  }

  const holds = createHolds(db, catalog, options?.now);
  const provider = options?.provider
    ? createStripeProvider(options.provider)
    : undefined;
  const payments = createPayments(db, provider, origin, options?.now);
  const json = express.json({ limit: "16kb", inflate: false });

  router.post(base + "/quote", json, async (request, response) => {
    const actor = currentIdentity(response)!;
    response.json({
      data: await holds.quote(actor, quoteInput.parse(request.body)),
    });
  });
  router.post(base, json, async (request, response) => {
    const actor = currentIdentity(response)!;
    const input = reserveInput.parse(request.body);
    const { hold, created } = await holds
      .reserve(actor, input)
      .catch(async (error: unknown) => {
        if (
          !(
            error instanceof MarketplaceError &&
            error.code === "INSUFFICIENT_INVENTORY"
          ) ||
          !(await payments.reconcileOverlaps(input))
        )
          throw error;
        return holds.reserve(actor, input);
      });
    response
      .location("/api" + base + "/" + hold._id.toHexString())
      .status(created ? 201 : 200)
      .json({ data: await payments.view(hold) });
  });
  router.get(base + "/:id", async (request, response) => {
    const hold = await holds.get(
      currentIdentity(response)!,
      recordId.parse(request.params.id),
    );
    response.json({ data: await payments.view(hold) });
  });
  router.post(base + "/:id/session", async (request, response) => {
    const hold = await holds.get(
      currentIdentity(response)!,
      recordId.parse(request.params.id),
    );
    const result = await payments.verify(hold, true, false);
    response.json({
      data: await payments.view(result.hold, result.checkoutUrl),
    });
  });
  router.post(base + "/:id/reconcile", json, async (request, response) => {
    const { cancel } = reconcileInput.parse(request.body ?? {});
    const hold = await holds.get(
      currentIdentity(response)!,
      recordId.parse(request.params.id),
    );
    const result = await payments.verify(hold, false, cancel);
    response.json({ data: await payments.view(result.hold) });
  });
  router.post(
    "/webhooks/stripe",
    express.raw({
      type: "application/json",
      inflate: false,
      limit: "256kb",
    }),
    async (request, response) => {
      await payments.webhook(request.body, request.get("Stripe-Signature"));
      response.json({ received: true });
    },
  );
  return router;
}
