import { TFile, Notice } from "obsidian";
import { type Event } from "nostr-tools";
import type { EmanatePluginLike } from "./types";
import { type RawEvent, queryRelays } from "./relay-query";
import { publishToRelays } from "./relay";
import { isTombstoneEvent } from "./events";
import { suppressNextAutoSnapshot } from "./snapshot";
import { suppressNextDeleteTombstone } from "./delete-guard";
import {
	getSyncMeta,
	setSyncMeta,
	getUnpublishedEvents,
	eventExists,
	isEventMaterialized,
	saveEvent,
	markBroadcast,
	getLatestEvent,
	keepEvent,
	dematerializePrevious,
	markMaterialized,
	getLatestNonTombstoneEvent,
} from "./store";
import { getPubkeyFromSettings, getAllRelayUrls } from "./settings";

// ── Types ─────────────────────────────────────────────────────────

export interface SyncResult {
	pushed: number;
	pulled: number;
	conflicts: string[];
	skipped: number;
	errors: string[];
}

// ── Main sync entry point ─────────────────────────────────────────

export async function performSync(plugin: EmanatePluginLike): Promise<SyncResult> {
	const result: SyncResult = {
		pushed: 0,
		pulled: 0,
		conflicts: [],
		skipped: 0,
		errors: [],
	};

	const pubkey = getPubkeyFromSettings(plugin.settings);
	if (!pubkey) throw new Error("No keypair configured");

	const relayUrls = getAllRelayUrls(plugin.settings);
	if (relayUrls.length === 0) throw new Error("No relays configured");

	// ── Push phase ──────────────────────────────────────────────
	const unpublished = getUnpublishedEvents();
	for (const event of unpublished) {
		try {
			const pubResults = await publishToRelays(event as unknown as Event, relayUrls);
			const succeeded = pubResults.filter((r) => r.success);
			if (succeeded.length > 0) {
				markBroadcast(event.id);
				result.pushed++;
			} else {
				result.errors.push(`Push ${event.id.slice(0, 8)}: all relays failed`);
			}
		} catch (e) {
			result.errors.push(`Push ${event.id.slice(0, 8)}: ${(e as Error).message}`);
		}
	}

	// ── Pull phase ──────────────────────────────────────────────
	const lastSyncStr = getSyncMeta("last_sync_timestamp");
	const sinceValue = lastSyncStr ? parseInt(lastSyncStr, 10) : 0;

	let remoteEvents: RawEvent[];
	try {
		remoteEvents = await queryRelays(relayUrls, [
			{
				authors: [pubkey],
				kinds: [1],
				since: sinceValue,
			},
		]);
	} catch (e) {
		result.errors.push(`Pull query failed: ${(e as Error).message}`);
		return result;
	}

	remoteEvents = remoteEvents.filter((evt) =>
		evt.tags.some((tag) => tag[0] === "client" && tag[1] === "emanate")
	);

	if (remoteEvents.length === 0) {
		setSyncMeta("last_sync_timestamp", String(sinceValue));
		return result;
	}

	const newestRemoteTimestamp = remoteEvents.reduce(
		(max, evt) => Math.max(max, evt.created_at),
		sinceValue
	);

	// Group by file path, keep latest per path
	const byPath = new Map<string, RawEvent>();
	for (const evt of remoteEvents) {
		const fileTag = evt.tags.find((t) => t[0] === "file");
		if (!fileTag) continue;
		const path = fileTag[1];
		if (!path) continue;
		const existing = byPath.get(path);
		if (!existing || evt.created_at > existing.created_at) {
			byPath.set(path, evt);
		}
	}

	// Process each file path
	for (const [path, remoteTip] of byPath) {
		const remoteTipTombstone = isTombstoneEvent(remoteTip);
		const movedToPath = remoteTipTombstone ? getMovedToPath(remoteTip) : null;
		const moveTargetTip =
			movedToPath
				? (() => {
					const target = byPath.get(movedToPath) ?? null;
					return target && !isTombstoneEvent(target) ? target : null;
				})()
				: null;

		if (remoteTipTombstone && movedToPath) {
			const handledMove = await handleRemoteMove(
				plugin,
				result,
				path,
				remoteTip,
				movedToPath,
				moveTargetTip
			);
			if (handledMove) {
				continue;
			}
		}

		const knownRemoteTip = eventExists(remoteTip.id);
		const remoteTipMaterialized = knownRemoteTip && isEventMaterialized(remoteTip.id);
		const vaultFile = plugin.app.vault.getAbstractFileByPath(path);

		// Skip only when this exact event is already materialized into the vault.
		if (!remoteTipTombstone && remoteTipMaterialized && vaultFile instanceof TFile) {
			result.skipped++;
			continue;
		}

		// Save remote event to store if we haven't seen it before.
		if (!knownRemoteTip) {
			saveEvent(remoteTip as unknown as Event, { source: "ingested" });
		}

		// Get local latest event for this path
		const localLatest = getLatestEvent(path);
		const localLatestLive = getLatestNonTombstoneEvent(path);
		const localTipMatchesRemote = localLatest?.id === remoteTip.id;

		// If remote is not actually newer than local, skip vault write
		if (localLatest && !localTipMatchesRemote && remoteTip.created_at <= localLatest.created_at) {
			result.skipped++;
			continue;
		}

		if (remoteTipTombstone) {
			if (!vaultFile || !(vaultFile instanceof TFile)) {
				keepEvent(remoteTip.id);
				result.skipped++;
				continue;
			}

			try {
				const vaultContent = await plugin.app.vault.read(vaultFile);
				const vaultBody = stripFrontmatter(vaultContent).trim();
				const expectedBody = localLatestLive?.content.trim() ?? "";

				if (vaultBody === expectedBody) {
					suppressNextDeleteTombstone(path);
					await plugin.app.vault.delete(vaultFile);
					dematerializePrevious(remoteTip.id, path);
					keepEvent(remoteTip.id);
					result.pulled++;
				} else {
					const conflictPath = path.replace(/\.md$/, ".delete-conflict.md");
					try {
						await plugin.app.vault.create(
							conflictPath,
							buildDeleteConflictContent(remoteTip, path, vaultBody)
						);
					} catch {
						const existing = plugin.app.vault.getAbstractFileByPath(conflictPath);
						if (existing instanceof TFile) {
							await plugin.app.vault.modify(
								existing,
								buildDeleteConflictContent(remoteTip, path, vaultBody)
							);
						}
					}
					keepEvent(remoteTip.id);
					result.conflicts.push(path);
				}
			} catch (e) {
				result.errors.push(`Delete ${path}: ${(e as Error).message}`);
			}
			continue;
		}

		if (!vaultFile || !(vaultFile instanceof TFile)) {
			// File doesn't exist locally — create from remote
			try {
				await ensureParentFolders(plugin, path);
				suppressNextAutoSnapshot(path);
				await plugin.app.vault.create(path, remoteTip.content);
				dematerializePrevious(remoteTip.id, path);
				markMaterialized(remoteTip.id, path);
				keepEvent(remoteTip.id);
				result.pulled++;
			} catch (e) {
				result.errors.push(`Create ${path}: ${(e as Error).message}`);
			}
			continue;
		}

		// File exists — check for conflict
		try {
			const vaultContent = await plugin.app.vault.read(vaultFile);
			const vaultBody = stripFrontmatter(vaultContent).trim();
			const localContent = localLatest ? localLatest.content.trim() : "";

			if (vaultBody === localContent) {
				// Vault unchanged since last snapshot — safe to overwrite
				suppressNextAutoSnapshot(path);
				await plugin.app.vault.modify(vaultFile, remoteTip.content);
				dematerializePrevious(remoteTip.id, path);
				markMaterialized(remoteTip.id, path);
				keepEvent(remoteTip.id);
				result.pulled++;
			} else {
				// CONFLICT: vault has local edits AND remote has changes
				const conflictPath = path.replace(/\.md$/, ".sync-conflict.md");
				try {
					await plugin.app.vault.create(
						conflictPath,
						buildConflictContent(remoteTip, path)
					);
				} catch {
					// Conflict file may already exist — overwrite
					const existing = plugin.app.vault.getAbstractFileByPath(conflictPath);
					if (existing) {
						await plugin.app.vault.modify(existing, buildConflictContent(remoteTip, path));
					}
				}
				keepEvent(remoteTip.id);
				result.conflicts.push(path);
			}
		} catch (e) {
			result.errors.push(`Pull ${path}: ${(e as Error).message}`);
		}
	}

	// Update sync timestamp
	setSyncMeta("last_sync_timestamp", String(newestRemoteTimestamp));

	return result;
}

