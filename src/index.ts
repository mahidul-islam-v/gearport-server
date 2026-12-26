import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { loadIdentityConfig } from "./config/identity.js";
import { createDatabase } from "./config/mongodb.js";
import { loadCompletionSmtp } from "./config/smtp.js";
import { createCompletionDelivery } from "./jobs/completion-delivery.js";
import { startCompletionSchedule } from "./jobs/completion-schedule.js";
import { createRentalCompletion } from "./jobs/rental-completion.js";
import { createCompletionMailer } from "./services/completion-mailer.js";
import { createPayments } from "./transactions/payments.js";
import { createStripeProvider, loadStripe } from "./transactions/stripe.js";

function start() {
  const { host, port, mongoUri, mongoDb } = loadConfig(process.env);
  const identityConfig = loadIdentityConfig(process.env);
  const provider = loadStripe(process.env);
  const database = mongoUri ? createDatabase(mongoUri, mongoDb) : undefined;
  const identity =
    database && identityConfig
      ? { db: database.db, ...identityConfig }
      : undefined;
  const imageKey = process.env.IMGBB_API_KEY?.trim();
  const marketplace = database
    ? {
        db: database.db,
        imageUpload: imageKey ? { key: imageKey } : undefined,
        checkout: { provider },
      }
    : undefined;
  const server = createApp(database?.ping, identity, marketplace).listen(
    port,
    host,
  );
  const reconciliation =
    database && provider
      ? createPayments(database.db, createStripeProvider(provider))
      : undefined;
  const completion = database ? createRentalCompletion(database.db) : undefined;
  const smtp = loadCompletionSmtp(process.env);
  const delivery = database
    ? createCompletionDelivery(
        database.db,
        smtp ? createCompletionMailer(smtp) : undefined,
      )
    : undefined;
  let completionSchedule:
    ReturnType<typeof startCompletionSchedule> | undefined;
  let reconciliationTimer: NodeJS.Timeout | undefined;
  let pendingReconciliation: Promise<void> | undefined;

  function reconcileCheckouts() {
    if (!reconciliation || pendingReconciliation) return;
    pendingReconciliation = reconciliation
      .reconcileDue()
      .catch(() =>
        console.error("GearPort could not reconcile expired checkouts."),
      )
      .finally(() => {
        pendingReconciliation = undefined;
      });
  }

  server.once("listening", () => {
    console.log(`GearPort API listening on port ${port}.`);
    if (reconciliation) {
      reconcileCheckouts();
      reconciliationTimer = setInterval(reconcileCheckouts, 15_000).unref();
    }
    if (completion && delivery) {
      if (!smtp)
        console.warn(
          "GearPort completion email is queued until SMTP is configured.",
        );
      completionSchedule = startCompletionSchedule(async () => {
        try {
          await completion.completeBatch();
        } finally {
          await delivery.dispatchBatch();
        }
      });
    }
  });
  server.once("error", () => {
    console.error(
      "GearPort API could not start. Check the host and port settings.",
    );
    process.exitCode = 1;
    void database?.close();
  });

  function shutdown() {
    clearInterval(reconciliationTimer);
    const stopCompletion = completionSchedule?.stop();
    server.close(() => {
      void (async () => {
        await stopCompletion;
        await pendingReconciliation;
        await database?.close();
      })().catch(() => {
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
