import { DatabaseSync } from "node:sqlite";
import { ExportError, pageSchema, type RequestApi, type Kind } from "./api";

export class Checkpoint {
  readonly db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    // Keep the exclusive SQLite lock through network waits. Process exit releases it.
    this.db.exec(`PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS identity (scope TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS rows (sid TEXT, kind TEXT, id TEXT, at INTEGER, producer TEXT, seq INTEGER,
        body TEXT NOT NULL, PRIMARY KEY(sid,kind,id));
      CREATE INDEX IF NOT EXISTS row_order ON rows(sid,kind,at,id);
      CREATE TABLE IF NOT EXISTS pages (sid TEXT, kind TEXT, expected INTEGER, cursor TEXT, n INTEGER,
        lastAt INTEGER, lastId TEXT, PRIMARY KEY(sid,kind));
      CREATE TABLE IF NOT EXISTS members (ordinal INTEGER PRIMARY KEY, body TEXT);
      CREATE TABLE IF NOT EXISTS latency (ordinal INTEGER, metric TEXT, ms INTEGER);
      CREATE INDEX IF NOT EXISTS latency_metric ON latency(metric,ms);
      CREATE INDEX IF NOT EXISTS latency_ordinal ON latency(ordinal);
      COMMIT;`);
  }
  bind(scope: string) {
    const previous = this.db.prepare("SELECT scope FROM identity").get();
    if (previous && previous.scope !== scope) throw new ExportError("Output directory belongs to another export");
    this.db.prepare("INSERT OR IGNORE INTO identity VALUES (?)").run(scope);
  }
  async sync(request: RequestApi, prefix: string, sid: string, kind: Kind, expected: number) {
    const db = this.db;
    let page = db.prepare("SELECT * FROM pages WHERE sid=? AND kind=?").get(sid, kind);
    if (page?.expected !== expected) {
      db.exec("BEGIN");
      db.prepare("DELETE FROM rows WHERE sid=? AND kind=?").run(sid, kind);
      db.prepare("REPLACE INTO pages VALUES(?,?,?,NULL,0,NULL,NULL)").run(sid, kind, expected);
      db.exec("COMMIT");
      page = undefined;
    } else if (page.cursor === null && page.n === expected) return;
    let cursor = page?.cursor ? String(page.cursor) : "";
    let previous = page?.lastId ? { id: String(page.lastId), at: Number(page.lastAt) } : undefined;
    let n = Number(page?.n ?? 0);
    for (;;) {
      const path = prefix + "/" + kind + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "");
      const result = pageSchema(kind).safeParse(await request(path, res => res.json()));
      if (!result.success) throw new ExportError("Invalid evidence page");
      const { rows, nextCursor } = result.data;
      db.exec("BEGIN");
      try {
        const insert = db.prepare("INSERT INTO rows VALUES (?,?,?,?,?,?,?)");
        for (const row of rows) {
          if (!row.id.startsWith(sid + ":") || previous && (row.at > previous.at || row.at === previous.at && row.id >= previous.id))
            throw new ExportError("Duplicate or out-of-order evidence ID");
          insert.run(sid, kind, row.id, row.at, row.producerId ?? null, row.sequence ?? null, JSON.stringify(row));
          previous = row;
          n++;
        }
        if (n > expected || (nextCursor === null && n !== expected) || nextCursor && (!rows.length || nextCursor === cursor))
          throw new ExportError("Count or pagination mismatch");
        db.prepare("UPDATE pages SET cursor=?,n=?,lastAt=?,lastId=? WHERE sid=? AND kind=?")
          .run(nextCursor, n, previous?.at ?? null, previous?.id ?? null, sid, kind);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        // A future pass must re-scan after a moving snapshot or broken cursor.
        db.prepare("DELETE FROM pages WHERE sid=? AND kind=?").run(sid, kind);
        throw error instanceof ExportError ? error : new ExportError("Duplicate ID or checkpoint write failed");
      }
      if (!nextCursor) return;
      cursor = nextCursor;
    }
  }
  *rows(sid: string, kind: Kind) {
    for (const row of this.db.prepare("SELECT body FROM rows WHERE sid=? AND kind=? ORDER BY at,id").iterate(sid, kind))
      yield String(row.body);
  }
  gaps(sid: string) {
    return !!this.db.prepare(`SELECT 1 FROM rows WHERE sid=? AND producer IS NOT NULL
      GROUP BY kind,producer HAVING min(seq)<>1 OR count(*)<>max(seq) OR count(distinct seq)<>count(*)
      UNION ALL SELECT 1 FROM rows summary WHERE summary.sid=? AND summary.kind='events'
      AND json_extract(summary.body,'$.event')='call.summary'
      AND json_extract(summary.body,'$.detail.transcriptSequence') >
        (SELECT count(*) FROM rows t WHERE t.sid=summary.sid AND t.kind='transcript' AND t.producer=summary.producer)
      LIMIT 1`).get(sid, sid);
  }
}
