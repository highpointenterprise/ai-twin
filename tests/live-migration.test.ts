import test from "node:test";
import assert from "node:assert/strict";
import { MongoClient } from "mongodb";
import { randomUUID } from "node:crypto";
import { migrateLiveVoice } from "../server/migrations/live-voice";
test("Live migration is idempotent and reversible without losing Classic settings", { skip: !process.env.TEST_MONGODB_URI }, async () => {
 const client = new MongoClient(process.env.TEST_MONGODB_URI!); await client.connect();
 const db = client.db(`live_migration_${randomUUID().replaceAll("-", "")}`);
 try {
  const docs = [{ _id: "legacy", voice: { model: "saved" }, systemPrompt: "Keep me" }, { _id: "configured", voiceMode: "live", liveConfig: { voice: "cedar" } }];
  await db.collection("assistants").insertMany(docs as never[]);
  await migrateLiveVoice(db, "up"); assert.equal((await migrateLiveVoice(db, "up")).modifiedCount, 0);
  assert.equal((await db.collection("assistants").findOne({ _id: "legacy" } as never))?.voiceMode, "classic");
  await migrateLiveVoice(db, "down"); assert.equal((await migrateLiveVoice(db, "down")).modifiedCount, 0);
  assert.deepEqual(await db.collection("assistants").find().sort({ _id: -1 }).toArray(), docs);
 } finally { await db.dropDatabase(); await client.close(); }
});
