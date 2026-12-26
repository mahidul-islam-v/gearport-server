import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";

import express from "express";
import Stripe from "stripe";

import { listen } from "./marketplace-fixture.js";

type Intent = {
  id: string;
  object: "payment_intent";
  livemode: boolean;
  currency: string;
  amount: number;
  amount_received: number;
  status: "processing" | "succeeded" | "requires_payment_method" | "canceled";
  metadata: Record<string, string>;
};
type Session = {
  id: string;
  object: "checkout.session";
  livemode: boolean;
  mode: "payment";
  status: "open" | "complete" | "expired";
  payment_status: "unpaid" | "paid" | "no_payment_required";
  payment_method_types: string[];
  amount_total: number;
  currency: string;
  expires_at: number;
  metadata: Record<string, string>;
  client_reference_id: string;
  payment_intent: Intent | null;
  url: string;
};

export async function stripeFixture(context: TestContext) {
  const key = "sk_test_" + randomBytes(16).toString("hex");
  const webhookSecret = "whsec_" + randomBytes(16).toString("hex");
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use((request, response, next) => {
    assert.equal(request.get("Authorization"), "Bearer " + key);
    next();
  });
  const sessions = new Map<string, Session>();
  const attempts = new Map<string, Session>();
  const controls = {
    loseCreateResponse: false,
    readUnavailable: false,
    discoveryUnavailable: false,
    payOnExpire: false,
    expireCalls: 0,
    createCalls: 0,
  };

  function settle(session: Session, status: Intent["status"] = "succeeded") {
    session.status = "complete";
    session.payment_status = status === "succeeded" ? "paid" : "unpaid";
    session.payment_intent = {
      id: "pi_" + session.id.slice("cs_test_".length),
      object: "payment_intent",
      livemode: false,
      currency: session.currency,
      amount: session.amount_total,
      amount_received: status === "succeeded" ? session.amount_total : 0,
      status,
      metadata: { ...session.metadata },
    };
  }

  app.post("/v1/checkout/sessions", (request, response) => {
    controls.createCalls++;
    const idempotencyKey = request.get("Idempotency-Key");
    assert.ok(idempotencyKey);
    const body = request.body;
    assert.equal(body.mode, "payment");
    assert.deepEqual(body.allowed_payment_method_types, ["card"]);
    assert.equal(body.adaptive_pricing.enabled, "false");
    assert.deepEqual(body.metadata, body.payment_intent_data.metadata);
    assert.equal(body.metadata.gearportHoldId, body.client_reference_id);
    assert.equal(
      new URL(body.success_url).pathname,
      "/checkout/" + body.client_reference_id + "/status",
    );
    assert.equal(
      new URL(body.cancel_url).searchParams.get("return"),
      "cancelled",
    );
    const prior = attempts.get(idempotencyKey);
    if (prior) {
      if (controls.loseCreateResponse) {
        response.socket?.destroy();
        return;
      }
      response.json(prior);
      return;
    }
    const id = "cs_test_" + String(sessions.size + 1);
    const { quantity, price_data: price } = body.line_items[0];
    const session: Session = {
      id,
      object: "checkout.session",
      livemode: false,
      mode: "payment",
      status: "open",
      payment_status: "unpaid",
      payment_method_types: ["card"],
      amount_total: Number(quantity) * Number(price.unit_amount),
      currency: price.currency,
      expires_at: Number(body.expires_at),
      metadata: body.metadata,
      client_reference_id: body.client_reference_id,
      payment_intent: null,
      url: "https://checkout.stripe.com/c/pay/" + id + "#test",
    };
    sessions.set(id, session);
    attempts.set(idempotencyKey, session);
    if (controls.loseCreateResponse) {
      response.socket?.destroy();
      return;
    }
    response.json(session);
  });

  app.get("/v1/checkout/sessions", (_request, response) => {
    if (controls.discoveryUnavailable) {
      response.status(503).json({ error: { message: "Fixture unavailable." } });
      return;
    }
    response.json({
      object: "list",
      data: [...sessions.values()],
      has_more: false,
    });
  });
  app.get("/v1/checkout/sessions/:id", (request, response) => {
    if (controls.readUnavailable) {
      response.status(503).json({ error: { message: "Fixture unavailable." } });
      return;
    }
    const session = sessions.get(request.params.id);
    if (!session) {
      response
        .status(404)
        .json({ error: { message: "Fixture session missing." } });
      return;
    }
    response.json(session);
  });
  app.post("/v1/checkout/sessions/:id/expire", (request, response) => {
    controls.expireCalls++;
    const session = sessions.get(request.params.id);
    assert.ok(session);
    if (controls.payOnExpire) {
      controls.payOnExpire = false;
      settle(session);
    }
    if (session.status !== "open") {
      response.status(400).json({
        error: {
          type: "invalid_request_error",
          message: "Fixture session is no longer open.",
        },
      });
      return;
    }
    session.status = "expired";
    response.json(session);
  });

  const origin = new URL(await listen(context, app));
  const stripe = new Stripe(key, {
    host: origin.hostname,
    port: Number(origin.port),
    protocol: "http",
    maxNetworkRetries: 0,
  });
  let events = 0;
  function event(
    session: Session,
    type = "checkout.session.completed",
    livemode = false,
  ) {
    const payload = JSON.stringify({
      object: "event",
      id: "evt_" + ++events,
      type,
      livemode,
      data: {
        object: {
          ...session,
          payment_intent: session.payment_intent?.id ?? null,
        },
      },
    });
    const signature = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: webhookSecret,
    });
    return {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": signature,
      },
      body: payload,
    };
  }
  return {
    key,
    provider: { stripe, webhookSecret },
    sessions,
    controls,
    settle,
    event,
  };
}
