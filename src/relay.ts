import { type Event } from "nostr-tools";
import { finalizeEvent } from "nostr-tools/pure";
import { requestUrl } from "obsidian";
import type { RelayConfig } from "./settings";
import { queryRelay, publishToRelaysDirect } from "./relay-query";

export interface PublishResult {
	relay: string;
	success: boolean;
	message?: string;
}

export async function publishToRelays(
	event: Event,
	relayUrls: string[]
): Promise<PublishResult[]> {
	if (relayUrls.length === 0) {
		return [{ relay: "*", success: false, message: "No relays configured" }];
	}

	return publishToRelaysDirect(event as any, relayUrls);
}

export interface RelayTestResult {
	url: string;
	connected: boolean;
	latencyMs: number | null;
	error: string | null;
	nip11: Record<string, any> | null;
}

export async function testRelay(url: string): Promise<RelayTestResult> {
	const start = Date.now();

	// Try NIP-11 fetch (use Obsidian requestUrl to bypass CORS)
	let nip11: Record<string, any> | null = null;
	try {
		const httpUrl = url.replace("wss://", "https://").replace("ws://", "http://");
		const resp = await requestUrl({
			url: httpUrl,
			headers: { Accept: "application/nostr+json" },
		});
		if (resp.status >= 200 && resp.status < 300) {
			nip11 = resp.json;
		}
	} catch {
		// NIP-11 not supported, that's fine
	}

	// Try WebSocket connection
	try {
		await queryRelay(url, [{ kinds: [0], limit: 1 }]);
		const latencyMs = Date.now() - start;
		return { url, connected: true, latencyMs, error: null, nip11 };
	} catch (e) {
		return {
			url,
			connected: false,
			latencyMs: null,
			error: (e as Error).message,
			nip11,
		};
	}
}

/**
 * Publish a NIP-65 kind 10002 relay list metadata event.
 * Tags: ["r", url] for read+write, ["r", url, "read"] for inbox-only, ["r", url, "write"] for outbox-only.
 */
export async function publishRelayList(
	relays: RelayConfig[],
	privateKey: Uint8Array,
	outboxUrls: string[]
): Promise<void> {
	const tags: string[][] = [];
	for (const relay of relays) {
		if (relay.inbox && relay.outbox) {
			tags.push(["r", relay.url]);
		} else if (relay.inbox) {
			tags.push(["r", relay.url, "read"]);
		} else if (relay.outbox) {
			tags.push(["r", relay.url, "write"]);
		}
		// Skip relays with neither checked
	}

	const template = {
		kind: 10002,
		tags,
		content: "",
		created_at: Math.floor(Date.now() / 1000),
	};

	const event = finalizeEvent(template, privateKey);
	await publishToRelays(event as Event, outboxUrls);
}
