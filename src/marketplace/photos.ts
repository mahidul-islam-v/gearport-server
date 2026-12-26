import { Buffer } from "node:buffer";

import { type ClientSession, type Db, ObjectId } from "mongodb";
import { z } from "zod";

import { MarketplaceError } from "../routes/marketplace-errors.js";

const formats = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
} as const;
type ImageMime = keyof typeof formats;
type Upload = { ownerId: ObjectId; src: string; expiresAt: Date };
export type ImageUploadOptions = { key: string; fetcher?: typeof fetch };

export const maxPhotoBytes = 5 * 1024 * 1024;
const uploadLifetime = 60 * 60_000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function isImageMime(value: string): value is ImageMime {
  return Object.hasOwn(formats, value);
}

function matchesImageType(file: Buffer, mime: ImageMime) {
  switch (mime) {
    case "image/jpeg":
      return (
        file.length > 16 &&
        file.subarray(0, 3).equals(Buffer.from([255, 216, 255])) &&
        file.readUInt16BE(file.length - 2) === 0xffd9
      );
    case "image/png":
      return (
        file.length > 45 &&
        file.subarray(0, 8).equals(pngSignature) &&
        file.toString("ascii", 12, 16) === "IHDR" &&
        file.readUInt32BE(16) > 0 &&
        file.readUInt32BE(20) > 0 &&
        file.toString("ascii", file.length - 8, file.length - 4) === "IEND"
      );
    case "image/webp":
      return (
        file.length > 20 &&
        file.toString("ascii", 0, 4) === "RIFF" &&
        file.readUInt32LE(4) === file.length - 8 &&
        file.toString("ascii", 8, 12) === "WEBP" &&
        ["VP8 ", "VP8L", "VP8X"].includes(file.toString("ascii", 12, 16))
      );
  }
}

const uploadResponse = z.object({
  success: z.literal(true),
  data: z.object({
    image: z.object({
      url: z
        .string()
        .max(2048)
        .regex(
          /^https:\/\/i\.ibb\.co\/[a-z0-9_-]+\/[a-z0-9._%-]+\.(?:jpe?g|png|webp)$/i,
        ),
    }),
  }),
});

function providerError() {
  return new MarketplaceError(
    502,
    "PHOTO_UPLOAD_FAILED",
    "The photo provider could not save the image. Try again.",
  );
}

export function createPhotos(db: Db, options?: ImageUploadOptions) {
  const photos = db.collection<Upload>("equipmentPhotos");
  let indexes: Promise<string> | undefined;

  return {
    async upload(ownerId: ObjectId, mime: string, input: unknown) {
      if (!isImageMime(mime)) {
        throw new MarketplaceError(
          415,
          "UNSUPPORTED_PHOTO",
          "Choose one JPEG, PNG or WebP image.",
        );
      }
      if (!Buffer.isBuffer(input) || !matchesImageType(input, mime)) {
        throw new MarketplaceError(
          400,
          "INVALID_PHOTO",
          "The image does not match the selected file type.",
        );
      }
      if (!options?.key) {
        throw new MarketplaceError(
          503,
          "PHOTO_UPLOAD_UNAVAILABLE",
          "Photo uploads are temporarily unavailable.",
        );
      }
      indexes ??= photos
        .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
        .catch((error: unknown) => {
          indexes = undefined;
          throw error;
        });
      await indexes;

      const fetchPhoto = options.fetcher ?? fetch;
      const form = new FormData();
      form.set(
        "image",
        new Blob([new Uint8Array(input)], { type: mime }),
        "equipment." + formats[mime],
      );
      const endpoint = new URL("https://api.imgbb.com/1/upload");
      endpoint.searchParams.set("key", options.key);
      let src: string;
      try {
        const response = await fetchPhoto(endpoint, {
          method: "POST",
          body: form,
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw providerError();
        const result = uploadResponse.parse(await response.json());
        src = result.data.image.url;
      } catch {
        throw providerError();
      }

      const expiresAt = new Date(Date.now() + uploadLifetime);
      const { insertedId } = await photos.insertOne({
        ownerId,
        src,
        expiresAt,
      });
      return { photoId: insertedId.toHexString(), src, expiresAt };
    },
    async claim(photoId: string, ownerId: ObjectId, session: ClientSession) {
      const photo = await photos.findOneAndDelete(
        { _id: new ObjectId(photoId), ownerId, expiresAt: { $gt: new Date() } },
        { session },
      );
      if (!photo) {
        throw new MarketplaceError(
          409,
          "PHOTO_UNAVAILABLE",
          "Upload a new photo for this listing.",
        );
      }
      return photo.src;
    },
  };
}

export type Photos = ReturnType<typeof createPhotos>;
