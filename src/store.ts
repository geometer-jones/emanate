import initSqlJs, { type Database } from "sql.js";
import { type Event } from "nostr-tools";
import type { Plugin } from "obsidian";
import type { EmanatePluginLike } from "./types";

// ── Module state ──────────────────────────────────────────────────

let db: Database;
let dbPath: string;
let dirty = false;

// ── Schema ───────────────────────────────────────────────────────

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
  materialized_path TEXT,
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

CREATE TABLE IF NOT EXISTS relay_meta (
  url TEXT PRIMARY KEY,
  last_connected_at INTEGER,
  last_error TEXT,
  nip11_json TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS asset_uploads (
  vault_path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  blossom_url TEXT NOT NULL,
  uploaded_at INTEGER NOT NULL
);
`;

// ── Init / close ──────────────────────────────────────────────────

function migrateOldSchema(db: Database): void {
	const check = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='ingested_events'");
	if (check.length === 0 || check[0].values.length === 0) return;

	console.log("Emanate: migrating old two-table schema to unified events table");

	db.run(`
		CREATE TABLE IF NOT EXISTS events_new (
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
		)
	`);

	db.run(`
		INSERT OR IGNORE INTO events_new (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
		SELECT id, pubkey, kind, content, created_at, sig, tags, file_path, 'local', '[]', broadcast, 1, 0, NULL
		FROM events
	`);

	const ieCols = new Set<string>();
	const ieInfo = db.exec("PRAGMA table_info(ingested_events)");
	if (ieInfo.length > 0) {
		for (const row of ieInfo[0].values) {
			ieCols.add(row[1] as string);
		}
	}
	const ieTemp = ieCols.has("is_temporary") ? "is_temporary" : "1";
	const ieScope = ieCols.has("feed_scope") ? "feed_scope" : "NULL";
	const ieSeen = ieCols.has("seen_on") ? "seen_on" : "'[]'";
	db.run(`
		INSERT OR IGNORE INTO events_new (id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
		SELECT id, pubkey, kind, content, created_at, sig, '[]',
		       materialized_path, 'ingested', ${ieSeen}, 0, materialized,
		       ${ieTemp}, ${ieScope}
		FROM ingested_events
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS event_tags (
		  event_id TEXT NOT NULL,
		  tag_name TEXT NOT NULL,
		  tag_value TEXT NOT NULL DEFAULT '',
		  tag_index INTEGER NOT NULL DEFAULT 0,
		  PRIMARY KEY (event_id, tag_index)
		)
	`);
	db.run(`
		INSERT OR IGNORE INTO event_tags (event_id, tag_name, tag_value, tag_index)
		SELECT event_id, tag_name, tag_value, tag_index FROM ingested_tags
	`);

	db.run("DROP TABLE IF EXISTS events");
	db.run("DROP TABLE IF EXISTS ingested_events");
	db.run("DROP TABLE IF EXISTS ingested_tags");
	db.run("ALTER TABLE events_new RENAME TO events");

	console.log("Emanate: migration complete");
}

export async function initStore(plugin: Plugin): Promise<void> {
	const SQL = await initSqlJs({
		locateFile: (file: string) => plugin.app.vault.adapter.getResourcePath(`${plugin.app.vault.configDir}/plugins/emanate/${file}`),
	});

	dbPath = `${plugin.app.vault.configDir}/plugins/emanate/emanate.db`;

	let data: ArrayBuffer | null = null;
	try {
		if (await plugin.app.vault.adapter.exists(dbPath)) {
			data = await plugin.app.vault.adapter.readBinary(dbPath);
		}
	} catch {}

	db = data ? new SQL.Database(new Uint8Array(data)) : new SQL.Database();

	migrateOldSchema(db);
	db.run(SCHEMA);

	const addColumnIfMissing = (table: string, column: string, def: string) => {
		try {
			db.exec(`SELECT ${column} FROM ${table} LIMIT 0`);
		} catch {
			console.log(`Emanate: adding ${column} column to ${table}`);
			db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
		}
	};
	addColumnIfMissing("events", "source", "TEXT NOT NULL DEFAULT 'ingested'");
	addColumnIfMissing("events", "seen_on", "TEXT NOT NULL DEFAULT '[]'");
	addColumnIfMissing("events", "broadcast", "INTEGER NOT NULL DEFAULT 0");
	addColumnIfMissing("events", "is_materialized", "INTEGER NOT NULL DEFAULT 0");
	addColumnIfMissing("events", "is_temporary", "INTEGER NOT NULL DEFAULT 1");
	addColumnIfMissing("events", "feed_scope", "TEXT");
	addColumnIfMissing("events", "materialized_path", "TEXT");

	db.run("UPDATE events SET feed_scope = 'all' WHERE feed_scope IS NULL AND is_materialized = 1");
	db.run("UPDATE events SET materialized_path = file_path WHERE is_materialized = 1 AND materialized_path IS NULL");

	setInterval(() => flushStore(plugin), 5000);
}

export function closeStore(): void {
	if (db) {
		db.close();
	}
}

export function getDb(): Database {
	return db;
}

function markDirty(): void {
	dirty = true;
}

export async function flushStore(plugin: Plugin): Promise<void> {
	if (!dirty) return;
	dirty = false;
	try {
		const data = db.export();
		const buffer = new Uint8Array(data).buffer;
		const dir = dbPath.substring(0, dbPath.lastIndexOf("/"));
		try { await (plugin as any).app.vault.adapter.mkdir(dir); } catch {}
		await plugin.app.vault.adapter.writeBinary(dbPath, buffer);
	} catch (e) {
		console.warn("Emanate: failed to flush store", e);
	}
}

// ── Types ─────────────────────────────────────────────────────────

export interface StoredEvent {
	id: string;
	pubkey: string;
	kind: number;
	content: string;
	created_at: number;
	sig: string;
	tags: string[][];
	file_path: string | null;
	source: 'local' | 'ingested';
	seen_on: string[];
	broadcast: boolean;
	is_materialized: boolean;
	is_temporary: boolean;
	feed_scope: string | null;
}

export interface ForkPoint {
	eventId: string;
	children: string[];
	timestamp: number;
}

export interface ProfileData {
	pubkey: string;
	name: string | null;
	display_name: string | null;
	about: string | null;
	picture: string | null;
	nip05: string | null;
	updated_at: number;
}

export interface RelayMeta {
	url: string;
	last_connected_at: number | null;
	last_error: string | null;
	nip11_json: string | null;
	updated_at: number;
}

export interface StoreChange {
	type: "event-saved" | "event-updated";
	eventId: string;
	filePath: string | null;
	source?: "local" | "ingested";
}

type StoreChangeListener = (change: StoreChange) => void;

const storeChangeListeners = new Set<StoreChangeListener>();

function emitStoreChange(change: StoreChange): void {
	for (const listener of storeChangeListeners) {
		listener(change);
	}
}

export function observeStoreChanges(listener: StoreChangeListener): () => void {
	storeChangeListeners.add(listener);
	return () => {
		storeChangeListeners.delete(listener);
	};
}

// ── Unified events ────────────────────────────────────────────────

export interface SaveEventOptions {
	filePath?: string;
	source?: 'local' | 'ingested';
	isTemporary?: boolean;
	feedScope?: string;
	isMaterialized?: boolean;
	materializedPath?: string | null;
}

function extractLogicalFilePath(event: Event): string | null {
	const fileTag = event.tags.find((tag) => tag[0] === "file");
	return fileTag?.[1] ?? null;
}

function isTombstoneTags(tags: string[][]): boolean {
	return tags.some((tag) => tag[0] === "tombstone");
}

export function saveEvent(event: Event, options?: SaveEventOptions): void {
	const d = getDb();
	const source = options?.source ?? 'ingested';
	const filePath = options?.filePath ?? extractLogicalFilePath(event);
	const isTemporary = options?.isTemporary ?? (source === 'local' ? 0 : 1);

	let seenOn: string[] = [];
	let isMaterialized = 0;
	let existingFilePath: string | null = null;
	let materializedPath: string | null = options?.materializedPath ?? null;
	let isTemp = isTemporary;
	let feedScope: string | null = options?.feedScope ?? null;

	if (source === 'ingested') {
		const existing = d.exec(
			"SELECT seen_on, is_temporary, is_materialized, file_path, materialized_path, feed_scope FROM events WHERE id = ?",
			[event.id]
		);
		if (existing.length > 0 && existing[0].values.length > 0) {
			const row = existing[0].values[0];
			seenOn = JSON.parse((row[0] as string) || "[]");
			isTemp = row[1] as number;
			isMaterialized = row[2] as number;
			existingFilePath = (row[3] as string) || null;
			materializedPath = materializedPath ?? ((row[4] as string) || null);
			feedScope = (row[5] as string) || null;
		}
		seenOn = [...new Set([...seenOn, "relay"])];
	} else {
		isMaterialized = options?.isMaterialized === false ? 0 : 1;
		materializedPath =
			options?.isMaterialized === false
				? null
				: (materializedPath ?? filePath ?? null);
	}

	const effectiveFilePath = filePath ?? existingFilePath;
	const effectiveMaterialized = source === 'ingested'
		? (options?.isMaterialized !== undefined ? Number(options.isMaterialized) : isMaterialized)
		: isMaterialized;
	const effectiveMaterializedPath =
		effectiveMaterialized === 1
			? (options?.materializedPath ?? materializedPath ?? effectiveFilePath)
			: null;

	d.run(
		`INSERT OR REPLACE INTO events (id, pubkey, kind, content, created_at, sig, tags, file_path, materialized_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			event.id,
			event.pubkey,
			event.kind,
			event.content,
			event.created_at,
			event.sig,
			JSON.stringify(event.tags),
			effectiveFilePath,
			effectiveMaterializedPath,
			source,
			JSON.stringify(seenOn),
			0,
			effectiveMaterialized,
			isTemp,
			feedScope,
		]
	);

	d.run("DELETE FROM event_tags WHERE event_id = ?", [event.id]);
	for (let i = 0; i < event.tags.length; i++) {
		const tag = event.tags[i];
		d.run(
			"INSERT INTO event_tags (event_id, tag_name, tag_value, tag_index) VALUES (?, ?, ?, ?)",
			[event.id, tag[0], tag.slice(1).join(","), i]
		);
	}

	markDirty();
	emitStoreChange({
		type: "event-saved",
		eventId: event.id,
		filePath: effectiveFilePath,
		source,
	});
}

export function markBroadcast(eventId: string): void {
	const d = getDb();
	const existing = d.exec("SELECT file_path FROM events WHERE id = ?", [eventId]);
	const filePath = (existing[0]?.values[0]?.[0] as string) || null;
	d.run("UPDATE events SET broadcast = 1 WHERE id = ?", [eventId]);
	markDirty();
	emitStoreChange({
		type: "event-updated",
		eventId,
		filePath,
	});
}

export function getLatestPublishedEvent(filePath: string): StoredEvent | null {
	const d = getDb();
	const results = d.exec(
		"SELECT id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope FROM events WHERE file_path = ? AND broadcast = 1 ORDER BY created_at DESC LIMIT 1",
		[filePath]
	);
	if (results.length === 0 || results[0].values.length === 0) return null;
	return rowToStoredEvent(results[0].values[0]);
}

export function getLatestEvent(filePath: string): StoredEvent | null {
	const d = getDb();
	const results = d.exec(
		"SELECT id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope FROM events WHERE file_path = ? ORDER BY created_at DESC LIMIT 1",
		[filePath]
	);
	if (results.length === 0 || results[0].values.length === 0) return null;
	return rowToStoredEvent(results[0].values[0]);
}

function getEventById(eventId: string): StoredEvent | null {
	const d = getDb();
	const results = d.exec(
		"SELECT id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope FROM events WHERE id = ? LIMIT 1",
		[eventId]
	);
	if (results.length === 0 || results[0].values.length === 0) return null;
	return rowToStoredEvent(results[0].values[0]);
}

function getPreviousEventIdFromTags(tags: string[][]): string | null {
	for (const tag of tags) {
		if (tag[0] === "e" && tag[1] && tag[3] === "previous") {
			return tag[1];
		}
	}

	const fallback = tags.find((tag) => tag[0] === "e" && tag[1]);
	return fallback?.[1] ?? null;
}

function isMoveTombstoneTags(tags: string[][]): boolean {
	return isTombstoneTags(tags) && tags.some((tag) => tag[0] === "moved-to" && !!tag[1]);
}

function buildEventLineageFromTip(
	tip: StoredEvent | null,
	includeMoveTombstones = true
): StoredEvent[] {
	const lineage: StoredEvent[] = [];
	const seen = new Set<string>();
	let current = tip;

	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		if (includeMoveTombstones || !isMoveTombstoneTags(current.tags)) {
			lineage.unshift(current);
		}
		const previousId = getPreviousEventIdFromTags(current.tags);
		current = previousId ? getEventById(previousId) : null;
	}

	return lineage;
}

