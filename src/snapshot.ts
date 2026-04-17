import { TFile, Notice } from "obsidian";
import type { EmanatePluginLike } from "./types";
import { buildEventTemplate, buildTombstoneTemplate } from "./events";
import { signEvent } from "./signer";
import { saveEvent, getLatestEvent, keepEventsByPath, dematerializePrevious, markBroadcast, flushStore } from "./store";
import { getOutboxRelays, getAllRelayUrls, parsePrivateKey } from "./settings";
import { publishToRelays } from "./relay";
import { parseWikilinks, resolveWikilinks } from "./wikilinks";
import { processAssets } from "./blossom";

let modifyListener: ((file: TFile) => void) | null = null;
let createListener: ((file: TFile) => void) | null = null;
let debounceTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
// Track files currently being snapshotted to prevent recursive loops
let snapshotInProgress: Set<string> = new Set();
const suppressedAutoSnapshots = new Set<string>();

function shouldSnapshot(file: TFile, plugin: EmanatePluginLike): boolean {
	if (file.extension !== "md") return false;
	if (file.path.startsWith(".obsidian/") || file.path.startsWith(".emanate/")) return false;
	if (!plugin.settings.autoSnapshot) return false;
	if (!parsePrivateKey(plugin.settings.privateKey)) return false;
	return true;
}

export function startAutoSnapshot(plugin: EmanatePluginLike): void {
	if (modifyListener) return;

	modifyListener = (file: TFile) => {
		if (!shouldSnapshot(file, plugin)) return;
		if (suppressedAutoSnapshots.delete(file.path)) return;

		const existing = debounceTimers.get(file.path);
		if (existing) clearTimeout(existing);

		const timer = setTimeout(() => {
			debounceTimers.delete(file.path);
			snapshotFile(file, plugin);
		}, plugin.settings.snapshotDelay);

		debounceTimers.set(file.path, timer);
	};

	createListener = (file: TFile) => {
		if (!shouldSnapshot(file, plugin)) return;
		if (suppressedAutoSnapshots.delete(file.path)) return;

		setTimeout(() => snapshotFileIfHasContent(file, plugin), 100);
	};

	plugin.app.vault.on("modify", modifyListener);
	plugin.app.vault.on("create", createListener);
}

export function stopAutoSnapshot(plugin: EmanatePluginLike): void {
	if (modifyListener) {
		plugin.app.vault.off("modify", modifyListener);
		modifyListener = null;
	}
	if (createListener) {
		plugin.app.vault.off("create", createListener);
		createListener = null;
	}
	for (const timer of debounceTimers.values()) {
		clearTimeout(timer);
	}
	debounceTimers.clear();
	suppressedAutoSnapshots.clear();
}

export function suppressNextAutoSnapshot(filePath: string): void {
	const existing = debounceTimers.get(filePath);
	if (existing) {
		clearTimeout(existing);
		debounceTimers.delete(filePath);
	}
	suppressedAutoSnapshots.add(filePath);
}

async function snapshotFileIfHasContent(file: TFile, plugin: EmanatePluginLike): Promise<void> {
	try {
		const content = await plugin.app.vault.read(file);
		let body = content;
		const fmMatch = body.match(/^---\n[\s\S]*?\n---\n?/);
		if (fmMatch) {
			body = body.slice(fmMatch[0].length);
		}
		if (!body.trim()) return;

		await snapshotFile(file, plugin);
	} catch {
		// File might not be readable yet
	}
}

