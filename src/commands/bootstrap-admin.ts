import { bootstrapAdmin } from "../auth/bootstrap-admin.js";
import { loadConfig } from "../config/env.js";
import { createDatabase } from "../config/mongodb.js";

async function run() {
  const [userId, extra] = process.argv.slice(2);
  if (!userId || extra || !/^[a-f0-9]{24}$/i.test(userId)) {
    console.error("Usage: npm run bootstrap-admin -- <customer-id>");
    return false;
  }
  const { mongoUri, mongoDb } = loadConfig(process.env);
  if (!mongoUri) {
    console.error("Initial Admin setup requires MONGODB_URI.");
    return false;
  }
  const database = createDatabase(mongoUri, mongoDb);
  try {
    await bootstrapAdmin(database, userId);
    console.log("Initial Admin setup completed.");
    return true;
  } finally {
    await database.close();
  }
}

try {
  if (!(await run())) process.exitCode = 1;
} catch {
  console.error(
    "Initial Admin setup failed. Check the account, database, and whether setup already completed.",
  );
  process.exitCode = 1;
}
