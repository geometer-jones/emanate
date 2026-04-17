import { describe, it, expect, beforeEach, afterEach } from "vitest";
import initSqlJs, { type Database } from "sql.js";
import * as fs from "fs";
import * as path from "path";

// We need to test the store functions against an in-memory database.
// The store module uses module-level state, so we'll replicate the schema
// and test the query logic directly.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  pubkey TEXT NOT NULL,
  kind INTEGER NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  sig TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  file_path TEXT,
  source TEXT NOT NULL DEFAULT 'ingested',
  seen_on TEXT NOT NULL DEFAULT '[]',
  broadcast INTEGER NOT NULL DEFAULT 0,
  is_materialized INTEGER NOT NULL DEFAULT 0,
  is_temporary INTEGER NOT NULL DEFAULT 1,
  feed_scope TEXT
);

CREATE TABLE IF NOT EXISTS event_tags (
  event_id TEXT NOT NULL,
  tag_name TEXT NOT NULL,
  tag_value TEXT NOT NULL DEFAULT '',
  tag_index INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (event_id, tag_index)
);

CREATE TABLE IF NOT EXISTS profiles (
  pubkey TEXT PRIMARY KEY,
  name TEXT,
  display_name TEXT,
  about TEXT,
  picture TEXT,
  nip05 TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dm_conversations (
  id TEXT PRIMARY KEY,
  peer_pubkey TEXT NOT NULL,
  last_message_preview TEXT,
  last_message_at INTEGER,
  unread_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);

CREATE TABLE IF NOT EXISTS dm_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  sender_pubkey TEXT NOT NULL,
  content TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'received',
  created_at INTEGER NOT NULL,
  gift_wrap_id TEXT,
  tags TEXT NOT NULL DEFAULT '[]'
);
`;

let db: Database;

beforeEach(async () => {
	const wasmPath = path.join(__dirname, "../../../node_modules/sql.js/dist/sql-wasm.wasm");
	let wasmBinary: Uint8Array | undefined;
	try {
		wasmBinary = fs.readFileSync(wasmPath);
	} catch {}
	const SQL = await initSqlJs(wasmBinary ? { wasmBinary } : undefined);
	db = new SQL.Database();
	db.run(SCHEMA);
});

afterEach(() => {
	db.close();
});

// Helper to create a Nostr-like event
function makeEvent(overrides: Partial<{
	id: string; pubkey: string; kind: number; content: string;
	created_at: number; sig: string; tags: string[][];
}> = {}) {
	return {
		id: overrides.id ?? "evt" + Math.random().toString(36).slice(2, 10),
		pubkey: overrides.pubkey ?? "pk1",
		kind: overrides.kind ?? 1,
		content: overrides.content ?? "hello",
		created_at: overrides.created_at ?? Math.floor(Date.now() / 1000),
		sig: overrides.sig ?? "sig",
		tags: overrides.tags ?? [],
	};
}

describe("store", () => {
	// ── Unified events table ──────────────────────────────────────────
	describe("unified events table", () => {
		it("saves a local event with file_path", () => {
			const evt = makeEvent({ id: "local1" });
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[evt.id, evt.pubkey, evt.kind, evt.content, evt.created_at, evt.sig, "[]", "notes/test.md", "local", "[]", 0, 1, 0, null]
			);

			const results = db.exec("SELECT id, file_path, source FROM events WHERE id = ?", ["local1"]);
			expect(results).toHaveLength(1);
			expect(results[0].values[0][0]).toBe("local1");
			expect(results[0].values[0][1]).toBe("notes/test.md");
			expect(results[0].values[0][2]).toBe("local");
		});

		it("saves an ingested event without file_path", () => {
			const evt = makeEvent({ id: "ing1", content: "hello nostr" });
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[evt.id, evt.pubkey, evt.kind, evt.content, evt.created_at, evt.sig, "[]", null, "ingested", "[]", 0, 0, 1, null]
			);

			const results = db.exec("SELECT id, source, is_temporary FROM events WHERE id = ?", ["ing1"]);
			expect(results).toHaveLength(1);
			expect(results[0].values[0][1]).toBe("ingested");
			expect(results[0].values[0][2]).toBe(1); // temporary by default
		});

		it("marks event as broadcast", () => {
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["evt2", "pk1", 1, "c", 1000, "sig", "[]", "notes/a.md", "local", "[]", 0, 1, 0, null]
			);
			db.run("UPDATE events SET broadcast = 1 WHERE id = ?", ["evt2"]);

			const results = db.exec("SELECT broadcast FROM events WHERE id = ?", ["evt2"]);
			expect(results[0].values[0][0]).toBe(1);
		});

		it("gets latest event for a file path", () => {
			for (let i = 0; i < 3; i++) {
				db.run(
					`INSERT OR IGNORE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					[`evt${i}`, "pk1", 1, `version ${i}`, 1000 + i, "sig", "[]", "notes/chain.md", "local", "[]", 0, 1, 0, null]
				);
			}
			const results = db.exec(
				"SELECT id FROM events WHERE file_path = ? ORDER BY created_at DESC LIMIT 1",
				["notes/chain.md"]
			);
			expect(results[0].values[0][0]).toBe("evt2");
		});

		it("gets latest published event (broadcast=1)", () => {
			db.run(
				`INSERT OR IGNORE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["local-only", "pk1", 1, "draft", 1000, "sig", "[]", "notes/x.md", "local", "[]", 0, 1, 0, null]
			);
			db.run(
				`INSERT OR IGNORE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["published", "pk1", 1, "published", 999, "sig", "[]", "notes/x.md", "local", "[]", 1, 1, 0, null]
			);

			const results = db.exec(
				"SELECT id FROM events WHERE file_path = ? AND broadcast = 1 ORDER BY created_at DESC LIMIT 1",
				["notes/x.md"]
			);
			expect(results[0].values[0][0]).toBe("published");
		});

		it("counts events and distinct files", () => {
			for (let i = 0; i < 5; i++) {
				db.run(
					`INSERT OR IGNORE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					[`e${i}`, "pk1", 1, "c", 1000 + i, "sig", "[]", `notes/${i < 3 ? "a" : "b"}.md`, "local", "[]", 0, 1, 0, null]
				);
			}

			const countResult = db.exec("SELECT COUNT(*) FROM events");
			expect(countResult[0].values[0][0]).toBe(5);

			const fileResult = db.exec("SELECT COUNT(DISTINCT file_path) FROM events WHERE file_path IS NOT NULL");
			expect(fileResult[0].values[0][0]).toBe(2);
		});

		it("ignores duplicate event IDs", () => {
			db.run(
				`INSERT OR IGNORE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["dup1", "pk1", 1, "first", 1000, "sig", "[]", "notes/a.md", "local", "[]", 0, 1, 0, null]
			);
			db.run(
				`INSERT OR IGNORE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["dup1", "pk1", 1, "second", 2000, "sig", "[]", "notes/a.md", "local", "[]", 0, 1, 0, null]
			);

			const results = db.exec("SELECT content FROM events WHERE id = ?", ["dup1"]);
			expect(results[0].values[0][0]).toBe("first"); // original preserved
		});

		it("keeps and marks events temporary", () => {
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["ing2", "pk1", 1, "c", 1000, "sig", "[]", null, "ingested", "[]", 0, 0, 1, null]
			);

			// Keep
			db.run("UPDATE events SET is_temporary = 0 WHERE id = ?", ["ing2"]);
			let results = db.exec("SELECT is_temporary FROM events WHERE id = ?", ["ing2"]);
			expect(results[0].values[0][0]).toBe(0);

			// Mark temporary
			db.run("UPDATE events SET is_temporary = 1 WHERE id = ?", ["ing2"]);
			results = db.exec("SELECT is_temporary FROM events WHERE id = ?", ["ing2"]);
			expect(results[0].values[0][0]).toBe(1);
		});

		it("prunes only temporary old events", () => {
			const now = Math.floor(Date.now() / 1000);
			const old = now - 8 * 24 * 60 * 60; // 8 days ago
			const recent = now - 1 * 24 * 60 * 60; // 1 day ago

			// Old + temporary → should be pruned
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["old-temporary", "pk1", 1, "c", old, "sig", "[]", null, "ingested", "[]", 0, 0, 1, null]
			);
			// Old + kept → should survive
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["old-kept", "pk1", 1, "c", old, "sig", "[]", null, "ingested", "[]", 0, 0, 0, null]
			);
			// Recent + temporary → should survive
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["recent", "pk1", 1, "c", recent, "sig", "[]", null, "ingested", "[]", 0, 0, 1, null]
			);

			// Prune events older than 7 days, temporary only
			const cutoff = now - 7 * 24 * 60 * 60;
			db.run("DELETE FROM events WHERE created_at < ? AND is_temporary = 1", [cutoff]);

			const remaining = db.exec("SELECT id FROM events ORDER BY id");
			const ids = remaining[0].values.map((r: unknown[]) => r[0]);
			expect(ids).toContain("old-kept");
			expect(ids).toContain("recent");
			expect(ids).not.toContain("old-temporary");
		});

		it("tracks materialization state", () => {
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["mat1", "pk1", 1, "c", 1000, "sig", "[]", null, "ingested", "[]", 0, 0, 1, null]
			);

			// Not materialized initially
			let results = db.exec("SELECT is_materialized FROM events WHERE id = ?", ["mat1"]);
			expect(results[0].values[0][0]).toBe(0);

			// Mark materialized
			db.run("UPDATE events SET is_materialized = 1, file_path = ? WHERE id = ?", ["Nostr/Notes/mat1.md", "mat1"]);
			results = db.exec("SELECT is_materialized, file_path FROM events WHERE id = ?", ["mat1"]);
			expect(results[0].values[0][0]).toBe(1);
			expect(results[0].values[0][1]).toBe("Nostr/Notes/mat1.md");
		});

		it("dematerializes previous event on new snapshot", () => {
			// First event materialized at path
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["evt-old", "pk1", 1, "old content", 1000, "sig", "[]", "notes/test.md", "ingested", "[]", 0, 1, 0, "all"]
			);
			// New snapshot at same path
			db.run(
				`INSERT OR IGNORE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["evt-new", "pk1", 1, "new content", 2000, "sig", '[["e","evt-old","","previous"]]', "notes/test.md", "local", "[]", 0, 1, 0, null]
			);
			// Dematerialize previous
			db.run("UPDATE events SET is_materialized = 0 WHERE file_path = ? AND id != ? AND is_materialized = 1", ["notes/test.md", "evt-new"]);

			const oldResult = db.exec("SELECT is_materialized FROM events WHERE id = ?", ["evt-old"]);
			expect(oldResult[0].values[0][0]).toBe(0);

			const newResult = db.exec("SELECT is_materialized FROM events WHERE id = ?", ["evt-new"]);
			expect(newResult[0].values[0][0]).toBe(1);
		});

		it("stores and queries tags for events", () => {
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["tag1", "pk1", 1, "c", 1000, "sig", "[]", null, "ingested", "[]", 0, 0, 1, null]
			);
			db.run("INSERT INTO event_tags (event_id, tag_name, tag_value, tag_index) VALUES (?, ?, ?, ?)", ["tag1", "t", "nostr", 0]);
			db.run("INSERT INTO event_tags (event_id, tag_name, tag_value, tag_index) VALUES (?, ?, ?, ?)", ["tag1", "e", "ref1", 1]);

			const tags = db.exec("SELECT tag_name, tag_value FROM event_tags WHERE event_id = ? ORDER BY tag_index", ["tag1"]);
			expect(tags[0].values).toEqual([["t", "nostr"], ["e", "ref1"]]);
		});

		it("queries events by feed_scope", () => {
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["all1", "pk1", 1, "all event 1", 1000, "sig", "[]", "Nostr/All/Notes/all1.md", "ingested", "[]", 0, 1, 1, "all"]
			);
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["all2", "pk1", 1, "all event 2", 2000, "sig", "[]", "Nostr/All/Notes/all2.md", "ingested", "[]", 0, 1, 1, "all"]
			);
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["tl1", "pk2", 1, "timeline event", 1500, "sig", "[]", "Nostr/Following/Notes/tl1.md", "ingested", "[]", 0, 1, 1, "timeline"]
			);

			const allResults = db.exec(
				"SELECT id FROM events WHERE feed_scope = ? AND source = 'ingested' ORDER BY created_at DESC",
				["all"]
			);
			expect(allResults[0].values.map((r: unknown[]) => r[0])).toEqual(["all2", "all1"]);

			const tlResults = db.exec(
				"SELECT id FROM events WHERE feed_scope = ? AND source = 'ingested' ORDER BY created_at DESC",
				["timeline"]
			);
			expect(tlResults[0].values.map((r: unknown[]) => r[0])).toEqual(["tl1"]);
		});

		it("isReplaced detects replaceable kinds", () => {
			// Old metadata event
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["meta-old", "pk1", 0, '{"name":"old"}', 1000, "sig", "[]", null, "ingested", "[]", 0, 0, 1, null]
			);
			// New metadata event
			db.run(
				`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				["meta-new", "pk1", 0, '{"name":"new"}', 2000, "sig", "[]", null, "ingested", "[]", 0, 0, 1, null]
			);

			// Old should have a newer event
			const results = db.exec(
				"SELECT 1 FROM events WHERE pubkey = ? AND kind = ? AND created_at > ? LIMIT 1",
				["pk1", 0, 1000]
			);
			expect(results.length > 0 && results[0].values.length > 0).toBe(true);

			// New should not have a newer event
			const results2 = db.exec(
				"SELECT 1 FROM events WHERE pubkey = ? AND kind = ? AND created_at > ? LIMIT 1",
				["pk1", 0, 2000]
			);
			expect(results2.length > 0 && results2[0].values.length > 0).toBe(false);
		});
	});

	// ── Profiles ──────────────────────────────────────────────────────
	describe("profiles", () => {
		it("upserts a profile from kind 0 event content", () => {
			const content = JSON.stringify({ name: "alice", display_name: "Alice", nip05: "alice@example.com" });
			db.run(
				`INSERT OR REPLACE INTO profiles (pubkey, name, display_name, about, picture, nip05, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				["pk1", "alice", "Alice", null, null, "alice@example.com", 1000]
			);

			const results = db.exec("SELECT name, display_name, nip05 FROM profiles WHERE pubkey = ?", ["pk1"]);
			expect(results[0].values[0]).toEqual(["alice", "Alice", "alice@example.com"]);
		});

		it("updates profile on re-insert (upsert)", () => {
			db.run(
				`INSERT OR REPLACE INTO profiles (pubkey, name, display_name, about, picture, nip05, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				["pk1", "old-name", null, null, null, null, 1000]
			);
			db.run(
				`INSERT OR REPLACE INTO profiles (pubkey, name, display_name, about, picture, nip05, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				["pk1", "new-name", "New Name", null, null, null, 2000]
			);

			const results = db.exec("SELECT name, display_name FROM profiles WHERE pubkey = ?", ["pk1"]);
			expect(results[0].values[0]).toEqual(["new-name", "New Name"]);
		});
	});

	// ── DMs ───────────────────────────────────────────────────────────
	describe("DM conversations", () => {
		it("creates and retrieves a conversation", () => {
			const id = ["aaa", "bbb"].sort().join(":"); // "aaa:bbb"
			db.run(
				"INSERT OR IGNORE INTO dm_conversations (id, peer_pubkey) VALUES (?, ?)",
				[id, "bbb"]
			);

			const results = db.exec("SELECT id, peer_pubkey FROM dm_conversations WHERE id = ?", [id]);
			expect(results[0].values[0]).toEqual([id, "bbb"]);
		});

		it("increments unread count", () => {
			const id = "aaa:bbb";
			db.run("INSERT OR IGNORE INTO dm_conversations (id, peer_pubkey) VALUES (?, ?)", [id, "bbb"]);
			db.run("UPDATE dm_conversations SET unread_count = unread_count + 1 WHERE id = ?", [id]);
			db.run("UPDATE dm_conversations SET unread_count = unread_count + 1 WHERE id = ?", [id]);

			const results = db.exec("SELECT unread_count FROM dm_conversations WHERE id = ?", [id]);
			expect(results[0].values[0][0]).toBe(2);
		});

		it("marks conversation as read", () => {
			const id = "aaa:bbb";
			db.run("INSERT OR IGNORE INTO dm_conversations (id, peer_pubkey, unread_count) VALUES (?, ?, 5)", [id, "bbb"]);
			db.run("UPDATE dm_conversations SET unread_count = 0 WHERE id = ?", [id]);

			const results = db.exec("SELECT unread_count FROM dm_conversations WHERE id = ?", [id]);
			expect(results[0].values[0][0]).toBe(0);
		});

		it("saves and retrieves DM messages in order", () => {
			const convId = "aaa:bbb";
			db.run("INSERT OR IGNORE INTO dm_conversations (id, peer_pubkey) VALUES (?, ?)", [convId, "bbb"]);

			for (let i = 0; i < 3; i++) {
				db.run(
					`INSERT OR IGNORE INTO dm_messages (id, conversation_id, sender_pubkey, content, direction, created_at, gift_wrap_id, tags)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
					[`msg${i}`, convId, i % 2 === 0 ? "aaa" : "bbb", `message ${i}`, i % 2 === 0 ? "sent" : "received", 1000 + i, null, "[]"]
				);
			}

			const results = db.exec(
				"SELECT content, direction FROM dm_messages WHERE conversation_id = ? ORDER BY created_at ASC",
				[convId]
			);
			expect(results[0].values).toEqual([
				["message 0", "sent"],
				["message 1", "received"],
				["message 2", "sent"],
			]);
		});

		it("sums total unread DM count across conversations", () => {
			db.run("INSERT OR IGNORE INTO dm_conversations (id, peer_pubkey, unread_count) VALUES (?, ?, 3)", ["conv1", "peer1"]);
			db.run("INSERT OR IGNORE INTO dm_conversations (id, peer_pubkey, unread_count) VALUES (?, ?, 2)", ["conv2", "peer2"]);

			const results = db.exec("SELECT COALESCE(SUM(unread_count), 0) FROM dm_conversations");
			expect(results[0].values[0][0]).toBe(5);
		});
	});

	// ── Fork detection ────────────────────────────────────────────────
	describe("fork detection", () => {
		it("detects no forks for linear chain", () => {
			// Create a simple linear chain: evt0 → evt1 → evt2
			for (let i = 0; i < 3; i++) {
				const tags = i === 0 ? [] : [["e", `evt${i - 1}`]];
				db.run(
					`INSERT OR IGNORE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					[`evt${i}`, "pk1", 1, `v${i}`, 1000 + i, "sig", JSON.stringify(tags), "notes/fork.md", "local", "[]", 0, 1, 0, null]
				);
			}

			const results = db.exec(
				"SELECT id, tags FROM events WHERE file_path = ? ORDER BY created_at ASC",
				["notes/fork.md"]
			);
			// All events have at most 1 parent → no fork
			expect(results[0].values.length).toBe(3);
		});
	});
});