// ── Scheduler ─────────────────────────────────────────────────────

let syncTimer: ReturnType<typeof setInterval> | null = null;

export function startSyncScheduler(plugin: EmanatePluginLike): void {
	stopSyncScheduler();
	const minutes = plugin.settings.syncIntervalMinutes;
	if (minutes <= 0) return;
	const intervalMs = minutes * 60 * 1000;

	// First sync after 2 minutes (let bootScan settle)
	setTimeout(() => {
		performSync(plugin)
			.then((result) => {
				if (result.pushed > 0 || result.pulled > 0 || result.conflicts.length > 0) {
					console.log(
						`Emanate: auto-sync pushed=${result.pushed} pulled=${result.pulled} conflicts=${result.conflicts.length}`
					);
				}
			})
			.catch((e) => console.warn("Emanate: auto-sync failed", e));
	}, 120_000);

	syncTimer = setInterval(() => {
		performSync(plugin)
			.then((result) => {
				if (result.pushed > 0 || result.pulled > 0 || result.conflicts.length > 0) {
					console.log(
						`Emanate: auto-sync pushed=${result.pushed} pulled=${result.pulled} conflicts=${result.conflicts.length}`
					);
				}
			})
			.catch((e) => console.warn("Emanate: auto-sync failed", e));
	}, intervalMs);
}

