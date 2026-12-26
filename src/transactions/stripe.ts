import Stripe from "stripe";
import { z } from "zod";

import { MarketplaceError } from "../routes/marketplace-errors.js";
import type { Hold } from "./holds.js";

export type StripeOptions = {
  stripe: Stripe;
  webhookSecret: string;
};

export function loadStripe(env: NodeJS.ProcessEnv): StripeOptions | undefined {
  const key = env.STRIPE_SECRET_KEY?.trim();
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!key && !webhookSecret) return undefined;
  if (!key || !/^(?:sk|rk)_test_[a-zA-Z0-9]+$/.test(key)) {
    throw new Error("STRIPE_SECRET_KEY must be a Stripe test-mode server key.");
  }
  if (!webhookSecret || !/^whsec_[a-zA-Z0-9]+$/.test(webhookSecret)) {
    throw new Error(
      "STRIPE_WEBHOOK_SECRET must be the Stripe webhook signing secret.",
    );
  }
  return {
    stripe: new Stripe(key, {
      maxNetworkRetries: 1,
      timeout: 5000,
      telemetry: false,
    }),
    webhookSecret,
  };
}

export function providerUnavailable() {
  return new MarketplaceError(
    503,
    "PAYMENT_VERIFICATION_UNAVAILABLE",
    "Stripe could not verify checkout. Try checking the same checkout again.",
  );
}

const testSessionId = z.string().regex(/^cs_test_[a-zA-Z0-9]+$/);
const intentId = z.string().regex(/^pi_[a-zA-Z0-9]+$/);
const metadata = z.record(z.string(), z.string());
const paymentIntent = z.object({
  id: intentId,
  object: z.literal("payment_intent"),
  livemode: z.literal(false),
  status: z.enum([
    "requires_payment_method",
    "requires_confirmation",
    "requires_action",
    "processing",
    "requires_capture",
    "canceled",
    "succeeded",
  ]),
  currency: z.literal("bdt"),
  amount: z.number().int().positive(),
  amount_received: z.number().int().nonnegative(),
  metadata,
});
const sessionObject = z.object({
  id: testSessionId,
  object: z.literal("checkout.session"),
  livemode: z.literal(false),
  mode: z.literal("payment"),
  status: z.enum(["open", "complete", "expired"]),
  payment_status: z.enum(["unpaid", "paid"]),
  payment_method_types: z.tuple([z.literal("card")]),
  currency: z.literal("bdt"),
  amount_total: z.number().int().positive(),
  client_reference_id: z.string(),
  expires_at: z.number().int().positive(),
  metadata,
  payment_intent: z.union([paymentIntent, intentId]).nullable(),
  url: z.string().nullable().optional(),
});
const verifiedSession = sessionObject.extend({
  payment_intent: paymentIntent.nullable(),
});
export type StripeSession = z.infer<typeof verifiedSession>;

const handledEvents = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
]);

function references(hold: Hold) {
  return {
    gearport: "rental-v1",
    gearportHoldId: hold._id.toHexString(),
    equipmentId: hold.equipmentId,
  };
}

export function matchesHold(
  hold: Hold,
  session: z.infer<typeof sessionObject>,
) {
  const expected = references(hold);
  const intent =
    typeof session.payment_intent === "object" ? session.payment_intent : null;
  const matchesMetadata = (value: z.infer<typeof metadata>) =>
    value.gearport === expected.gearport &&
    value.gearportHoldId === expected.gearportHoldId &&
    value.equipmentId === expected.equipmentId;

  return (
    hold.launch?.providerContacted !== false &&
    (!hold.stripeSessionId || session.id === hold.stripeSessionId) &&
    session.client_reference_id === expected.gearportHoldId &&
    session.expires_at === hold.launch?.expiresAt &&
    session.amount_total === hold.price.totalMinor &&
    matchesMetadata(session.metadata) &&
    (!intent ||
      (intent.amount === hold.price.totalMinor &&
        matchesMetadata(intent.metadata)))
  );
}