async function snapshotFile(file: TFile, plugin: EmanatePluginLike): Promise<boolean> {
	// Prevent recursive snapshots (A links to B, B links to A)
	if (snapshotInProgress.has(file.path)) return false;

	try {
		snapshotInProgress.add(file.path);

		const content = await plugin.app.vault.read(file);
		const cache = plugin.app.metadataCache.getFileCache(file);
		const frontmatter = cache?.frontmatter;
		const previousEvent = getLatestEvent(file.path);
		const previousEventId = previousEvent?.id ?? null;

		// Only bootstrap linked targets after this note already has a chain.
		// On the first snapshot, dense circular note graphs can fan out across the
		// entire vault before anything gets saved locally.
		if (previousEventId) {
			await snapshotUnresolvedLinks(file, content, plugin);
		}

		// Upload embedded assets to Blossom and replace refs
		const processedContent = await processAssets(
			content, file.path, plugin.app.metadataCache,
			plugin.app.vault, plugin.settings.blossomServers, plugin.settings.privateKey
		);

		const relays = getAllRelayUrls(plugin.settings);
		const relayUrl = relays.length > 0 ? relays[0] : "";

		const template = buildEventTemplate(
			processedContent,
			frontmatter,
			file,
			plugin.settings,
			previousEventId,
			plugin.app.metadataCache,
			relayUrl,
			true // isSnapshot
		);

		const result = await signEvent(
			template,
			plugin.settings.privateKey
		);

		if (!result.ok) {
			console.warn("Emanate: auto-snapshot signing failed:", result.error);
			return false;
		}

		// Save locally
		saveEvent(result.event, { filePath: file.path, source: 'local' });

		// Dematerialize previous, mark as kept
		dematerializePrevious(result.event.id, file.path);
		keepEventsByPath(file.path);

		// Publish to relay
		const outboxRelays = getOutboxRelays(plugin.settings);
		if (outboxRelays.length > 0) {
			publishToRelays(result.event, outboxRelays)
				.then((results) => {
					const succeeded = results.filter((r) => r.success);
					if (succeeded.length > 0) {
						markBroadcast(result.event.id);
					}
				})
				.catch((e) => {
					console.warn("Emanate: auto-publish failed for", file.path, e);
				});
		}

		plugin.updateStatusBar();
		return true;
	} catch (e) {
		console.warn("Emanate: auto-snapshot failed", e);
		return false;
	} finally {
		snapshotInProgress.delete(file.path);
	}
}

export async function snapshotFileNow(file: TFile, plugin: EmanatePluginLike): Promise<boolean> {
	return snapshotFile(file, plugin);
}

/**
 * Snapshot a file that was just renamed/moved.
 * Emits a move tombstone for the old path, then snapshots the new path and
 * chains it to that move event so history can cross path changes.
 */
export async function snapshotRename(
	file: TFile,
	oldPath: string,
	plugin: EmanatePluginLike
): Promise<void> {
	if (snapshotInProgress.has(file.path)) return;

	try {
		if (!parsePrivateKey(plugin.settings.privateKey)) return;

		snapshotInProgress.add(file.path);

		const content = await plugin.app.vault.read(file);
		const cache = plugin.app.metadataCache.getFileCache(file);
		const frontmatter = cache?.frontmatter;

		// Pre-resolve any unresolved wikilinks
		await snapshotUnresolvedLinks(file, content, plugin);

		// Upload embedded assets to Blossom and replace refs
		const processedContent = await processAssets(
			content, file.path, plugin.app.metadataCache,
			plugin.app.vault, plugin.settings.blossomServers, plugin.settings.privateKey
		);

		const previousEvent = getLatestEvent(oldPath) ?? getLatestEvent(file.path);
		const previousEventId = previousEvent?.id ?? null;

		const relays = getAllRelayUrls(plugin.settings);
		const relayUrl = relays.length > 0 ? relays[0] : "";

		const moveTemplate = buildTombstoneTemplate(oldPath, previousEventId, {
			relayUrl,
			movedToPath: file.path,
		});
		const moveResult = await signEvent(
			moveTemplate,
			plugin.settings.privateKey
		);

		if (!moveResult.ok) {
			console.warn("Emanate: rename tombstone signing failed:", moveResult.error);
			return;
		}

		const template = buildEventTemplate(
			processedContent,
			frontmatter,
			file,
			plugin.settings,
			moveResult.event.id,
			plugin.app.metadataCache,
			relayUrl,
			true // isSnapshot
		);
		template.tags.push(["renamed-from", oldPath]);

		const renameResult = await signEvent(
			template,
			plugin.settings.privateKey
		);

		if (!renameResult.ok) {
			console.warn("Emanate: rename snapshot signing failed:", renameResult.error);
			return;
		}

		saveEvent(moveResult.event, {
			filePath: oldPath,
			source: "local",
			isMaterialized: false,
		});
		dematerializePrevious(moveResult.event.id, oldPath);
		keepEventsByPath(oldPath);

		saveEvent(renameResult.event, { filePath: file.path, source: "local" });
		dematerializePrevious(renameResult.event.id, file.path);
		keepEventsByPath(file.path);

		const outboxRelays = getOutboxRelays(plugin.settings);
		if (outboxRelays.length > 0) {
			publishToRelays(moveResult.event, outboxRelays)
				.then((results) => {
					if (results.filter(r => r.success).length > 0) {
						markBroadcast(moveResult.event.id);
					}
				})
				.catch(e => console.warn("Emanate: rename tombstone publish failed", e));
			publishToRelays(renameResult.event, outboxRelays)
				.then((results) => {
					if (results.filter(r => r.success).length > 0) {
						markBroadcast(renameResult.event.id);
					}
				})
				.catch(e => console.warn("Emanate: rename auto-publish failed", e));
		}

		plugin.updateStatusBar();
	} catch (e) {
		console.warn("Emanate: rename snapshot failed", e);
	} finally {
		snapshotInProgress.delete(file.path);
	}
}

