import express from "express";

import { healthRoutes, type CheckDatabase } from "./routes/health.js";

export function createApp(checkDatabase?: CheckDatabase) {
  const app = express();
  app.disable("x-powered-by");

  app.use((_request, response, next) => {
    response.set("Cache-Control", "no-store");
    next();
  });
  app.use(healthRoutes(checkDatabase));
  app.use((_request, response) => {
    response.status(404).json({
      error: { code: "NOT_FOUND", message: "Route not found." },
    });
  });

  return app;
}
