import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { loadIdentityConfig } from "./config/identity.js";
import { createDatabase } from "./config/mongodb.js";

function start() {
  const { host, port, mongoUri, mongoDb } = loadConfig(process.env);
  const identityConfig = loadIdentityConfig(process.env);
  const database = mongoUri ? createDatabase(mongoUri, mongoDb) : undefined;
  const identity =
    database && identityConfig
      ? { db: database.db, ...identityConfig }
      : undefined;
  const imageKey = process.env.IMGBB_API_KEY?.trim();
  const marketplace = database
    ? { db: database.db, imageUpload: imageKey ? { key: imageKey } : undefined }
    : undefined;
  const server = createApp(database?.ping, identity, marketplace).listen(
    port,
    host,
  );

  server.once("listening", () => {
    console.log(`GearPort API listening on port ${port}.`);
  });
  server.once("error", () => {
    console.error(
      "GearPort API could not start. Check the host and port settings.",
    );
    process.exitCode = 1;
    void database?.close();
  });

  function shutdown() {
    server.close(() => {
      void database?.close().catch(() => {
        console.error("GearPort API could not close the database connection.");
        process.exitCode = 1;
      });
    });
  }

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

try {
  start();
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "GearPort API could not start.",
  );
  process.exitCode = 1;
}
