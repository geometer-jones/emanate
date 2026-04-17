import { describe, it, expect, vi } from "vitest";

vi.mock("obsidian", () => ({
	App: class {},
	Modal: class {},
	Notice: class { constructor() {} },
	PluginSettingTab: class {},
	Setting: class {},
}));
import { generateSecretKey } from "nostr-tools/pure";
import { bytesToHex } from "../settings";
import { signWithLocalKey } from "../signer";
import { type EventTemplate, validateEvent, verifyEvent } from "nostr-tools/pure";

describe("signer", () => {
	describe("signWithLocalKey", () => {
		it("signs an event template with a valid hex private key", () => {
			const sk = generateSecretKey();
			const privateKeyHex = bytesToHex(sk);

			const template: EventTemplate = {
				kind: 1,
				created_at: Math.floor(Date.now() / 1000),
				tags: [["t", "test"]],
				content: "Hello from Emanate tests",
			};

			const result = signWithLocalKey(template, privateKeyHex);
			expect(result.ok).toBe(true);
			if (!result.ok) throw new Error("expected ok");

			expect(result.event.id).toBeTruthy();
			expect(result.event.sig).toBeTruthy();
			expect(result.event.pubkey).toBeTruthy();
			expect(result.event.kind).toBe(1);
			expect(result.event.content).toBe("Hello from Emanate tests");
		});

		it("produces a valid, verifiable event", () => {
			const sk = generateSecretKey();
			const privateKeyHex = bytesToHex(sk);

			const template: EventTemplate = {
				kind: 1,
				created_at: 1700000000,
				tags: [],
				content: "verify me",
			};

			const result = signWithLocalKey(template, privateKeyHex);
			expect(result.ok).toBe(true);
			if (!result.ok) return;

			expect(validateEvent(result.event)).toBe(true);
			expect(verifyEvent(result.event)).toBe(true);
		});

		it("rejects an invalid private key", () => {
			const template: EventTemplate = {
				kind: 1,
				created_at: 1700000000,
				tags: [],
				content: "test",
			};

			const result = signWithLocalKey(template, "not-a-real-key");
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error).toContain("Invalid private key");
			}
		});

		it("rejects an empty private key", () => {
			const template: EventTemplate = {
				kind: 1,
				created_at: 1700000000,
				tags: [],
				content: "test",
			};

			const result = signWithLocalKey(template, "");
			expect(result.ok).toBe(false);
		});

		it("preserves all template fields in the signed event", () => {
			const sk = generateSecretKey();
			const privateKeyHex = bytesToHex(sk);

			const template: EventTemplate = {
				kind: 1,
				created_at: 1700000000,
				tags: [
					["title", "My Article"],
					["t", "nostr"],
					["e", "prev123"],
				],
				content: "# Hello\n\nArticle body",
			};

			const result = signWithLocalKey(template, privateKeyHex);
			expect(result.ok).toBe(true);
			if (!result.ok) return;

			expect(result.event.kind).toBe(1);
			expect(result.event.created_at).toBe(1700000000);
			expect(result.event.content).toBe("# Hello\n\nArticle body");
			expect(result.event.tags).toEqual([
				["title", "My Article"],
				["t", "nostr"],
				["e", "prev123"],
			]);
		});
});
	});
