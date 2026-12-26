import { Router } from "express";

export type CheckDatabase = () => Promise<void>;

export function healthRoutes(checkDatabase?: CheckDatabase) {
  const router = Router();

  router.get("/health", (_request, response) => {
    response.json({ status: "ok" });
  });

  router.get("/ready", async (_request, response) => {
    if (checkDatabase) {
      try {
        await checkDatabase();
        response.json({ status: "ready" });
        return;
      } catch {
        // Readiness exposes a stable public error even when driver errors change.
      }
    }

    response.status(503).json({
      error: {
        code: "DATABASE_UNAVAILABLE",
        message: "Database is unavailable.",
      },
    });
  });

  return router;
}
