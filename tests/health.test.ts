import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";

import { MongoMemoryReplSet } from "mongodb-memory-server";

import { createApp } from "../src/app.js";
import { createDatabase } from "../src/config/mongodb.js";

async function listen(context: TestContext, app: ReturnType<typeof createApp>) {
  const server = app.listen(0, "127.0.0.1");
  context.after(() => closeServer(server));
  await once(server, "listening");

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function closeServer(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

const unavailable = {
  error: {
    code: "DATABASE_UNAVAILABLE",
    message: "Database is unavailable.",
  },
};

test("GET /health reports liveness without database configuration", async (context) => {
  const origin = await listen(context, createApp());
  const response = await fetch(`${origin}/health`);

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("GET /ready returns a retryable 503 when MongoDB is unconfigured", async (context) => {
  const origin = await listen(context, createApp());
  const response = await fetch(`${origin}/ready`);

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), unavailable);
});

test("GET /ready returns a safe response when the check fails", async (context) => {
  const origin = await listen(
    context,
    createApp(async () => {
      throw new Error("Internal driver diagnostic");
    }),
  );
  const response = await fetch(`${origin}/ready`);

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), unavailable);
});

test("unmatched API paths produce a structured 404", async (context) => {
  const origin = await listen(context, createApp());
  const response = await fetch(`${origin}/missing`);

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    error: { code: "NOT_FOUND", message: "Route not found." },
  });
});

test("readiness follows a live MongoDB replica through outage and recovery", async (context) => {
  const replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, ip: "127.0.0.1", storageEngine: "wiredTiger" },
  });
  context.after(async () => {
    await replica.stop();
  });
  const [member] = replica.servers;
  assert.ok(member);

  const database = createDatabase(replica.getUri(), "gearport_test");
  context.after(database.close);
  const origin = await listen(context, createApp(database.ping));

  const ready = await fetch(`${origin}/ready`);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { status: "ready" });

  await member.stop({ doCleanup: false, force: false });
  const offline = await fetch(`${origin}/ready`);
  assert.equal(offline.status, 503);
  assert.deepEqual(await offline.json(), unavailable);

  const live = await fetch(`${origin}/health`);
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { status: "ok" });

  await member.start(true);
  const recoveryDeadline = Date.now() + 12_000;
  do {
    const response = await fetch(`${origin}/ready`);
    const body = await response.json();
    if (response.status === 200) {
      assert.deepEqual(body, { status: "ready" });
      return;
    }
    assert.equal(response.status, 503);
    await setTimeout(100);
  } while (Date.now() < recoveryDeadline);

  assert.fail("Readiness did not recover after the replica member restarted.");
});