/**
 * Find wikilinks that point to vault files with no published event,
 * and snapshot those files first so the links can be resolved.
 */
async function snapshotUnresolvedLinks(
	file: TFile,
	content: string,
	plugin: EmanatePluginLike
): Promise<void> {
	const parsed = parseWikilinks(content);
	if (parsed.length === 0) return;

	const resolved = resolveWikilinks(
		parsed,
		plugin.app.metadataCache,
		file.path,
		getLatestEvent
	);

	for (const link of resolved) {
		// Skip same-file refs and already-resolved links
		if (link.target === "" || link.eventId) continue;
		// Skip if no vault file found
		if (!link.filePath) continue;
		// Skip if already being snapshotted (cycle protection)
		if (snapshotInProgress.has(link.filePath)) continue;

		const targetFile = plugin.app.vault.getAbstractFileByPath(link.filePath);
		if (!(targetFile instanceof TFile)) continue;

		// Snapshot the unresolved target so it gets an eventId
		await snapshotFile(targetFile, plugin);
	}
}

/**
 * Boot scan: check every markdown file in the vault and snapshot any that
 * differ from their latest snapshot, or have never been snapshotted.
 * Compares actual content, not mtime — avoids spurious snapshots from
 * metadata-only changes.
 */
export async function bootScan(plugin: EmanatePluginLike): Promise<void> {
	if (!plugin.settings.autoSnapshot) return;
	if (!parsePrivateKey(plugin.settings.privateKey)) return;

	const files = plugin.app.vault.getMarkdownFiles();
	let snapshotted = 0;

	for (const file of files) {
		if (file.path.startsWith(".obsidian/") || file.path.startsWith(".emanate/")) continue;

		const latest = getLatestEvent(file.path);

		// No snapshot exists — need one
		if (!latest) {
			if (await snapshotFile(file, plugin)) {
				snapshotted++;
			}
			continue;
		}

		// Compare content: strip frontmatter from both sides
		const currentContent = await plugin.app.vault.read(file);
		let currentBody = currentContent;
		const fmMatch = currentBody.match(/^---\n[\s\S]*?\n---\n?/);
		if (fmMatch) currentBody = currentBody.slice(fmMatch[0].length);
		currentBody = currentBody.trim();

		if (currentBody !== latest.content.trim()) {
			if (await snapshotFile(file, plugin)) {
				snapshotted++;
			}
		}
	}

	if (snapshotted > 0) {
		console.log(`Emanate: boot scan snapshotted ${snapshotted} files`);
	}
}

/**
 * Export entire vault: snapshot every markdown file, regardless of whether
 * it has a previous snapshot. Used for initial vault export to relay.
 */
export async function exportFullVault(plugin: EmanatePluginLike): Promise<number> {
	if (!plugin.settings.privateKey) {
		new Notice("Export: No private key configured. Set it in Emanate settings.");
		return 0;
	}

	const files = plugin.app.vault.getMarkdownFiles();
	let exported = 0;

	for (const file of files) {
		if (file.path.startsWith(".obsidian/") || file.path.startsWith(".emanate/")) continue;

		try {
			if (await snapshotFile(file, plugin)) {
				exported++;
			}
		} catch (e) {
			console.warn("Emanate: export failed for", file.path, e);
		}
	}

	if (exported > 0) {
		await flushStore(plugin);
	}

	return exported;
}
