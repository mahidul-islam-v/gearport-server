import type { ErrorRequestHandler, Response } from "express";
import { MongoError, MongoParseError } from "mongodb";
import { z } from "zod";

export class MarketplaceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function notFound() {
  return new MarketplaceError(
    404,
    "EQUIPMENT_NOT_FOUND",
    "Equipment was not found.",
  );
}

export function databaseUnavailable(response: Response) {
  response.status(503).json({
    error: {
      code: "DATABASE_UNAVAILABLE",
      message: "Database is unavailable.",
    },
  });
}

export const marketplaceErrors: ErrorRequestHandler = (
  error: unknown,
  _request,
  response,
  next,
) => {
  if (response.headersSent) return next(error);
  if (error instanceof z.ZodError) {
    response.status(400).json({
      error: {
        code: "INVALID_INPUT",
        message: "Check the values and try again.",
        details: error.issues.map(({ path, message }) => ({
          field: path.join("."),
          message,
        })),
      },
    });
    return;
  }
  if (error instanceof MarketplaceError) {
    response
      .status(error.status)
      .json({ error: { code: error.code, message: error.message } });
    return;
  }
  if (error instanceof MongoError && !(error instanceof MongoParseError)) {
    databaseUnavailable(response);
    return;
  }
  console.error("GearPort marketplace request failed.");
  response.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "The request could not be completed.",
    },
  });
};
