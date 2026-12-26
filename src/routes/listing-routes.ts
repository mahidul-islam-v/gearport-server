import express, { Router, type RequestHandler } from "express";
import { type Db, ObjectId } from "mongodb";

import {
  currentIdentity,
  verifyAdmin,
  verifyOwner,
} from "../auth/middleware.js";
import type { Catalog } from "../marketplace/catalog.js";
import { pagination } from "../marketplace/equipment.js";
import {
  createListing,
  createListings,
  deleteListing,
  editListing,
  listingParams,
  listingQuery,
  privateListing,
  reviewListing,
} from "../marketplace/listings.js";
import {
  createPhotos,
  type ImageUploadOptions,
  maxPhotoBytes,
} from "../marketplace/photos.js";
import { databaseUnavailable } from "./marketplace-errors.js";

export function listingRoutes(
  verifyToken: RequestHandler,
  db?: Db,
  catalog?: Catalog,
  imageUpload?: ImageUploadOptions,
) {
  const router = Router();
  if (!db || !catalog) {
    router.use(
      ["/owner/equipment", "/admin/equipment"],
      verifyToken,
      (_request, response) => databaseUnavailable(response),
    );
    return router;
  }

  const photos = createPhotos(db, imageUpload);
  const listings = createListings(db, catalog, photos);
  const rawPhoto = express.raw({
    type: () => true,
    inflate: false,
    limit: maxPhotoBytes,
  });
  const json = express.json({ limit: "32kb", inflate: false });

  for (const role of ["owner", "admin"] as const) {
    const base = "/" + role + "/equipment";
    const guard = role === "owner" ? verifyOwner : verifyAdmin;

    router.get(base, verifyToken, guard, async (request, response) => {
      const query = listingQuery.parse(request.query);
      const { data, total } = await listings.list(
        currentIdentity(response)!,
        query,
      );
      response.json({
        data: data.map(privateListing),
        pagination: pagination(query.page, query.pageSize, total),
      });
    });

    router.post(
      base + "/photos",
      verifyToken,
      guard,
      rawPhoto,
      async (request, response) => {
        const actor = currentIdentity(response)!;
        const type =
          (request.get("Content-Type") ?? "")
            .split(";")[0]
            ?.trim()
            .toLowerCase() ?? "";
        const photo = await photos.upload(
          new ObjectId(actor.id),
          type,
          request.body,
        );
        response.status(201).json({ data: photo });
      },
    );

    router.get(base + "/:id", verifyToken, guard, async (request, response) => {
      const { id } = listingParams.parse(request.params);
      const item = await listings.get(id, currentIdentity(response)!);
      response.json({ data: privateListing(item) });
    });

    router.patch(
      base + "/:id",
      verifyToken,
      guard,
      json,
      async (request, response) => {
        const { id } = listingParams.parse(request.params);
        const input = editListing.parse(request.body);
        const item = await listings.edit(id, currentIdentity(response)!, input);
        response.json({ data: privateListing(item) });
      },
    );

    router.delete(
      base + "/:id",
      verifyToken,
      guard,
      async (request, response) => {
        const { id } = listingParams.parse(request.params);
        const { revision } = deleteListing.parse(request.query);
        await listings.remove(id, currentIdentity(response)!, revision);
        response.status(204).end();
      },
    );
  }

  router.post(
    "/owner/equipment",
    verifyToken,
    verifyOwner,
    json,
    async (request, response) => {
      const input = createListing.parse(request.body);
      const item = await listings.create(currentIdentity(response)!, input);
      response
        .location("/api/owner/equipment/" + item._id)
        .status(201)
        .json({ data: privateListing(item) });
    },
  );

  router.patch(
    "/admin/equipment/:id/moderation",
    verifyToken,
    verifyAdmin,
    json,
    async (request, response) => {
      const { id } = listingParams.parse(request.params);
      const input = reviewListing.parse(request.body);
      const item = await listings.review(id, currentIdentity(response)!, input);
      response.json({ data: privateListing(item) });
    },
  );

  return router;
}