export function stopSyncScheduler(): void {
	if (syncTimer) {
		clearInterval(syncTimer);
		syncTimer = null;
	}
}

export function syncOnStartup(plugin: EmanatePluginLike): void {
	// Delay 30s to let bootScan finish and vault settle
	setTimeout(() => {
		performSync(plugin)
			.then((result) => {
				if (result.pulled > 0 || result.conflicts.length > 0) {
					new Notice(
						`Sync: ${result.pulled} updated, ${result.conflicts.length} conflicts`
					);
				}
			})
			.catch((e) => console.warn("Emanate: startup sync failed", e));
	}, 30_000);
}

// ── Helpers ───────────────────────────────────────────────────────

function stripFrontmatter(content: string): string {
	const fmMatch = content.match(/^---\n[\s\S]*?\n---\n?/);
	if (fmMatch) return content.slice(fmMatch[0].length);
	return content;
}

function getMovedToPath(event: RawEvent): string | null {
	const movedTag = event.tags.find((tag) => tag[0] === "moved-to");
	return movedTag?.[1] ?? null;
}

async function upsertVaultFile(
	plugin: EmanatePluginLike,
	filePath: string,
	content: string
): Promise<void> {
	try {
		await plugin.app.vault.create(filePath, content);
	} catch {
		const existing = plugin.app.vault.getAbstractFileByPath(filePath);
		if (existing instanceof TFile) {
			await plugin.app.vault.modify(existing, content);
			return;
		}
		throw new Error(`Unable to upsert ${filePath}`);
	}
}

