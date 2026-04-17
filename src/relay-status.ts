import { testRelay, type RelayTestResult } from "./relay";
import { upsertRelayMeta, getAllRelayMeta } from "./store";
import type { EmanatePluginLike } from "./types";
import { getAllRelayUrls } from "./settings";
import { requestUrl } from "obsidian";

export type ConnectionStatus = "connected" | "error" | "untested";

export interface RelayStatus {
	url: string;
	status: ConnectionStatus;
	latencyMs: number | null;
	lastError: string | null;
	nip11: Record<string, any> | null;
}

let statusCache: Map<string, RelayStatus> = new Map();
let statusInterval: ReturnType<typeof setInterval> | null = null;

export function getRelayStatus(url: string): RelayStatus {
	return (
		statusCache.get(url) ?? {
			url,
			status: "untested",
			latencyMs: null,
			lastError: null,
			nip11: null,
		}
	);
}

export function getAllRelayStatuses(): Map<string, RelayStatus> {
	return new Map(statusCache);
}

export async function refreshRelayStatus(url: string): Promise<RelayStatus> {
	const result = await testRelay(url);
	const status: RelayStatus = {
		url,
		status: result.connected ? "connected" : "error",
		latencyMs: result.latencyMs,
		lastError: result.error,
		nip11: result.nip11,
	};
	statusCache.set(url, status);

	// Persist to SQLite
	upsertRelayMeta({
		url,
		last_connected_at: result.connected ? Math.floor(Date.now() / 1000) : undefined,
		last_error: result.error ?? undefined,
		nip11_json: result.nip11 ? JSON.stringify(result.nip11) : undefined,
	});

	return status;
}

export async function refreshAllRelayStatuses(plugin: EmanatePluginLike): Promise<void> {
	const relayUrls = getAllRelayUrls(plugin.settings);
	await Promise.allSettled(relayUrls.map((url) => refreshRelayStatus(url)));
}

export function startRelayStatusPolling(plugin: EmanatePluginLike, intervalMs = 60000): void {
	stopRelayStatusPolling();
	// Initial check
	refreshAllRelayStatuses(plugin);
	statusInterval = setInterval(() => {
		refreshAllRelayStatuses(plugin);
	}, intervalMs);
}

export function stopRelayStatusPolling(): void {
	if (statusInterval) {
		clearInterval(statusInterval);
		statusInterval = null;
	}
}

// ── Blossom server status ──────────────────────────────────────────

export interface BlossomStatus {
	url: string;
	status: ConnectionStatus;
	latencyMs: number | null;
	lastError: string | null;
}

let blossomCache: Map<string, BlossomStatus> = new Map();

export function getBlossomStatus(url: string): BlossomStatus {
	return (
		blossomCache.get(url) ?? {
			url,
			status: "untested",
			latencyMs: null,
			lastError: null,
		}
	);
}

export async function refreshBlossomStatus(url: string): Promise<BlossomStatus> {
	const start = Date.now();
	const base = url.replace(/\/$/, "");
	try {
		const res = await requestUrl({
			url: `${base}/`,
			method: "GET",
			headers: { Accept: "application/json" },
		});
		const latencyMs = Date.now() - start;
		const ok = res.status >= 200 && res.status < 300;
		const status: BlossomStatus = {
			url,
			status: ok ? "connected" : "error",
			latencyMs,
			lastError: ok ? null : `HTTP ${res.status}`,
		};
		blossomCache.set(url, status);
		return status;
	} catch (e: any) {
		const status: BlossomStatus = {
			url,
			status: "error",
			latencyMs: Date.now() - start,
			lastError: e.message ?? String(e),
		};
		blossomCache.set(url, status);
		return status;
	}
}
