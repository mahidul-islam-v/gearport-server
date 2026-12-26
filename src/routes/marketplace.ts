import { Router, type RequestHandler } from "express";
import type { Db } from "mongodb";

import {
  authUnavailable,
  createVerifyToken,
  type IdentityOptions,
} from "../auth/middleware.js";
import { createCatalog } from "../marketplace/catalog.js";
import {
  catalogQuery,
  detail,
  detailQuery,
  equipmentId,
  pagination,
  summary,
} from "../marketplace/equipment.js";
import {
  databaseUnavailable,
  marketplaceErrors,
  notFound,
} from "./marketplace-errors.js";

import type { ImageUploadOptions } from "../marketplace/photos.js";
import type { CheckoutOptions } from "../transactions/holds.js";
import { bookingRoutes } from "./booking-routes.js";
import { checkoutRoutes } from "./checkout-routes.js";
import { listingRoutes } from "./listing-routes.js";
import { favoriteRoutes } from "./favorite-routes.js";

export type MarketplaceOptions = {
  db: Db;
  imageUpload?: ImageUploadOptions;
  checkout?: CheckoutOptions;
};

export function marketplaceRoutes(
  identity?: IdentityOptions,
  options?: MarketplaceOptions,
) {
  const router = Router();
  const verifyToken: RequestHandler = identity
    ? createVerifyToken(identity)
    : (_request, response) => authUnavailable(response);
  const catalog = options ? createCatalog(options.db) : undefined;

  router.get("/equipment", async (request, response) => {
    if (!catalog) return databaseUnavailable(response);
    const query = catalogQuery.parse(request.query);
    const { data, total } = await catalog.list(query, new Date());
    response.json({
      data: data.map((item) => summary(item, query.quantity)),
      pagination: pagination(query.page, query.pageSize, total),
    });
  });

  for (const kind of ["featured", "recent"] as const) {
    router.get("/equipment/" + kind, async (_request, response) => {
      if (!catalog) return databaseUnavailable(response);
      const data = await catalog.home(kind, new Date());
      response.json({ data: data.map((item) => summary(item)) });
    });
  }

  router.get("/equipment/:id", verifyToken, async (request, response) => {
    if (!catalog) return databaseUnavailable(response);
    const id = equipmentId.parse(request.params.id);
    const query = detailQuery.parse(request.query);
    const item = await catalog.publicDetail(id, query, new Date());
    if (!item) throw notFound();
    response.json({ data: detail(item, query.quantity) });
  });

  router.use(
    listingRoutes(verifyToken, options?.db, catalog, options?.imageUpload),
  );
  router.use(favoriteRoutes(verifyToken, options?.db, catalog));
  router.use(
    checkoutRoutes(
      verifyToken,
      options?.db,
      catalog,
      options?.checkout,
      identity?.issuer,
    ),
  );
  router.use(bookingRoutes(verifyToken, options?.db, options?.checkout?.now));
  router.use(marketplaceErrors);
  return router;
}
