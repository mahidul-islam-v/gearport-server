import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "../src/config/env.js";
import { loadIdentityConfig } from "../src/config/identity.js";

test("a missing MongoDB URI allows the local service to start unconfigured", () => {
  assert.deepEqual(loadConfig({ MONGODB_URI: "" }), {
    host: "127.0.0.1",
    port: 4000,
    mongoUri: undefined,
    mongoDb: "gearport",
  });
});

test("configuration accepts explicit network and database settings", () => {
  assert.deepEqual(
    loadConfig({
      HOST: "0.0.0.0",
      PORT: "4500",
      MONGODB_URI: "mongodb://127.0.0.1:27017",
      MONGODB_DB: "gearport_test",
    }),
    {
      host: "0.0.0.0",
      port: 4500,
      mongoUri: "mongodb://127.0.0.1:27017",
      mongoDb: "gearport_test",
    },
  );
});

test("invalid ports are rejected with the configuration key", () => {
  for (const PORT of ["65536", "0", "invalid", "4e3"]) {
    assert.throws(() => loadConfig({ PORT }), /PORT/);
  }
});

test("invalid database names are rejected with the configuration key", () => {
  assert.throws(() => loadConfig({ MONGODB_DB: "invalid/name" }), /MONGODB_DB/);
});

test("invalid connection strings are rejected without echoing their contents", () => {
  assert.throws(
    () => loadConfig({ MONGODB_URI: "https://invalid.example/path" }),
    { message: "Invalid environment configuration (MONGODB_URI)." },
  );
});

test("authentication allows an exact HTTPS frontend origin or loopback HTTP", () => {
  assert.equal(loadIdentityConfig({}), undefined);
  assert.deepEqual(
    loadIdentityConfig({ AUTH_ORIGIN: "https://gearport.example.test/" }),
    {
      issuer: "https://gearport.example.test",
      audience: "gearport-api",
    },
  );
  assert.equal(
    loadIdentityConfig({ AUTH_ORIGIN: "http://127.0.0.1:3000" })?.issuer,
    "http://127.0.0.1:3000",
  );
  for (const AUTH_ORIGIN of [
    "https://gearport.example.test/path",
    "http://gearport.example.test",
    "https://username@gearport.example.test",
  ]) {
    assert.throws(() => loadIdentityConfig({ AUTH_ORIGIN }), {
      message: "Invalid environment configuration (AUTH_ORIGIN).",
    });
  }
});