export function getEventChain(filePath: string): StoredEvent[] {
	const d = getDb();
	const results = d.exec(
		"SELECT id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope FROM events WHERE file_path = ? ORDER BY created_at ASC",
		[filePath]
	);
	if (results.length === 0) return [];
	return results[0].values.map(row => rowToStoredEvent(row));
}

export function getEventLineage(
	filePath: string,
	options?: {
		includeMoveTombstones?: boolean;
	}
): StoredEvent[] {
	const tip = getLatestEvent(filePath);
	return buildEventLineageFromTip(tip, options?.includeMoveTombstones ?? true);
}

export function detectForks(filePath: string): ForkPoint[] {
	const chain = getEventChain(filePath);
	const parentCounts = new Map<string, number[]>();

	for (const evt of chain) {
		const parentTag = evt.tags.find(t => t[0] === "e");
		if (parentTag) {
			const parentId = parentTag[1];
			const children = parentCounts.get(parentId) || [];
			children.push(evt.created_at);
			parentCounts.set(parentId, children);
		}
	}

	const forks: ForkPoint[] = [];
	for (const [parentId, children] of parentCounts) {
		if (children.length > 1) {
			const parent = chain.find(e => e.id === parentId);
			forks.push({
				eventId: parentId,
				children: chain.filter(e => e.tags.some(t => t[0] === "e" && t[1] === parentId)).map(e => e.id),
				timestamp: parent?.created_at ?? 0,
			});
		}
	}
	return forks;
}

