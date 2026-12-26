import type { Db, ObjectId, UpdateFilter } from "mongodb";

import { smtpAddress } from "../config/smtp.js";
import type { CompletionMailer } from "../services/completion-mailer.js";
import {
  completionOutboxCollection,
  type CompletionNotice,
} from "./rental-completion.js";

const maximumAttempts = 5;
const deliveryBatchSize = 20;
const minute = 60_000;
const claimDuration = 5 * minute;
const nextFirst = { nextActionAt: 1, _id: 1 } as const;
const majority = { writeConcern: { w: "majority" } } as const;

export function createCompletionDelivery(
  db: Db,
  send: CompletionMailer | undefined,
  now = () => new Date(),
) {
  const outbox = db.collection<CompletionNotice>(completionOutboxCollection);
  const users = db.collection<{ _id: ObjectId; email?: string }>("users");

  async function markStaleClaims(batchTime: Date) {
    const stale = {
      status: "sending",
      nextActionAt: { $lte: batchTime },
    } as const;
    const claims = await outbox
      .find<Pick<CompletionNotice, "_id">>(stale, { projection: { _id: 1 } })
      .sort(nextFirst)
      .limit(deliveryBatchSize)
      .toArray();
    if (claims.length) {
      // A vanished worker could have handed over the message before writing its receipt.
      await outbox.updateMany(
        { ...stale, _id: { $in: claims.map(({ _id }) => _id) } },
        {
          $set: { status: "uncertain", failure: "lease-expired" },
          $unset: { nextActionAt: "" },
        },
        majority,
      );
    }
  }

  return {
    async dispatchBatch() {
      await db.client.connect();
      const batchTime = now();
      await markStaleClaims(batchTime);
      if (!send) return;

      const due = {
        status: "pending",
        nextActionAt: { $lte: batchTime },
      } as const;
      const notices = await outbox
        .find(due)
        .sort(nextFirst)
        .limit(deliveryBatchSize)
        .toArray();
      for (const notice of notices) {
        const pending = { ...due, _id: notice._id, attempts: notice.attempts };
        const user = await users.findOne(
          { _id: notice.recipientId },
          { projection: { _id: 0, email: 1 } },
        );
        const recipient = smtpAddress.safeParse(user?.email);
        if (!recipient.success) {
          await outbox.updateOne(
            pending,
            {
              $set: { status: "failed", failure: "recipient-unavailable" },
              $unset: { nextActionAt: "" },
            },
            majority,
          );
          continue;
        }

        const nextActionAt = new Date(now().getTime() + claimDuration);
        const claim = await outbox.updateOne(
          pending,
          { $set: { status: "sending", nextActionAt }, $inc: { attempts: 1 } },
          majority,
        );
        if (!claim.modifiedCount) continue;

        const attempts = notice.attempts + 1;
        const outcome = await send(notice, recipient.data);
        let update: UpdateFilter<CompletionNotice>;
        if (outcome === "accepted") {
          update = {
            $set: { status: "accepted", acceptedAt: now() },
            $unset: { failure: "", nextActionAt: "" },
          };
        } else if (outcome === "retry" && attempts < maximumAttempts) {
          const retryAt = new Date(
            now().getTime() + minute * 2 ** (attempts - 1),
          );
          update = {
            $set: {
              status: "pending",
              failure: "smtp-transient",
              nextActionAt: retryAt,
            },
          };
        } else {
          const failure =
            outcome === "retry"
              ? "attempts-exhausted"
              : outcome === "rejected"
                ? "smtp-rejected"
                : "smtp-uncertain";
          update = {
            $set: {
              status: outcome === "uncertain" ? "uncertain" : "failed",
              failure,
            },
            $unset: { nextActionAt: "" },
          };
        }
        await outbox.updateOne(
          { _id: notice._id, status: "sending", attempts },
          update,
          majority,
        );
      }
    },
  };
}
