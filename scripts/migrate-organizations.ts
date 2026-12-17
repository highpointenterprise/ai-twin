import "dotenv/config";
import { MongoClient } from "mongodb";
import { AuthStore } from "../server/auth/store";
async function main() {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required.");
  const client = await new MongoClient(process.env.MONGODB_URI).connect();
  try {
    const store = new AuthStore(client.db(process.env.AUTH_DATABASE || process.env.MONGODB_DATABASE || "ai_twin"));
    await store.initialize();
    console.log(await store.migrateOrganizations());
  } finally { await client.close(); }
}
void main().catch(() => { console.error("Organization migration failed. Check database access and retry; the migration is idempotent."); process.exitCode = 1; });