async function handleRemoteMove(
	plugin: EmanatePluginLike,
	result: SyncResult,
	oldPath: string,
	moveTombstone: RawEvent,
	newPath: string,
	targetTip: RawEvent | null
): Promise<boolean> {
	const oldVaultFile = plugin.app.vault.getAbstractFileByPath(oldPath);
	const newVaultFile = plugin.app.vault.getAbstractFileByPath(newPath);

	if (!(oldVaultFile instanceof TFile) && !(newVaultFile instanceof TFile) && !targetTip) {
		return false;
	}

	if (!eventExists(moveTombstone.id)) {
		saveEvent(moveTombstone as unknown as Event, { source: "ingested" });
	}
	if (targetTip && !eventExists(targetTip.id)) {
		saveEvent(targetTip as unknown as Event, { source: "ingested" });
	}

	try {
		if (oldVaultFile instanceof TFile) {
			const oldBody = stripFrontmatter(await plugin.app.vault.read(oldVaultFile)).trim();
			const expectedOldBody = getLatestNonTombstoneEvent(oldPath)?.content.trim() ?? "";
			if (oldBody !== expectedOldBody) {
				const conflictPath = oldPath.replace(/\.md$/, ".delete-conflict.md");
				await upsertVaultFile(
					plugin,
					conflictPath,
					buildDeleteConflictContent(moveTombstone, oldPath, oldBody)
				);
				keepEvent(moveTombstone.id);
				if (targetTip) keepEvent(targetTip.id);
				result.conflicts.push(oldPath);
				return true;
			}
		}

		let changed = false;

		if (targetTip) {
			const localNewLatest = getLatestEvent(newPath);
			const shouldApplyTarget =
				!localNewLatest ||
				localNewLatest.id === targetTip.id ||
				targetTip.created_at > localNewLatest.created_at ||
				!(newVaultFile instanceof TFile);

			if (shouldApplyTarget) {
				if (!(newVaultFile instanceof TFile)) {
					await ensureParentFolders(plugin, newPath);
					suppressNextAutoSnapshot(newPath);
					await plugin.app.vault.create(newPath, targetTip.content);
					changed = true;
				} else {
					const newBody = stripFrontmatter(await plugin.app.vault.read(newVaultFile)).trim();
					const localNewBody = localNewLatest?.content.trim() ?? "";
					if (newBody !== targetTip.content.trim() && newBody !== localNewBody) {
						const conflictPath = newPath.replace(/\.md$/, ".sync-conflict.md");
						await upsertVaultFile(
							plugin,
							conflictPath,
							buildConflictContent(targetTip, newPath)
						);
						keepEvent(moveTombstone.id);
						keepEvent(targetTip.id);
						result.conflicts.push(newPath);
						return true;
					}

					if (newBody !== targetTip.content.trim()) {
						suppressNextAutoSnapshot(newPath);
						await plugin.app.vault.modify(newVaultFile, targetTip.content);
						changed = true;
					}
				}

				dematerializePrevious(targetTip.id, newPath);
				markMaterialized(targetTip.id, newPath);
			}

			keepEvent(targetTip.id);
		}

		if (oldVaultFile instanceof TFile) {
			suppressNextDeleteTombstone(oldPath);
			await plugin.app.vault.delete(oldVaultFile);
			changed = true;
		}

		dematerializePrevious(moveTombstone.id, oldPath);
		keepEvent(moveTombstone.id);

		if (changed) {
			result.pulled++;
		} else {
			result.skipped++;
		}
		return true;
	} catch (e) {
		result.errors.push(`Move ${oldPath} -> ${newPath}: ${(e as Error).message}`);
		return true;
	}
}

async function ensureParentFolders(
	plugin: EmanatePluginLike,
	filePath: string
): Promise<void> {
	const lastSlash = filePath.lastIndexOf("/");
	if (lastSlash <= 0) return;
	const dir = filePath.substring(0, lastSlash);
	const parts = dir.split("/");
	let current = "";
	for (const part of parts) {
		current = current ? `${current}/${part}` : part;
		if (!plugin.app.vault.getAbstractFileByPath(current)) {
			try {
				await plugin.app.vault.createFolder(current);
			} catch {
				// Folder may have been created concurrently
			}
		}
	}
}

function buildConflictContent(remoteEvent: RawEvent, localPath: string): string {
	return [
		"---",
		"nostr:",
		`  conflictEventId: "${remoteEvent.id}"`,
		`  conflictTimestamp: "${new Date(remoteEvent.created_at * 1000).toISOString()}"`,
		`  localFilePath: "${localPath}"`,
		"---",
		"",
		remoteEvent.content,
		"",
	].join("\n");
}

function buildDeleteConflictContent(
	remoteEvent: RawEvent,
	localPath: string,
	localBody: string
): string {
	return [
		"---",
		"nostr:",
		`  conflictType: "delete"`,
		`  conflictEventId: "${remoteEvent.id}"`,
		`  conflictTimestamp: "${new Date(remoteEvent.created_at * 1000).toISOString()}"`,
		`  localFilePath: "${localPath}"`,
		"---",
		"",
		"# Remote delete conflict",
		"",
		`A tombstone arrived for \`${localPath}\`, but the local file has unsynced edits.`,
		"",
		"## Local body",
		"",
		localBody,
		"",
	].join("\n");
}