export function getEventCount(): number {
	const d = getDb();
	const results = d.exec("SELECT COUNT(*) FROM events");
	return (results[0]?.values[0]?.[0] as number) ?? 0;
}

export function getLocalEventCount(): number {
	const d = getDb();
	const results = d.exec("SELECT COUNT(*) FROM events WHERE source = 'local'");
	return (results[0]?.values[0]?.[0] as number) ?? 0;
}

/**
 * Get the latest event for each file path — the chain tips.
 * Returns one event per file: the most recent.
 */
export function getLatestEventsPerFile(): StoredEvent[] {
	const d = getDb();
	const results = d.exec(
		`SELECT id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope
		 FROM events e1
		 WHERE created_at = (
			SELECT MAX(e2.created_at) FROM events e2 WHERE e2.file_path = e1.file_path
		 ) AND file_path IS NOT NULL AND source = 'local'`
	);
	if (results.length === 0) return [];
	return results[0].values.map(rowToStoredEvent);
}

export function getLatestKnownEventsPerFile(): StoredEvent[] {
	const d = getDb();
	const results = d.exec(
		`SELECT id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope
		 FROM events
		 WHERE file_path IS NOT NULL
		 ORDER BY created_at DESC, CASE source WHEN 'local' THEN 0 ELSE 1 END ASC`
	);
	if (results.length === 0) return [];

	const latest = new Map<string, StoredEvent>();
	for (const row of results[0].values) {
		const event = rowToStoredEvent(row);
		if (!event.file_path || latest.has(event.file_path)) continue;
		latest.set(event.file_path, event);
	}

	return [...latest.values()];
}

