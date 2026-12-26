import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";

import express from "express";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";

import { createApp } from "../src/app.js";
import { bootstrapAdmin } from "../src/auth/bootstrap-admin.js";
import { createDatabase } from "../src/config/mongodb.js";

async function listen(context: TestContext, app: ReturnType<typeof express>) {
  const server = app.listen(0, "127.0.0.1");
  context.after(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

test("identity requires a valid JWT and active session and enforces current roles, ownership and CORS", async (context) => {
  const replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, ip: "127.0.0.1" },
  });
  context.after(() => replica.stop());
  const database = createDatabase(replica.getUri(), "gearport_identity");
  context.after(database.close);
  const userId = new ObjectId();
  const sessionId = new ObjectId();
  await database.db.collection("users").insertOne({
    _id: userId,
    role: "customer",
    name: "Local Customer",
    email: "customer@example.test",
  });
  await database.db.collection("sessions").insertOne({
    _id: sessionId,
    userId,
    expiresAt: new Date(Date.now() + 60_000),
  });

  const keys = await generateKeyPair("EdDSA");
  const jwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "local-test",
    alg: "EdDSA",
  };
  const issuerApp = express();
  issuerApp.get("/api/auth/jwks", (_request, response) =>
    response.json({ keys: [jwk] }),
  );
  const issuer = await listen(context, issuerApp);
  const audience = "gearport-api";
  const origin = await listen(
    context,
    createApp(database.ping, { db: database.db, issuer, audience }),
  );
  const authorization = async ({
    expires = "5m",
    aud = audience,
    iss = issuer,
    sid = sessionId.toHexString(),
    key = keys.privateKey,
  } = {}) => {
    const token = await new SignJWT({ sid, role: "admin" })
      .setProtectedHeader({ alg: "EdDSA", kid: jwk.kid })
      .setSubject(userId.toHexString())
      .setIssuer(iss)
      .setAudience(aud)
      .setIssuedAt()
      .setExpirationTime(expires)
      .sign(key);
    return `Bearer ${token}`;
  };
  const get = (path: string, token?: string) =>
    fetch(`${origin}${path}`, {
      headers: { Origin: issuer, ...(token ? { Authorization: token } : {}) },
    });
  const current = await authorization();

  assert.equal((await get("/api/me")).status, 401);
  assert.equal((await get("/api/me", "Bearer invalid")).status, 401);
  const wrongKey = (await generateKeyPair("EdDSA")).privateKey;
  for (const invalid of [
    { expires: "-1s" },
    { aud: "other-api" },
    { iss: "https://other.example.test" },
    { sid: new ObjectId().toHexString() },
    { key: wrongKey },
  ]) {
    assert.equal(
      (await get("/api/me", await authorization(invalid))).status,
      401,
    );
  }

  const self = await get("/api/me", current);
  assert.equal(self.headers.get("access-control-allow-origin"), issuer);
  assert.deepEqual(await self.json(), {
    data: {
      id: userId.toHexString(),
      name: "Local Customer",
      email: "customer@example.test",
      image: null,
      role: "customer",
    },
  });
  assert.equal(
    (await get(`/api/users/${userId.toHexString()}`, current)).status,
    200,
  );
  assert.equal(
    (await get(`/api/users/${new ObjectId().toHexString()}`, current)).status,
    403,
  );
  for (const role of ["customer", "owner", "admin"]) {
    await database.db
      .collection("users")
      .updateOne({ _id: userId }, { $set: { role } });
    for (const workspace of ["customer", "owner", "admin"]) {
      assert.equal(
        (await get(`/api/dashboard/${workspace}`, current)).status,
        role === workspace ? 200 : 403,
      );
    }
  }

  await database.db
    .collection("sessions")
    .updateOne({ _id: sessionId }, { $set: { expiresAt: new Date(0) } });
  assert.equal((await get("/api/me", current)).status, 401);
  const preflight = await fetch(`${origin}/api/me`, {
    method: "OPTIONS",
    headers: {
      Origin: issuer,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "authorization",
    },
  });
  assert.equal(preflight.status, 204);
  assert.match(
    preflight.headers.get("access-control-allow-headers") ?? "",
    /authorization/i,
  );
  assert.match(preflight.headers.get("vary") ?? "", /origin/i);
  const hostile = await fetch(`${origin}/api/me`, {
    headers: { Origin: "https://other.example.test", Authorization: current },
  });
  assert.equal(hostile.status, 403);
  assert.equal(hostile.headers.get("access-control-allow-origin"), null);
});

test("initial admin setup is one-time under concurrent attempts and rolls back if the user is missing", async (context) => {
  const replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, ip: "127.0.0.1" },
  });
  context.after(() => replica.stop());
  const database = createDatabase(replica.getUri(), "gearport_bootstrap");
  context.after(database.close);
  const users = database.db.collection("users");
  const noAccount = new ObjectId();
  await assert.rejects(bootstrapAdmin(database, noAccount.toHexString()));
  const first = new ObjectId();
  const second = new ObjectId();
  await users.insertMany([
    { _id: first, role: "customer" },
    { _id: second, role: "customer" },
  ]);
  const results = await Promise.allSettled(
    [first, second].map((id) => bootstrapAdmin(database, id.toHexString())),
  );
  assert.equal(
    results.filter(({ status }) => status === "fulfilled").length,
    1,
  );
  assert.equal(await users.countDocuments({ role: "admin" }), 1);
  const unpromoted = await users.findOne({ role: "customer" });
  assert.ok(unpromoted);
  await users.updateMany({}, { $set: { role: "customer" } });
  await assert.rejects(bootstrapAdmin(database, unpromoted._id.toHexString()));
  assert.equal(await users.countDocuments({ role: "admin" }), 0);
});
