import { describe, it, expect, vi } from "vitest";

vi.mock("obsidian", () => ({
	App: class {},
	Modal: class {},
	Notice: class { constructor() {} },
	PluginSettingTab: class {},
	Setting: class {},
}));

vi.mock("../store", () => ({
	getLatestEvent: () => null,
	initStore: async () => {},
	closeStore: () => {},
	saveEvent: () => {},
	markBroadcast: () => {},
	getEventCount: () => 0,
	getFileCount: () => 0,
	pruneEvents: () => [],
	getLatestPublishedEvent: () => null,
	isReplaced: () => false,
	isEventMaterialized: () => false,
	markMaterialized: () => {},
	getMaterializedPath: () => null,
	getFeedScope: () => null,
	getProfile: () => null,
}));

import { buildEventTemplate, parseNostrFrontmatter } from "../events";
import type { EmanateSettings } from "../settings";
import { DEFAULT_SETTINGS } from "../settings";

// buildEventTemplate needs a TFile-like object
const mockFile = (basename: string, path: string) => ({
	basename,
	path,
	extension: "md",
	name: basename + ".md",
	parent: { path: path.split("/").slice(0, -1).join("/") || "/" },
	vault: {},
	stat: { ctime: 0, mtime: 0, size: 0 },
});

describe("events", () => {
	describe("buildEventTemplate", () => {
		const settings: EmanateSettings = { ...DEFAULT_SETTINGS };

		it("strips frontmatter from content", () => {
			const content = "---\ntitle: test\ntags: [a]\n---\n\nBody text";
			const file = mockFile("test", "test.md");
			const result = buildEventTemplate(content, undefined, file as any, settings);
			expect(result.content).toBe("Body text");
		});

		it("uses file basename as subject when no nostr.title", () => {
			const content = "Hello world";
			const file = mockFile("my-note", "my-note.md");
			const result = buildEventTemplate(content, undefined, file as any, settings);

			const subjectTag = result.tags.find((t) => t[0] === "subject");
			expect(subjectTag).toEqual(["subject", "my-note"]);
		});

		it("uses nostr.title from frontmatter when present", () => {
			const content = "---\nnostr:\n  title: Custom Title\n---\nBody";
			const file = mockFile("my-note", "my-note.md");
			const fm = { nostr: { title: "Custom Title" } };
			const result = buildEventTemplate(content, fm as any, file as any, settings);

			const subjectTag = result.tags.find((t) => t[0] === "subject");
			expect(subjectTag).toEqual(["subject", "Custom Title"]);
		});

		it("includes client tag", () => {
			const content = "test";
			const file = mockFile("test", "test.md");
			const result = buildEventTemplate(content, undefined, file as any, settings);

			const clientTag = result.tags.find((t) => t[0] === "client");
			expect(clientTag).toEqual(["client", "emanate"]);
		});

		it("includes file path tag", () => {
			const content = "test";
			const file = mockFile("test", "notes/test.md");
			const result = buildEventTemplate(content, undefined, file as any, settings);

			const fileTag = result.tags.find((t) => t[0] === "file");
			expect(fileTag).toEqual(["file", "notes/test.md"]);
		});

		it("chains to previous event via e tag", () => {
			const content = "updated";
			const file = mockFile("note", "note.md");
			const result = buildEventTemplate(content, undefined, file as any, settings, "prev-event-id", undefined, "wss://relay.example.com");

			const eTag = result.tags.find((t) => t[0] === "e");
			expect(eTag).toEqual(["e", "prev-event-id", "wss://relay.example.com", "previous"]);
		});

		it("uses empty relay URL when none provided", () => {
			const content = "updated";
			const file = mockFile("note", "note.md");
			const result = buildEventTemplate(content, undefined, file as any, settings, "prev-event-id");

			const eTag = result.tags.find((t) => t[0] === "e");
			expect(eTag).toEqual(["e", "prev-event-id", "", "previous"]);
		});

		it("has no e tag when no previous event", () => {
			const content = "first";
			const file = mockFile("note", "note.md");
			const result = buildEventTemplate(content, undefined, file as any, settings);

			const eTag = result.tags.find((t) => t[0] === "e");
			expect(eTag).toBeUndefined();
		});

		it("extracts inline hashtags", () => {
			const content = "Check out #nostr and #privacy and #OpenSource";
			const file = mockFile("note", "note.md");
			const result = buildEventTemplate(content, undefined, file as any, settings);

			const tTags = result.tags.filter((t) => t[0] === "t").map((t) => t[1]);
			expect(tTags).toContain("nostr");
			expect(tTags).toContain("privacy");
			expect(tTags).toContain("opensource"); // lowercased
		});

		it("extracts tags from frontmatter.tags", () => {
			const content = "body";
			const file = mockFile("note", "note.md");
			const fm = { tags: ["nostr", "cryptography"] };
			const result = buildEventTemplate(content, fm as any, file as any, settings);

			const tTags = result.tags.filter((t) => t[0] === "t").map((t) => t[1]);
			expect(tTags).toContain("nostr");
			expect(tTags).toContain("cryptography");
		});

		it("extracts tags from nostr frontmatter.tags", () => {
			const content = "body";
			const file = mockFile("note", "note.md");
			const fm = { nostr: { tags: ["custom1"] } };
			const result = buildEventTemplate(content, fm as any, file as any, settings);

			const tTags = result.tags.filter((t) => t[0] === "t").map((t) => t[1]);
			expect(tTags).toContain("custom1");
		});

		it("deduplicates tags from all sources", () => {
			const content = "Check #nostr";
			const file = mockFile("note", "note.md");
			const fm = { tags: ["nostr"], nostr: { tags: ["nostr"] } };
			const result = buildEventTemplate(content, fm as any, file as any, settings);

			const tTags = result.tags.filter((t) => t[0] === "t").map((t) => t[1]);
			const nostrCount = tTags.filter((t) => t === "nostr").length;
			expect(nostrCount).toBe(1);
		});

		it("returns kind 1 by default", () => {
			const content = "test";
			const file = mockFile("test", "test.md");
			const result = buildEventTemplate(content, undefined, file as any, settings);
			expect(result.kind).toBe(1);
		});

		it("sets created_at to current time", () => {
			const content = "test";
			const file = mockFile("test", "test.md");
			const before = Math.floor(Date.now() / 1000);
			const result = buildEventTemplate(content, undefined, file as any, settings);
			const after = Math.floor(Date.now() / 1000);
			expect(result.created_at).toBeGreaterThanOrEqual(before);
			expect(result.created_at).toBeLessThanOrEqual(after);
		});

		it("preserves content exactly when no frontmatter", () => {
			const content = "Line 1\n\nLine 2\n- item";
			const file = mockFile("test", "test.md");
			const result = buildEventTemplate(content, undefined, file as any, settings);
			expect(result.content).toBe(content);
		});

		it("does not extract hashtags inside words", () => {
			const content = "use C# or F# for coding";
			const file = mockFile("test", "test.md");
			const result = buildEventTemplate(content, undefined, file as any, settings);

			const tTags = result.tags.filter((t) => t[0] === "t").map((t) => t[1]);
			// C# and F# shouldn't match because # is not preceded by whitespace
			expect(tTags).not.toContain("c");
			expect(tTags).not.toContain("f");
		});
	});
});
