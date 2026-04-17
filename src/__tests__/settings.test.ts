import { describe, it, expect, vi } from "vitest";

vi.mock("obsidian", () => ({
	App: class {},
	Modal: class {},
	Notice: class { constructor() {} },
	PluginSettingTab: class {},
	Setting: class {},
}));

vi.mock("nostr-tools/pure", () => ({
	generateSecretKey: () => new Uint8Array(32),
	getPublicKey: () => "mock-pubkey",
}));

vi.mock("nostr-tools/nip19", () => ({
	decode: () => ({ type: "nsec", data: new Uint8Array(32) }),
	npubEncode: () => "npub1mock",
	nsecEncode: () => "nsec1mock",
}));

import {
	getInboxRelays,
	getOutboxRelays,
	getAllRelayUrls,
	hexToBytes,
	bytesToHex,
	parsePrivateKey,
	normalizeRelayUrl,
	clampSyncIntervalMinutes,
	clampSnapshotDelay,
	MAX_SYNC_INTERVAL_MINUTES,
	MAX_SNAPSHOT_DELAY_SECONDS,
	MIN_SNAPSHOT_DELAY_SECONDS,
	DEFAULT_SETTINGS,
	type EmanateSettings,
} from "../settings";

describe("settings", () => {
	describe("limits", () => {
		it("uses the configured snapshot and sync maxima", () => {
			expect(MAX_SNAPSHOT_DELAY_SECONDS).toBe(60);
			expect(MAX_SYNC_INTERVAL_MINUTES).toBe(360);
		});
	});

		describe("relay helpers", () => {
		const settings: EmanateSettings = {
			...DEFAULT_SETTINGS,
			relays: [
				{ url: "wss://relay1.example.com", inbox: true, outbox: true },
				{ url: "wss://relay2.example.com", inbox: true, outbox: false },
				{ url: "wss://relay3.example.com", inbox: false, outbox: true },
				{ url: "", inbox: true, outbox: true },
			],
		};

		it("getInboxRelays returns only inbox relay URLs", () => {
			expect(getInboxRelays(settings)).toEqual([
				"wss://relay1.example.com",
				"wss://relay2.example.com",
			]);
		});

		it("getOutboxRelays returns only outbox relay URLs", () => {
			expect(getOutboxRelays(settings)).toEqual([
				"wss://relay1.example.com",
				"wss://relay3.example.com",
			]);
		});

		it("getAllRelayUrls returns all relay URLs with non-empty url", () => {
			expect(getAllRelayUrls(settings)).toEqual([
				"wss://relay1.example.com",
				"wss://relay2.example.com",
				"wss://relay3.example.com",
			]);
		});

		it("filters out empty URLs", () => {
			const emptySettings: EmanateSettings = {
				...DEFAULT_SETTINGS,
				relays: [
					{ url: "", inbox: true, outbox: true },
					{ url: "wss://good.com", inbox: true, outbox: true },
				],
			};
			expect(getInboxRelays(emptySettings)).toEqual(["wss://good.com"]);
		});

		it("returns empty array when no relays configured", () => {
			expect(getInboxRelays(DEFAULT_SETTINGS)).toEqual([]);
			expect(getOutboxRelays(DEFAULT_SETTINGS)).toEqual([]);
			expect(getAllRelayUrls(DEFAULT_SETTINGS)).toEqual([]);
		});

		it("normalizes http relay URLs to ws equivalents", () => {
			expect(normalizeRelayUrl("https://relay.example.com")).toBe(
				"wss://relay.example.com"
			);
			expect(normalizeRelayUrl("http://relay.example.com:8080/path")).toBe(
				"ws://relay.example.com:8080/path"
			);
		});

		it("normalizes, filters, and deduplicates inbox relays", () => {
			expect(
				getInboxRelays({
					...DEFAULT_SETTINGS,
					relays: [
						{ url: "wss://relay1.example.com", inbox: true, outbox: false },
						{ url: "  wss://relay1.example.com  ", inbox: true, outbox: false },
						{ url: "wss://relay2.example.com", inbox: true, outbox: false },
					],
				})
			).toEqual([
				"wss://relay1.example.com",
				"wss://relay2.example.com",
			]);
		});

		it("returns null for invalid relay URLs", () => {
			expect(normalizeRelayUrl("not-a-url")).toBeNull();
			expect(normalizeRelayUrl("   ")).toBeNull();
			expect(normalizeRelayUrl("ftp://relay.example.com")).toBeNull();
		});
		});

	describe("hexToBytes", () => {
		it("converts hex string to Uint8Array", () => {
			const bytes = hexToBytes("0123ff");
			expect(bytes).toEqual(new Uint8Array([0x01, 0x23, 0xff]));
		});

		it("handles empty string", () => {
			expect(hexToBytes("")).toEqual(new Uint8Array(0));
		});

		it("handles full 32-byte hex", () => {
			const hex = "0123456789abcdef".repeat(4);
			const bytes = hexToBytes(hex);
			expect(bytes.length).toBe(32);
		});
	});

	describe("bytesToHex", () => {
		it("converts Uint8Array to hex string", () => {
			expect(bytesToHex(new Uint8Array([0x01, 0x35, 0xff]))).toBe("0135ff");
		});

		it("handles empty array", () => {
			expect(bytesToHex(new Uint8Array(0))).toBe("");
		});
	});

	describe("parsePrivateKey", () => {
		it("parses valid 64-char hex key", () => {
			const hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
			const result = parsePrivateKey(hex);
			expect(result).not.toBeNull();
			expect(result!.length).toBe(32);
		});

		it("rejects invalid hex", () => {
			expect(parsePrivateKey("not-a-key")).toBeNull();
		});

		it("rejects too-short hex", () => {
			expect(parsePrivateKey("0123456789ab")).toBeNull();
		});

		it("rejects empty string", () => {
			expect(parsePrivateKey("")).toBeNull();
		});
	});

	describe("DEFAULT_SETTINGS", () => {
		it("has auto-sync disabled by default", () => {
			expect(DEFAULT_SETTINGS.autoSync).toBe(false);
		});

		it("has checkpoint interval defaulting to 24 hours", () => {
			expect(DEFAULT_SETTINGS.checkpointIntervalHours).toBe(24);
		});
	});

	describe("clampSyncIntervalMinutes", () => {
		it("caps values above the sync slider max", () => {
			expect(clampSyncIntervalMinutes(MAX_SYNC_INTERVAL_MINUTES + 60)).toBe(MAX_SYNC_INTERVAL_MINUTES);
		});

		it("floors values below zero to zero", () => {
			expect(clampSyncIntervalMinutes(-5)).toBe(0);
		});
	});

	describe("clampSnapshotDelay", () => {
		it("caps values above the snapshot slider max", () => {
			expect(clampSnapshotDelay((MAX_SNAPSHOT_DELAY_SECONDS + 60) * 1000)).toBe(
				MAX_SNAPSHOT_DELAY_SECONDS * 1000
			);
		});

		it("floors values below the snapshot slider min", () => {
			expect(clampSnapshotDelay(0)).toBe(MIN_SNAPSHOT_DELAY_SECONDS * 1000);
		});

		it("falls back to the default for non-finite values", () => {
			expect(clampSnapshotDelay(Number.NaN)).toBe(DEFAULT_SETTINGS.snapshotDelay);
		});
	});
});
