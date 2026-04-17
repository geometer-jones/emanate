import { describe, it, expect } from "vitest";
import {
	parseWikilinks,
	transformContent,
	emitTags,
	type ResolvedWikilink,
} from "../wikilinks";

describe("wikilinks", () => {
	describe("parseWikilinks", () => {
		it("parses a simple wikilink", () => {
			const result = parseWikilinks("Hello [[target]] world");
			expect(result).toHaveLength(1);
			expect(result[0].target).toBe("target");
			expect(result[0].alias).toBeNull();
			expect(result[0].heading).toBeNull();
			expect(result[0].raw).toBe("[[target]]");
		});

		it("parses wikilink with alias", () => {
			const result = parseWikilinks("[[page|display text]]");
			expect(result).toHaveLength(1);
			expect(result[0].target).toBe("page");
			expect(result[0].alias).toBe("display text");
		});

		it("parses wikilink with heading", () => {
			const result = parseWikilinks("[[page#section]]");
			expect(result).toHaveLength(1);
			expect(result[0].target).toBe("page");
			expect(result[0].heading).toBe("section");
			expect(result[0].blockRef).toBeNull();
		});

		it("parses wikilink with block ref", () => {
			const result = parseWikilinks("[[page#^abc123]]");
			expect(result).toHaveLength(1);
			expect(result[0].target).toBe("page");
			expect(result[0].blockRef).toBe("abc123");
			expect(result[0].heading).toBeNull();
		});

		it("parses same-file heading ref", () => {
			const result = parseWikilinks("[[#introduction]]");
			expect(result).toHaveLength(1);
			expect(result[0].target).toBe("");
			expect(result[0].heading).toBe("introduction");
		});

		it("parses same-file block ref", () => {
			const result = parseWikilinks("[[#^def456]]");
			expect(result).toHaveLength(1);
			expect(result[0].target).toBe("");
			expect(result[0].blockRef).toBe("def456");
		});

		it("parses nested path wikilink", () => {
			const result = parseWikilinks("[[folder/subfolder/page]]");
			expect(result).toHaveLength(1);
			expect(result[0].target).toBe("folder/subfolder/page");
		});

		it("parses multiple wikilinks", () => {
			const result = parseWikilinks("[[a]] and [[b]] and [[c]]");
			expect(result).toHaveLength(3);
			expect(result.map((l) => l.target)).toEqual(["a", "b", "c"]);
		});

		it("returns empty array for no wikilinks", () => {
			expect(parseWikilinks("just text")).toEqual([]);
		});

		it("tracks correct start and end indices", () => {
			const result = parseWikilinks("prefix [[target]] suffix");
			expect(result[0].startIndex).toBe(7);
			expect(result[0].endIndex).toBe(17);
		});
	});

	describe("transformContent", () => {
		it("replaces resolved wikilinks with nostr links", () => {
			const content = "See [[my-note]] for details.";
			const resolved: ResolvedWikilink[] = [
				{
					raw: "[[my-note]]",
					target: "my-note",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 4,
					endIndex: 15,
					filePath: "my-note.md",
					eventId: "abc123event",
				},
			];
			const result = transformContent(content, resolved);
			expect(result).toBe("See [my-note](nostr:abc123event) for details.");
		});

		it("uses alias as display text", () => {
			const content = "Check [[page|custom text]].";
			const resolved: ResolvedWikilink[] = [
				{
					raw: "[[page|custom text]]",
					target: "page",
					alias: "custom text",
					heading: null,
					blockRef: null,
					startIndex: 6,
					endIndex: 26,
					filePath: "page.md",
					eventId: "evt1",
				},
			];
			const result = transformContent(content, resolved);
			expect(result).toBe("Check [custom text](nostr:evt1).");
		});

		it("leaves unresolved wikilinks untouched", () => {
			const content = "See [[unresolved]] here.";
			const resolved: ResolvedWikilink[] = [
				{
					raw: "[[unresolved]]",
					target: "unresolved",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 4,
					endIndex: 18,
					filePath: null,
					eventId: null,
				},
			];
			const result = transformContent(content, resolved);
			expect(result).toBe(content);
		});

		it("handles multiple resolved links", () => {
			const content = "[[a]] and [[b]]";
			const resolved: ResolvedWikilink[] = [
				{
					raw: "[[a]]",
					target: "a",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 0,
					endIndex: 5,
					filePath: "a.md",
					eventId: "evt-a",
				},
				{
					raw: "[[b]]",
					target: "b",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 10,
					endIndex: 15,
					filePath: "b.md",
					eventId: "evt-b",
				},
			];
			const result = transformContent(content, resolved);
			expect(result).toBe("[a](nostr:evt-a) and [b](nostr:evt-b)");
		});

		it("extracts display name from nested path", () => {
			const content = "[[folder/my-note]]";
			const resolved: ResolvedWikilink[] = [
				{
					raw: "[[folder/my-note]]",
					target: "folder/my-note",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 0,
					endIndex: 18,
					filePath: "folder/my-note.md",
					eventId: "evt1",
				},
			];
			const result = transformContent(content, resolved);
			expect(result).toBe("[my-note](nostr:evt1)");
		});
	});

	describe("emitTags", () => {
		it("emits e tags for resolved links", () => {
			const resolved: ResolvedWikilink[] = [
				{
					raw: "[[a]]",
					target: "a",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 0,
					endIndex: 5,
					filePath: "a.md",
					eventId: "evt1",
				},
			];
			expect(emitTags(resolved)).toEqual([["e", "evt1"]]);
		});

		it("emits no tags for unresolved links", () => {
			const resolved: ResolvedWikilink[] = [
				{
					raw: "[[sometopic]]",
					target: "sometopic",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 0,
					endIndex: 13,
					filePath: null,
					eventId: null,
				},
			];
			expect(emitTags(resolved)).toEqual([]);
		});

		it("deduplicates e tags", () => {
			const resolved: ResolvedWikilink[] = [
				{
					raw: "[[a]]",
					target: "a",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 0,
					endIndex: 5,
					filePath: "a.md",
					eventId: "same-id",
				},
				{
					raw: "[[a]]",
					target: "a",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 6,
					endIndex: 11,
					filePath: "a.md",
					eventId: "same-id",
				},
			];
			expect(emitTags(resolved)).toEqual([["e", "same-id"]]);
		});

		it("unresolved links emit no tags", () => {
			const resolved: ResolvedWikilink[] = [
				{
					raw: "[[topic]]",
					target: "topic",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 0,
					endIndex: 9,
					filePath: null,
					eventId: null,
				},
				{
					raw: "[[Topic]]",
					target: "Topic",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 10,
					endIndex: 19,
					filePath: null,
					eventId: null,
				},
			];
			expect(emitTags(resolved)).toEqual([]);
		});

		it("skips same-file refs (empty target)", () => {
			const resolved: ResolvedWikilink[] = [
				{
					raw: "[[#heading]]",
					target: "",
					alias: null,
					heading: "heading",
					blockRef: null,
					startIndex: 0,
					endIndex: 12,
					filePath: "current.md",
					eventId: "self-evt",
				},
			];
			expect(emitTags(resolved)).toEqual([]);
		});

		it("unresolved nested path emits no tag", () => {
			const resolved: ResolvedWikilink[] = [
				{
					raw: "[[folder/My Topic]]",
					target: "folder/My Topic",
					alias: null,
					heading: null,
					blockRef: null,
					startIndex: 0,
					endIndex: 19,
					filePath: null,
					eventId: null,
				},
			];
			expect(emitTags(resolved)).toEqual([]);
		});

		it("returns empty array for no links", () => {
			expect(emitTags([])).toEqual([]);
		});
	});
});
