/**
 * Direct WebSocket relay communication — no nostr-tools dependency.
 *
 * Follows the Synchrono City pattern: manual REQ/EVENT/EOSE/CLOSE/OK protocol,
 * 10-second timeout, strict event validation, NOTICE handling.
 */

const QUERY_TIMEOUT_MS = 10_000;
const PUBLISH_TIMEOUT_MS = 10_000;

type RawEvent = {
	id: string;
	pubkey: string;
	created_at: number;
	kind: number;
	tags: string[][];
	content: string;
	sig: string;
};

function isValidEvent(value: unknown): value is RawEvent {
	if (!value || typeof value !== "object") return false;
	const r = value as Partial<RawEvent>;
	return (
		typeof r.id === "string" &&
		typeof r.pubkey === "string" &&
		typeof r.created_at === "number" &&
		typeof r.kind === "number" &&
		Array.isArray(r.tags) &&
		typeof r.content === "string" &&
		typeof r.sig === "string"
	);
}

function makeSubId(): string {
	return `eq-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// ── One-shot queries ─────────────────────────────────────────────

/**
 * Query a single relay with the given filters.
 * Returns all events received before EOSE.
 */
export async function queryRelay<T extends Record<string, unknown>>(
	relayUrl: string,
	filters: T[]
): Promise<RawEvent[]> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const events: RawEvent[] = [];
		const subId = makeSubId();
		let lastNotice = "";

		const timeout = setTimeout(() => fail(new Error(lastNotice || `Query timed out for ${relayUrl}`)), QUERY_TIMEOUT_MS);

		const succeed = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			try { socket.close(); } catch { /* ignore */ }
			resolve(events);
		};

		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			try { socket.close(); } catch { /* ignore */ }
			reject(error);
		};

		const socket = new WebSocket(relayUrl);

		socket.addEventListener("open", () => {
			socket.send(JSON.stringify(["REQ", subId, ...filters]));
		});

		socket.addEventListener("message", (msg) => {
			try {
				const payload = JSON.parse(String(msg.data));
				if (!Array.isArray(payload) || payload.length < 2) return;

				// Track relay notices for better error messages
				if (payload[0] === "NOTICE" && typeof payload[1] === "string") {
					lastNotice = payload[1];
					return;
				}

				if (payload[0] === "EVENT" && payload[1] === subId && isValidEvent(payload[2])) {
					events.push(payload[2]);
					return;
				}

				if (payload[0] === "EOSE" && payload[1] === subId) {
					socket.send(JSON.stringify(["CLOSE", subId]));
					succeed();
				}
			} catch (error) {
				fail(error instanceof Error ? error : new Error("Message parse error"));
			}
		});

		socket.addEventListener("error", () => {
			fail(new Error(lastNotice || `Connection failed: ${relayUrl}`));
		});

		socket.addEventListener("close", () => {
			if (!settled) {
				fail(new Error(lastNotice || `Connection closed before EOSE: ${relayUrl}`));
			}
		});
	});
}

/**
 * Query multiple relays concurrently, deduplicate events by ID.
 * Returns all unique events across all relays.
 */
export async function queryRelays(
	relayUrls: string[],
	filters: Record<string, unknown>[],
	options?: { concurrency?: number }
): Promise<RawEvent[]> {
	const concurrency = options?.concurrency ?? 4;
	const results = await pMap(relayUrls, (url) => queryRelay(url, filters).catch(() => [] as RawEvent[]), concurrency);

	// Deduplicate by event ID, keep first seen
	const seen = new Set<string>();
	const unique: RawEvent[] = [];
	for (const event of results.flat()) {
		if (!seen.has(event.id)) {
			seen.add(event.id);
			unique.push(event);
		}
	}

	return unique;
}

// ── Live subscriptions ───────────────────────────────────────────

export interface SubscriptionHandle {
	close: () => void;
}

/**
 * Subscribe to multiple relays with live event streaming.
 * After EOSE, continues listening for new events until close() is called.
 */
export function subscribeRelays(
	relayUrls: string[],
	filters: Record<string, unknown>[],
	callbacks: {
		onevent: (event: RawEvent) => void;
		oneose?: () => void;
	}
): SubscriptionHandle {
	const subId = makeSubId();
	const sockets: WebSocket[] = [];
	const eoseReceived = new Set<string>();
	const seenEvents = new Set<string>();
	let closed = false;

	for (const url of relayUrls) {
		try {
			const socket = new WebSocket(url);
			sockets.push(socket);

			socket.addEventListener("open", () => {
				if (!closed) {
					socket.send(JSON.stringify(["REQ", subId, ...filters]));
				}
			});

			socket.addEventListener("message", (msg) => {
				try {
					const payload = JSON.parse(String(msg.data));
					if (!Array.isArray(payload) || payload.length < 2) return;

					if (payload[0] === "EVENT" && payload[1] === subId && isValidEvent(payload[2])) {
						const evt = payload[2] as RawEvent;
						if (!seenEvents.has(evt.id)) {
							seenEvents.add(evt.id);
							callbacks.onevent(evt);
						}
						return;
					}

					if (payload[0] === "EOSE" && payload[1] === subId) {
						eoseReceived.add(url);
						// Notify once all relays have sent EOSE
						if (eoseReceived.size === sockets.length && callbacks.oneose) {
							callbacks.oneose();
						}
					}
				} catch {
					// Ignore parse errors on individual messages
				}
			});

			socket.addEventListener("error", () => {
				// Silent — individual relay failures don't kill the subscription
			});
		} catch {
			// Skip relays that fail to connect
		}
	}

	return {
		close: () => {
			closed = true;
			for (const socket of sockets) {
				try {
					socket.send(JSON.stringify(["CLOSE", subId]));
					socket.close();
				} catch {
					// Ignore close errors
				}
			}
		},
	};
}

// ── Publishing ───────────────────────────────────────────────────

/**
 * Publish a signed event to a single relay via direct WebSocket.
 * Follows the EVENT/OK protocol: sends ["EVENT", event], waits for ["OK", id, true/false, message].
 */
export async function publishToRelay(
	relayUrl: string,
	event: RawEvent
): Promise<void> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let lastNotice = "";

		const timeout = setTimeout(() => {
			if (!settled) {
				settled = true;
				try { socket.close(); } catch {}
				reject(new Error(lastNotice || `Publish timed out for ${relayUrl}`));
			}
		}, PUBLISH_TIMEOUT_MS);

		const socket = new WebSocket(relayUrl);

		socket.addEventListener("open", () => {
			socket.send(JSON.stringify(["EVENT", event]));
		});

		socket.addEventListener("message", (msg) => {
			try {
				const payload = JSON.parse(String(msg.data));
				if (!Array.isArray(payload) || payload.length < 1) return;

				if (payload[0] === "NOTICE" && typeof payload[1] === "string") {
					lastNotice = payload[1];
					return;
				}

				if (payload[0] === "OK" && payload[1] === event.id) {
					if (!settled) {
						settled = true;
						clearTimeout(timeout);
						try { socket.close(); } catch {}
						if (payload[2] === true) {
							resolve();
						} else {
							reject(new Error(typeof payload[3] === "string" ? payload[3] : "Relay rejected the event"));
						}
					}
				}
			} catch {
				// Ignore malformed messages
			}
		});

		socket.addEventListener("error", () => {
			if (!settled) {
				settled = true;
				clearTimeout(timeout);
				reject(new Error(`Connection failed: ${relayUrl}`));
			}
		});

		socket.addEventListener("close", () => {
			if (!settled) {
				settled = true;
				clearTimeout(timeout);
				reject(new Error(lastNotice || `Connection closed before OK: ${relayUrl}`));
			}
		});
	});
}

/**
 * Publish a signed event to multiple relays via direct WebSocket.
 * Returns per-relay results.
 */
export async function publishToRelaysDirect(
	event: RawEvent,
	relayUrls: string[]
): Promise<{ relay: string; success: boolean; message?: string }[]> {
	if (relayUrls.length === 0) {
		return [{ relay: "*", success: false, message: "No relays configured" }];
	}

	const results = await Promise.allSettled(
		relayUrls.map((url) => publishToRelay(url, event))
	);

	return relayUrls.map((url, i) => {
		const result = results[i];
		if (result.status === "fulfilled") {
			return { relay: url, success: true };
		}
		return {
			relay: url,
			success: false,
			message: result.reason?.message ?? "Unknown error",
		};
	});
}

// ── Utilities ────────────────────────────────────────────────────

/** Map with limited concurrency. */
async function pMap<T, R>(items: T[], fn: (item: T) => Promise<R>, concurrency: number): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;

	async function run(): Promise<void> {
		while (next < items.length) {
			const i = next++;
			results[i] = await fn(items[i]);
		}
	}

	const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => run());
	await Promise.all(workers);
	return results;
}
