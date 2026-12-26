import express from "express";

import { identityCors, type IdentityOptions } from "./auth/middleware.js";
import { healthRoutes, type CheckDatabase } from "./routes/health.js";
import { identityRoutes } from "./routes/identity.js";
import {
  marketplaceRoutes,
  type MarketplaceOptions,
} from "./routes/marketplace.js";

export function createApp(
  checkDatabase?: CheckDatabase,
  identity?: IdentityOptions,
  marketplace?: MarketplaceOptions,
) {
  const app = express();
  app.disable("x-powered-by");

  app.use((_request, response, next) => {
    response.set("Cache-Control", "no-store");
    next();
  });
  app.use(healthRoutes(checkDatabase));
  if (identity) app.use("/api", identityCors(identity.issuer));
  app.use("/api", identityRoutes(identity, marketplace?.checkout?.now));
  app.use("/api", marketplaceRoutes(identity, marketplace));
  app.use((_request, response) => {
    response.status(404).json({
      error: { code: "NOT_FOUND", message: "Route not found." },
    });
  });

  return app;
}
