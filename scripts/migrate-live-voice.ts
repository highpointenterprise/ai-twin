import "dotenv/config";
import { MongoClient } from "mongodb";
import { migrateLiveVoice } from "../server/migrations/live-voice";
async function main() {
const [direction, database] = process.argv.slice(2);
if ((direction !== "up" && direction !== "down") || !database || !/^[A-Za-z0-9_-]+$/.test(database))
  throw new Error("Usage: tsx scripts/migrate-live-voice.ts up|down <workspace-database>. Down restores pre-migration mode/config; it does not roll back other assistant settings.");
if (!process.env.MONGODB_URI) throw new Error("Configure MONGODB_URI securely.");
const client = new MongoClient(process.env.MONGODB_URI);
try { await client.connect(); const result = await migrateLiveVoice(client.db(database), direction); console.log({ direction, matched: result.matchedCount, modified: result.modifiedCount }); }
finally { await client.close(); }

}
void main().catch(error => { console.error(error instanceof Error ? error.message : "Migration failed."); process.exitCode = 1; });