export function getLatestNonTombstoneEvent(filePath: string): StoredEvent | null {
	const chain = buildEventLineageFromTip(getLatestEvent(filePath));
	for (let i = chain.length - 1; i >= 0; i--) {
		if (!isTombstoneTags(chain[i].tags)) {
			return chain[i];
		}
	}
	return null;
}

/**
 * Get a map of file_path → latest event created_at timestamp.
 * Used for boot scan to find files that need a fresh snapshot.
 */
export function getLatestTimestampsPerFile(): Map<string, number> {
	const d = getDb();
	const map = new Map<string, number>();
	const results = d.exec(
		"SELECT file_path, MAX(created_at) FROM events WHERE file_path IS NOT NULL AND source = 'local' GROUP BY file_path"
	);
	if (results.length === 0) return map;
	for (const row of results[0].values) {
		const path = row[0] as string;
		const ts = row[1] as number;
		if (path) map.set(path, ts);
	}
	return map;
}

export function getFileCount(): number {
	return getLatestKnownEventsPerFile().filter((event) => !isTombstoneTags(event.tags)).length;
}

function rowToStoredEvent(row: any[]): StoredEvent {
	return {
		id: row[0] as string,
		pubkey: row[1] as string,
		kind: row[2] as number,
		content: row[3] as string,
		created_at: row[4] as number,
		sig: row[5] as string,
		tags: JSON.parse(row[6] as string || "[]"),
		file_path: (row[7] as string) || null,
		source: (row[8] as string) as 'local' | 'ingested',
		seen_on: JSON.parse((row[9] as string) || "[]"),
		broadcast: (row[10] as number) === 1,
		is_materialized: (row[11] as number) === 1,
		is_temporary: (row[12] as number) === 1,
		feed_scope: (row[13] as string) || null,
	};
}

