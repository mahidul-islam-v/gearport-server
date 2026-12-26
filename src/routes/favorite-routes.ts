import { Router, type RequestHandler, type Response } from "express";
import { type Db, ObjectId } from "mongodb";
import { z } from "zod";

import { currentIdentity, verifyRenter } from "../auth/middleware.js";
import type { Catalog } from "../marketplace/catalog.js";
import {
  equipmentId,
  pagination,
  paging,
  summary,
} from "../marketplace/equipment.js";
import { createFavorites } from "../marketplace/favorites.js";
import { databaseUnavailable } from "./marketplace-errors.js";

const favoriteQuery = z.strictObject(paging);
const emptyQuery = z.strictObject({});

function customerId(response: Response) {
  return new ObjectId(currentIdentity(response)!.id);
}

export function favoriteRoutes(
  verifyToken: RequestHandler,
  db?: Db,
  catalog?: Catalog,
) {
  const router = Router();
  const path = "/customer/favorites";
  if (!db || !catalog) {
    router.use(path, verifyToken, verifyRenter, (_request, response) =>
      databaseUnavailable(response),
    );
    return router;
  }

  const favorites = createFavorites(db, catalog);
  router.get(path, verifyToken, verifyRenter, async (request, response) => {
    const query = favoriteQuery.parse(request.query);
    const { data, total } = await favorites.list(
      customerId(response),
      query,
      new Date(),
    );
    response.json({
      data: data.map((item) => ({ ...summary(item), savedAt: item.savedAt })),
      pagination: pagination(query.page, query.pageSize, total),
    });
  });

  router.get(
    path + "/:id",
    verifyToken,
    verifyRenter,
    async (request, response) => {
      emptyQuery.parse(request.query);
      const id = equipmentId.parse(request.params.id);
      const saved = await favorites.isSaved(customerId(response), id);
      response.json({ data: { equipmentId: id, saved } });
    },
  );

  router.post(
    path + "/:id",
    verifyToken,
    verifyRenter,
    async (request, response) => {
      emptyQuery.parse(request.query);
      const id = equipmentId.parse(request.params.id);
      await favorites.add(customerId(response), id);
      response.json({ data: { equipmentId: id, saved: true } });
    },
  );

  router.delete(
    path + "/:id",
    verifyToken,
    verifyRenter,
    async (request, response) => {
      emptyQuery.parse(request.query);
      const id = equipmentId.parse(request.params.id);
      await favorites.remove(customerId(response), id);
      response.status(204).end();
    },
  );

  return router;
}
