import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { TestContext } from "node:test";

import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { betterAuth } from "better-auth";
import { toNodeHandler } from "better-auth/node";
import { jwt } from "better-auth/plugins/jwt";
import express from "express";
import { ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";

import { createApp } from "../src/app.js";
import { createDatabase } from "../src/config/mongodb.js";

async function startListener(
  context: TestContext,
  app: ReturnType<typeof express>,
) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = () =>
    new Promise<void>((resolve) => server.close(() => resolve()));
  context.after(close);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { origin: "http://127.0.0.1:" + address.port, close };
}

export async function listen(
  context: TestContext,
  app: ReturnType<typeof express>,
) {
  return (await startListener(context, app)).origin;
}

export async function marketplaceFixture(
  context: TestContext,
  name: string,
  options?: Omit<NonNullable<Parameters<typeof createApp>[2]>, "db"> & {
    mongoTestCommands?: boolean;
  },
) {
  const { mongoTestCommands, ...appOptions } = options ?? {};
  const replica = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      ip: "127.0.0.1",
      args: mongoTestCommands ? ["--setParameter", "enableTestCommands=1"] : [],
    },
  });
  context.after(() => replica.stop());
  const database = createDatabase(replica.getUri(), name);
  const db = database.db;
  context.after(database.close);

  const authApp = express();
  const issuer = await listen(context, authApp);
  const audience = "gearport-api";
  const auth = betterAuth({
    baseURL: issuer,
    secret: randomBytes(32).toString("hex"),
    database: mongodbAdapter(db, { client: database.client }),
    logger: { disabled: true },
    rateLimit: { enabled: false },
    user: {
      modelName: "users",
      additionalFields: {
        role: {
          type: ["customer", "owner", "admin"],
          defaultValue: "customer",
          input: false,
        },
      },
    },
    account: { modelName: "accounts" },
    session: { modelName: "sessions" },
    verification: { modelName: "verifications" },
    emailAndPassword: { enabled: true },
    plugins: [
      jwt({
        jwks: { keyPairConfig: { alg: "EdDSA", crv: "Ed25519" } },
        jwt: {
          issuer,
          audience,
          expirationTime: "5m",
          definePayload: ({ session }) => ({ sid: session.id }),
        },
        disableSettingJwtHeader: true,
      }),
    ],
  });
  authApp.all("/api/auth/{*path}", toNodeHandler(auth));
  const identity = { db, issuer, audience };
  const openApi = () =>
    startListener(
      context,
      createApp(database.ping, identity, { db, ...appOptions }),
    );
  let api = await openApi();

  async function restartApi() {
    await api.close();
    api = await openApi();
  }

  async function account(name: string, role = "customer") {
    const signup = await fetch(issuer + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: issuer },
      body: JSON.stringify({
        name,
        email: name.toLowerCase().replaceAll(" ", ".") + "@example.test",
        password: "A" + randomBytes(18).toString("hex"),
      }),
    });
    assert.equal(signup.status, 200);
    const { user } = await signup.json();
    const id = new ObjectId(user.id);
    if (role !== "customer") {
      await db.collection("users").updateOne({ _id: id }, { $set: { role } });
    }
    const cookies = signup.headers.getSetCookie().at(-1)?.split(";")[0] ?? "";
    const token = await fetch(issuer + "/api/auth/token", {
      headers: { Cookie: cookies, Origin: issuer },
    });
    assert.equal(token.status, 200);
    return { id, name, token: (await token.json()).token as string };
  }

  function request(path: string, token?: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    headers.set("Origin", issuer);
    if (token) headers.set("Authorization", "Bearer " + token);
    return fetch(api.origin + "/api" + path, { ...init, headers });
  }

  return { account, db, request, restartApi };
}

export const date = (key: string) => new Date(key + "T00:00:00Z");

export const sample = {
  name: "Sony A7 III + 28–70mm lens",
  category: "photography",
  area: "Dhanmondi",
  city: "Dhaka",
  description:
    "Mirrorless camera with a 28–70mm lens, spare battery and carry case.",
  terms: "Return the kit in its padded case.",
  condition: "Excellent",
  brand: "Sony",
  model: "A7 III",
  units: 3,
  rentalType: "daily",
  priceMinor: 200_000,
  dailyRateMinor: 200_000,
  image: { src: "/images/equipment/catalog-0.jpg", alt: "Sony camera" },
};