export function getEventTags(eventId: string): string[][] {
	const d = getDb();
	const results = d.exec("SELECT tag_name, tag_value FROM event_tags WHERE event_id = ? ORDER BY tag_index", [eventId]);
	if (results.length === 0) return [];
	return results[0].values.map((row: any[]) => {
		const name = row[0] as string;
		const value = row[1] as string;
		return [name, ...value.split(",")];
	});
}

// ── Materialization ───────────────────────────────────────────────

export function isEventMaterialized(eventId: string): boolean {
	const d = getDb();
	const results = d.exec("SELECT is_materialized FROM events WHERE id = ?", [eventId]);
	if (results.length === 0 || results[0].values.length === 0) return false;
	return (results[0].values[0][0] as number) === 1;
}

export function getMaterializedPath(eventId: string): string | null {
	const d = getDb();
	const results = d.exec("SELECT materialized_path FROM events WHERE id = ? AND is_materialized = 1", [eventId]);
	if (results.length === 0 || results[0].values.length === 0) return null;
	return (results[0].values[0][0] as string) || null;
}

export function markMaterialized(eventId: string, filePath: string, feedScope?: string): void {
	const d = getDb();
	if (feedScope) {
		d.run(
			"UPDATE events SET is_materialized = 1, file_path = COALESCE(file_path, ?), materialized_path = ?, feed_scope = ? WHERE id = ?",
			[filePath, filePath, feedScope, eventId]
		);
	} else {
		d.run(
			"UPDATE events SET is_materialized = 1, file_path = COALESCE(file_path, ?), materialized_path = ? WHERE id = ?",
			[filePath, filePath, eventId]
		);
	}
	markDirty();
}

export function dematerializeByPath(filePath: string): void {
	const d = getDb();
	d.run(
		"UPDATE events SET is_materialized = 0, materialized_path = NULL WHERE materialized_path = ? AND is_materialized = 1",
		[filePath]
	);
	markDirty();
}

export function updateFilePath(oldPath: string, newPath: string): void {
	const d = getDb();
	d.run(
		"UPDATE events SET file_path = ?, materialized_path = CASE WHEN materialized_path = ? THEN ? ELSE materialized_path END WHERE file_path = ?",
		[newPath, oldPath, newPath, oldPath]
	);
	markDirty();
}

export function dematerializePrevious(newEventId: string, filePath: string): void {
	const d = getDb();
	d.run(
		"UPDATE events SET is_materialized = 0, materialized_path = NULL WHERE materialized_path = ? AND id != ? AND is_materialized = 1",
		[filePath, newEventId]
	);
	markDirty();
}

// ── Replaceable kinds ─────────────────────────────────────────────

export function isReplaced(pubkey: string, kind: number, createdAt: number): boolean {
	const isReplaceable =
		kind === 0 ||
		kind === 3 ||
		kind === 10002 ||
		(kind >= 10000 && kind < 20000) ||
		(kind >= 30000 && kind < 40000);

	if (!isReplaceable) return false;

	const d = getDb();
	const results = d.exec(
		"SELECT 1 FROM events WHERE pubkey = ? AND kind = ? AND created_at > ? LIMIT 1",
		[pubkey, kind, createdAt]
	);
	return results.length > 0 && results[0].values.length > 0;
}