export function stripeUrl(session: StripeSession) {
  let url: URL;
  try {
    url = new URL(session.url ?? "");
  } catch {
    throw providerUnavailable();
  }
  if (
    url.origin !== "https://checkout.stripe.com" ||
    url.username ||
    url.password ||
    url.pathname !== "/c/pay/" + session.id
  )
    throw providerUnavailable();
  return url.href;
}

function invalidWebhook() {
  return new MarketplaceError(
    400,
    "INVALID_STRIPE_EVENT",
    "Stripe event could not be accepted.",
  );
}

export function createStripeProvider({ stripe, webhookSecret }: StripeOptions) {
  const sessions = stripe.checkout.sessions;
  const expand = { expand: ["payment_intent"] };
  return {
    event(body: unknown, signature: string | undefined) {
      if (!Buffer.isBuffer(body) || !signature) throw invalidWebhook();
      let event: Stripe.Event;
      try {
        event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
      } catch {
        throw invalidWebhook();
      }
      if (event.livemode !== false || event.object !== "event")
        throw invalidWebhook();
      if (!handledEvents.has(event.type)) return null;
      const data = event.data?.object;
      const marker = z
        .object({ metadata: metadata.nullable() })
        .safeParse(data);
      if (!marker.success || marker.data.metadata?.gearport !== "rental-v1")
        return null;
      const parsed = sessionObject.safeParse(data);
      if (!parsed.success || !/^evt_[a-zA-Z0-9]+$/.test(event.id))
        throw invalidWebhook();
      return { id: event.id, session: parsed.data };
    },
    async create(hold: Hold) {
      const details = references(hold);
      const launch = hold.launch!;
      const statusPath = "/checkout/" + details.gearportHoldId + "/status";
      const created = await sessions.create(
        {
          mode: "payment",
          allowed_payment_method_types: ["card"],
          adaptive_pricing: { enabled: false },
          submit_type: "book",
          client_reference_id: details.gearportHoldId,
          metadata: details,
          expires_at: launch.expiresAt,
          payment_intent_data: { metadata: details },
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: "bdt",
                unit_amount: hold.price.totalMinor,
                product_data: { name: hold.equipment.name },
              },
            },
          ],
          success_url: new URL(statusPath + "?return=success", launch.origin)
            .href,
          cancel_url: new URL(statusPath + "?return=cancelled", launch.origin)
            .href,
        },
        { idempotencyKey: "gearport-rental-v1:" + details.gearportHoldId },
      );

      const parsed = sessionObject.safeParse(created);
      if (!parsed.success || !matchesHold(hold, parsed.data))
        throw providerUnavailable();
      return parsed.data.id;
    },
    async discover(hold: Hold) {
      // Idempotent create can replay a cached provider failure. Look for a session
      // by its immutable reference, and treat a missing result as inconclusive.
      const created = {
        gte: Math.floor(hold.launch!.committedAt.getTime() / 1000) - 300,
        lte: hold.launch!.expiresAt,
      };
      let cursor: string | undefined;
      let found: string | undefined;
      for (let page = 0; page < 3; page++) {
        const response = await sessions.list({
          created,
          limit: 100,
          starting_after: cursor,
        });
        for (const candidate of response.data) {
          if (candidate.client_reference_id !== hold._id.toHexString())
            continue;
          const session = sessionObject.safeParse(candidate);
          if (
            !session.success ||
            !matchesHold(hold, session.data) ||
            (found && found !== session.data.id)
          ) {
            throw providerUnavailable();
          }
          found = session.data.id;
        }
        if (!response.has_more) return found;
        cursor = response.data.at(-1)?.id;
        if (!cursor) break;
      }
      throw providerUnavailable();
    },
    async retrieve(id: string) {
      const result = verifiedSession.safeParse(
        await sessions.retrieve(id, expand),
      );
      if (!result.success || result.data.id !== id) throw providerUnavailable();
      return result.data;
    },
    async expire(id: string) {
      await sessions.expire(
        id,
        {},
        { idempotencyKey: "gearport-expire-v1:" + id },
      );
    },
  };
}

export type StripeProvider = ReturnType<typeof createStripeProvider>;
