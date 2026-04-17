import { describe, it, expect } from "vitest";
import { buildTombstoneTemplate, isTombstoneEvent, parseNostrFrontmatter } from "../events";

describe("events", () => {
	describe("parseNostrFrontmatter", () => {
		it("returns empty object for undefined frontmatter", () => {
			expect(parseNostrFrontmatter(undefined)).toEqual({});
		});

		it("returns empty object when nostr key is missing", () => {
			expect(parseNostrFrontmatter({ tags: ["hello"] })).toEqual({});
		});

		it("extracts title from nostr frontmatter", () => {
			const fm = {
				nostr: { title: "My Note" },
			};
			expect(parseNostrFrontmatter(fm)).toEqual({ title: "My Note" });
		});

		it("extracts tags from nostr frontmatter", () => {
			const fm = {
				nostr: { tags: ["nostr", "privacy"] },
			};
			expect(parseNostrFrontmatter(fm)).toEqual({ tags: ["nostr", "privacy"] });
		});

		it("extracts title and tags together", () => {
			const fm = {
				nostr: { title: "Hello", tags: ["a", "b"] },
			};
			expect(parseNostrFrontmatter(fm)).toEqual({ title: "Hello", tags: ["a", "b"] });
		});

		it("filters non-string tags", () => {
			const fm = {
				nostr: { tags: ["valid", 123, null, "also-valid"] },
			};
			expect(parseNostrFrontmatter(fm)).toEqual({ tags: ["valid", "also-valid"] });
		});

		it("ignores non-string title", () => {
			const fm = {
				nostr: { title: 42 },
			};
			expect(parseNostrFrontmatter(fm)).toEqual({});
		});
	});

	describe("tombstones", () => {
		it("builds a tombstone template with file and previous tags", () => {
			const template = buildTombstoneTemplate("notes/deleted.md", "prev-1", "wss://relay.example");
			expect(template.kind).toBe(1);
			expect(template.content).toBe("");
			expect(template.tags).toContainEqual(["tombstone"]);
			expect(template.tags).toContainEqual(["file", "notes/deleted.md"]);
			expect(template.tags).toContainEqual(["e", "prev-1", "wss://relay.example", "previous"]);
		});

		it("detects tombstone tags", () => {
			expect(isTombstoneEvent({ tags: [["tombstone"], ["file", "notes/deleted.md"]] })).toBe(true);
			expect(isTombstoneEvent({ tags: [["file", "notes/live.md"]] })).toBe(false);
		});
	});
});