// ── Temporary / keep ──────────────────────────────────────────────

export function isEventTemporary(eventId: string): boolean {
	const d = getDb();
	const results = d.exec("SELECT is_temporary FROM events WHERE id = ?", [eventId]);
	if (results.length === 0 || results[0].values.length === 0) return true;
	return (results[0].values[0][0] as number) === 1;
}

export function getTemporaryEventCount(): number {
	const d = getDb();
	const results = d.exec("SELECT COUNT(*) FROM events WHERE is_temporary = 1");
	return (results[0]?.values[0]?.[0] as number) ?? 0;
}

export function keepEvent(eventId: string): void {
	const d = getDb();
	d.run("UPDATE events SET is_temporary = 0 WHERE id = ?", [eventId]);
	markDirty();
}

export function keepEventsByPath(filePath: string): void {
	const d = getDb();
	d.run("UPDATE events SET is_temporary = 0 WHERE file_path = ?", [filePath]);
	markDirty();
}

export function markEventTemporary(eventId: string): void {
	const d = getDb();
	d.run("UPDATE events SET is_temporary = 1 WHERE id = ?", [eventId]);
	markDirty();
}

// ── Garbage collection ────────────────────────────────────────────

export function pruneEvents(olderThanSeconds: number): string[] {
	const d = getDb();
	const cutoff = Math.floor(Date.now() / 1000) - olderThanSeconds;
	const paths = d.exec(
		"SELECT materialized_path FROM events WHERE created_at < ? AND is_temporary = 1 AND is_materialized = 1 AND materialized_path IS NOT NULL",
		[cutoff]
	).flatMap(r => r.values.map(v => v[0] as string));
	d.run("DELETE FROM event_tags WHERE event_id IN (SELECT id FROM events WHERE created_at < ? AND is_temporary = 1)", [cutoff]);
	d.run("DELETE FROM events WHERE created_at < ? AND is_temporary = 1", [cutoff]);
	markDirty();
	return paths;
}

export function pruneAllTemporaryEvents(): string[] {
	const d = getDb();
	const paths = d.exec(
		"SELECT materialized_path FROM events WHERE is_temporary = 1 AND is_materialized = 1 AND materialized_path IS NOT NULL"
	).flatMap(r => r.values.map(v => v[0] as string));
	d.run("DELETE FROM event_tags WHERE event_id IN (SELECT id FROM events WHERE is_temporary = 1)");
	d.run("DELETE FROM events WHERE is_temporary = 1");
	markDirty();
	return paths;
}

// ── Profiles ──────────────────────────────────────────────────────

