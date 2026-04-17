import { type Event } from "nostr-tools";
import type { EmanatePluginLike } from "./types";
import { getLatestEventsPerFile, saveEvent, markBroadcast } from "./store";
import { signEvent } from "./signer";
import { publishToRelays } from "./relay";
import { getOutboxRelays } from "./settings";
import { isTombstoneEvent } from "./events";

const CHECKPOINT_KIND = 1; // Regular event — all checkpoints persist permanently

let checkpointTimer: ReturnType<typeof setInterval> | null = null;
let checkpointInitialTimeout: ReturnType<typeof setTimeout> | null = null;

/**
 * Start daily checkpoint generation.
 * Creates a checkpoint event referencing all current chain tips.
 */
export function startCheckpointScheduler(plugin: EmanatePluginLike): void {
	stopCheckpointScheduler();

	const hours = plugin.settings.checkpointIntervalHours;
	if (hours <= 0) return;

	const intervalMs = hours * 60 * 60 * 1000;

	// Run first checkpoint after 1 minute (let the vault settle on load)
	checkpointInitialTimeout = setTimeout(() => {
		createCheckpoint(plugin).catch(e => {
			console.warn("Emanate: initial checkpoint failed", e);
		});
	}, 60_000);

	// Then on interval
	checkpointTimer = setInterval(() => {
		createCheckpoint(plugin).catch(e => {
			console.warn("Emanate: checkpoint failed", e);
		});
	}, intervalMs);
}

export function stopCheckpointScheduler(): void {
	if (checkpointInitialTimeout) {
		clearTimeout(checkpointInitialTimeout);
		checkpointInitialTimeout = null;
	}
	if (checkpointTimer) {
		clearInterval(checkpointTimer);
		checkpointTimer = null;
	}
}

/**
 * Create a checkpoint event.
 *
 * A checkpoint is a kind 30078 event that references the latest event
 * for every active file in the vault. This creates an externally-verifiable
 * snapshot of the entire chain state at this point in time.
 *
 * Tags:
 *   ["client", "emanate"]
 *   ["checkpoint"]
 *   ["e", chainTipEventId, "", "chain"]  (one per file)
 *   ["title", filename]                   (one per file, matching chain tip)
 *   ["file", filepath]                    (one per file, matching chain tip)
 *
 * Content: JSON summary { files: number, timestamp: ISO }
 */
export async function createCheckpoint(plugin: EmanatePluginLike): Promise<boolean> {
	if (!plugin.settings.privateKey) return false;

	const tips = getLatestEventsPerFile().filter((tip) => !isTombstoneEvent(tip));
	if (tips.length === 0) return false;

	const tags: string[][] = [
		["client", "emanate"],
		["checkpoint"],
	];

	// Reference each chain tip
	for (const tip of tips) {
		tags.push(["e", tip.id, "", "chain"]);
		// Carry over file and title tags for queryability
		const fileTag = tip.tags.find(t => t[0] === "file");
		const titleTag = tip.tags.find(t => t[0] === "title");
		if (fileTag) tags.push(["file", fileTag[1]]);
		if (titleTag) tags.push(["title", titleTag[1]]);
	}

	const content = JSON.stringify({
		files: tips.length,
		timestamp: new Date().toISOString(),
	});

	const template = {
		kind: CHECKPOINT_KIND,
		tags,
		content,
		created_at: Math.floor(Date.now() / 1000),
	};

	const result = await signEvent(
		template,
		plugin.settings.privateKey
	);

	if (!result.ok) {
		console.warn("Emanate: checkpoint signing failed:", result.error);
		return false;
	}

	// Save locally
	saveEvent(result.event, { filePath: null, source: 'local' });

	// Publish to relays
	const outboxRelays = getOutboxRelays(plugin.settings);
	if (outboxRelays.length > 0) {
		const results = await publishToRelays(result.event, outboxRelays);
		const succeeded = results.filter(r => r.success);
		if (succeeded.length > 0) {
			markBroadcast(result.event.id);
		}
	}

	console.log(`Emanate: checkpoint created with ${tips.length} chain tips`);
	return true;
}
