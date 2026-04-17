import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface EventRow {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  content: string;
  sig: string;
  is_published: number;
}

export interface TagRow {
  event_id: string;
  tag_name: string;
  tag_value: string;
  tag_index: number;
  tag_json: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  pubkey TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  kind INTEGER NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  sig TEXT NOT NULL,
  is_published INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_events_pubkey ON events(pubkey);
CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind);
CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at);
CREATE INDEX IF NOT EXISTS idx_events_pubkey_kind ON events(pubkey, kind);
CREATE INDEX IF NOT EXISTS idx_events_kind_created_at ON events(kind, created_at);

CREATE TABLE IF NOT EXISTS event_tags (
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  tag_name TEXT NOT NULL,
  tag_value TEXT NOT NULL DEFAULT '',
  tag_index INTEGER NOT NULL DEFAULT 0,
  tag_json TEXT NOT NULL,
  PRIMARY KEY (event_id, tag_index)
);

CREATE INDEX IF NOT EXISTS idx_tags_name_value ON event_tags(tag_name, tag_value);
CREATE INDEX IF NOT EXISTS idx_tags_event_id ON event_tags(event_id);
CREATE INDEX IF NOT EXISTS idx_tags_name ON event_tags(tag_name);
`;

export function initDatabase(dbPath: string): Database.Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  return db;
}

export function insertEvent(db: Database.Database, event: NostrEvent): boolean {
  const insertEvent = db.prepare(`
    INSERT OR IGNORE INTO events (id, pubkey, created_at, kind, content, sig)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertTag = db.prepare(`
    INSERT INTO event_tags (event_id, tag_name, tag_value, tag_index, tag_json)
    VALUES (?, ?, ?, ?, ?)
  `);

  const transaction = db.transaction(() => {
    const result = insertEvent.run(
      event.id,
      event.pubkey,
      event.created_at,
      event.kind,
      event.content,
      event.sig
    );
    if (result.changes === 0) return false; // duplicate

    for (let i = 0; i < event.tags.length; i++) {
      const tag = event.tags[i];
      insertTag.run(
        event.id,
        tag[0] ?? "",
        tag[1] ?? "",
        i,
        JSON.stringify(tag)
      );
    }
    return true;
  });

  return transaction();
}

export function getEventById(
  db: Database.Database,
  id: string
): EventRow | null {
  return db
    .prepare("SELECT * FROM events WHERE id = ?")
    .get(id) as EventRow | null;
}

export function getTagsForEvent(
  db: Database.Database,
  eventId: string
): TagRow[] {
  return db
    .prepare("SELECT * FROM event_tags WHERE event_id = ? ORDER BY tag_index")
    .all(eventId) as TagRow[];
}

/** Reconstruct a full Nostr event from DB rows */
export function getFullEvent(
  db: Database.Database,
  id: string
): NostrEvent | null {
  const row = getEventById(db, id);
  if (!row) return null;
  const tags = getTagsForEvent(db, id).map((t) => JSON.parse(t.tag_json));
  return {
    id: row.id,
    pubkey: row.pubkey,
    created_at: row.created_at,
    kind: row.kind,
    tags,
    content: row.content,
    sig: row.sig,
  };
}

export function deleteEvent(db: Database.Database, id: string): boolean {
  const result = db.prepare("DELETE FROM events WHERE id = ?").run(id);
  return result.changes > 0;
}

export function markPublished(db: Database.Database, id: string): boolean {
  const result = db
    .prepare("UPDATE events SET is_published = 1 WHERE id = ?")
    .run(id);
  return result.changes > 0;
}

export function getUnpublishedEvents(db: Database.Database): EventRow[] {
  return db
    .prepare("SELECT * FROM events WHERE is_published = 0 ORDER BY created_at DESC")
    .all() as EventRow[];
}

export function getStats(db: Database.Database) {
  const eventCount = (
    db.prepare("SELECT COUNT(*) as count FROM events").get() as { count: number }
  ).count;
  const publishedCount = (
    db
      .prepare("SELECT COUNT(*) as count FROM events WHERE is_published = 1")
      .get() as { count: number }
  ).count;
  const unpublishedCount = eventCount - publishedCount;
  const tagCount = (
    db.prepare("SELECT COUNT(*) as count FROM event_tags").get() as {
      count: number;
    }
  ).count;
  const latestEvent = db
    .prepare(
      "SELECT id, created_at FROM events ORDER BY created_at DESC LIMIT 1"
    )
    .get() as { id: string; created_at: number } | null;
  const kindCounts = db
    .prepare("SELECT kind, COUNT(*) as count FROM events GROUP BY kind ORDER BY count DESC")
    .all() as { kind: number; count: number }[];

  return {
    eventCount,
    publishedCount,
    unpublishedCount,
    tagCount,
    latestEvent,
    kindCounts,
  };
}

export function queryEventsRaw(
  db: Database.Database,
  sql: string,
  params: unknown[]
): EventRow[] {
  return db.prepare(sql).all(...params) as EventRow[];
}