export function upsertProfile(event: Event): void {
	if (event.kind !== 0) return;
	const d = getDb();
	try {
		const data = JSON.parse(event.content);
		d.run(
			`INSERT OR REPLACE INTO profiles (pubkey, name, display_name, about, picture, nip05, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			[event.pubkey, data.name || null, data.display_name || null, data.about || null, data.picture || null, data.nip05 || null, event.created_at]
		);
		markDirty();
	} catch {}
}

export function getProfile(pubkey: string): ProfileData | null {
	const d = getDb();
	const results = d.exec("SELECT pubkey, name, display_name, about, picture, nip05, updated_at FROM profiles WHERE pubkey = ?", [pubkey]);
	if (results.length === 0 || results[0].values.length === 0) return null;
	return rowToProfile(results[0].values[0]);
}

function rowToProfile(row: any[]): ProfileData {
	return {
		pubkey: row[0] as string,
		name: (row[1] as string) || null,
		display_name: (row[2] as string) || null,
		about: (row[3] as string) || null,
		picture: (row[4] as string) || null,
		nip05: (row[5] as string) || null,
		updated_at: row[6] as number,
	};
}

// ── Relay metadata ────────────────────────────────────────────────

export function upsertRelayMeta(meta: Partial<RelayMeta> & { url: string }): void {
	const d = getDb();
	const now = Math.floor(Date.now() / 1000);
	const existing = d.exec("SELECT url FROM relay_meta WHERE url = ?", [meta.url]);

	if (existing.length > 0 && existing[0].values.length > 0) {
		const sets: string[] = [];
		const params: any[] = [];
		if (meta.last_connected_at !== undefined) { sets.push("last_connected_at = ?"); params.push(meta.last_connected_at); }
		if (meta.last_error !== undefined) { sets.push("last_error = ?"); params.push(meta.last_error); }
		if (meta.nip11_json !== undefined) { sets.push("nip11_json = ?"); params.push(meta.nip11_json); }
		sets.push("updated_at = ?");
		params.push(now);
		params.push(meta.url);
		d.run(`UPDATE relay_meta SET ${sets.join(", ")} WHERE url = ?`, params);
	} else {
		d.run(
			"INSERT OR REPLACE INTO relay_meta (url, last_connected_at, last_error, nip11_json, updated_at) VALUES (?, ?, ?, ?, ?)",
			[meta.url, meta.last_connected_at ?? null, meta.last_error ?? null, meta.nip11_json ?? null, now]
		);
	}
	markDirty();
}

export function getAllRelayMeta(): RelayMeta[] {
	const d = getDb();
	const results = d.exec("SELECT url, last_connected_at, last_error, nip11_json, updated_at FROM relay_meta");
	if (results.length === 0) return [];
	return results[0].values.map(rowToRelayMeta);
}

function rowToRelayMeta(row: any[]): RelayMeta {
	return {
		url: row[0] as string,
		last_connected_at: (row[1] as number) || null,
		last_error: (row[2] as string) || null,
		nip11_json: (row[3] as string) || null,
		updated_at: row[4] as number,
	};
}

// ── Sync metadata ─────────────────────────────────────────────────

export function getSyncMeta(key: string): string | null {
	const d = getDb();
	const results = d.exec("SELECT value FROM sync_meta WHERE key = ?", [key]);
	if (results.length === 0 || results[0].values.length === 0) return null;
	return results[0].values[0][0] as string;
}

export function setSyncMeta(key: string, value: string): void {
	const d = getDb();
	d.run(
		"INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?)",
		[key, value]
	);
	markDirty();
}

export function getUnpublishedEvents(): StoredEvent[] {
	const d = getDb();
	const results = d.exec(
		`SELECT id, pubkey, kind, content, created_at, sig, tags, file_path, source, seen_on, broadcast, is_materialized, is_temporary, feed_scope
		 FROM events
		 WHERE source = 'local' AND broadcast = 0 AND file_path IS NOT NULL
		 ORDER BY created_at ASC`
	);
	if (results.length === 0) return [];
	return results[0].values.map(rowToStoredEvent);
}

export function eventExists(eventId: string): boolean {
	const d = getDb();
	const results = d.exec("SELECT 1 FROM events WHERE id = ? LIMIT 1", [eventId]);
	return results.length > 0 && results[0].values.length > 0;
}

export function purgeEventsByPath(filePath: string): void {
	const d = getDb();
	d.run("DELETE FROM event_tags WHERE event_id IN (SELECT id FROM events WHERE file_path = ?)", [filePath]);
	d.run("DELETE FROM events WHERE file_path = ?", [filePath]);
	markDirty();
	emitStoreChange({
		type: "event-updated",
		eventId: `purged:${filePath}`,
		filePath,
	});
}

// ── Asset uploads (Blossom) ──────────────────────────────────────

export interface AssetUpload {
	vault_path: string;
	sha256: string;
	blossom_url: string;
	uploaded_at: number;
}

export function getAssetUpload(vaultPath: string): AssetUpload | null {
	const d = getDb();
	const results = d.exec(
		"SELECT vault_path, sha256, blossom_url, uploaded_at FROM asset_uploads WHERE vault_path = ?",
		[vaultPath]
	);
	if (results.length === 0 || results[0].values.length === 0) return null;
	return {
		vault_path: results[0].values[0][0] as string,
		sha256: results[0].values[0][1] as string,
		blossom_url: results[0].values[0][2] as string,
		uploaded_at: results[0].values[0][3] as number,
	};
}

export function saveAssetUpload(vaultPath: string, sha256: string, blossomUrl: string): void {
	const d = getDb();
	const now = Math.floor(Date.now() / 1000);
	d.run(
		"INSERT OR REPLACE INTO asset_uploads (vault_path, sha256, blossom_url, uploaded_at) VALUES (?, ?, ?, ?)",
		[vaultPath, sha256, blossomUrl, now]
	);
	markDirty();
}
