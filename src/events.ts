import type { EventTemplate } from "nostr-tools/pure";
import type { TFile, FrontMatterCache, MetadataCache } from "obsidian";
import type { EmanateSettings } from "./settings";
import { parseWikilinks, resolveWikilinks, emitTags } from "./wikilinks";
import { getLatestEvent } from "./store";

export interface NostrFrontmatter {
	title?: string;
	tags?: string[];
}

export interface TaggedEventLike {
	tags: string[][];
}

export function parseNostrFrontmatter(
	frontmatter: FrontMatterCache | undefined
): NostrFrontmatter {
	if (!frontmatter?.nostr) return {};
	const n = frontmatter.nostr as Record<string, unknown>;
	return {
		title: typeof n.title === "string" ? n.title : undefined,
		tags: Array.isArray(n.tags)
			? n.tags.filter((t: unknown) => typeof t === "string")
			: undefined,
	};
}

function extractInlineTags(content: string): string[] {
	const matches = content.matchAll(/(?:^|\s)#([a-zA-Z][\w-]*)/g);
	const tags = new Set<string>();
	for (const m of matches) {
		tags.add(m[1].toLowerCase());
	}
	return [...tags];
}

function extractObsidianTags(frontmatter: FrontMatterCache | undefined): string[] {
	if (!frontmatter) return [];
	const raw = frontmatter.tags;
	if (!raw) return [];
	if (typeof raw === "string") return [raw];
	if (Array.isArray(raw)) return raw.filter((t: unknown) => typeof t === "string");
	return [];
}

export function basenameFromPath(filePath: string): string {
	const leaf = filePath.split("/").pop() ?? filePath;
	return leaf.replace(/\.md$/i, "");
}

export function isTombstoneEvent(event: TaggedEventLike): boolean {
	return event.tags.some((tag) => tag[0] === "tombstone");
}

export function buildEventTemplate(
	content: string,
	frontmatter: FrontMatterCache | undefined,
	file: TFile,
	settings: EmanateSettings,
	previousEventId?: string | null,
	metadataCache?: MetadataCache,
	relayUrl?: string,
	isSnapshot?: boolean
): EventTemplate {
	const nostrFm = parseNostrFrontmatter(frontmatter);

	// Strip frontmatter from content but preserve wikilinks as-is
	let body = content;
	const fmMatch = body.match(/^---\n[\s\S]*?\n---\n?/);
	if (fmMatch) {
		body = body.slice(fmMatch[0].length);
	}
	body = body.trim();

	// Resolve wikilinks to emit as Nostr tags — but keep [[wikilinks]] in content
	let wikilinkTags: string[][] = [];
	if (metadataCache) {
		const parsed = parseWikilinks(body);
		if (parsed.length > 0) {
			const resolved = resolveWikilinks(
				parsed,
				metadataCache,
				file.path,
				getLatestEvent
			);
			wikilinkTags = emitTags(resolved);
		}
	}

	// Collect tags from all sources
	const nostrTags = nostrFm.tags ?? [];
	const obsidianTags = extractObsidianTags(frontmatter).map((t) =>
		t.replace(/^#/, "").toLowerCase()
	);
	const inlineTags = extractInlineTags(content);
	const allTags = [...new Set([...nostrTags, ...obsidianTags, ...inlineTags])];

	const tags: string[][] = [];

	// Subject tag for display in clients like Damus/Primal
	if (nostrFm.title) {
		tags.push(["subject", nostrFm.title]);
	} else {
		tags.push(["subject", file.basename]);
	}

	// Add hashtag tags
	for (const tag of allTags) {
		tags.push(["t", tag]);
	}

	// Client tag
	tags.push(["client", "emanate"]);

	// Snapshot tag — marks auto-snapshots vs manual publications
	if (isSnapshot) {
		tags.push(["snapshot"]);
	}

	// Event chain: link to previous version
	if (previousEventId) {
		tags.push(["e", previousEventId, relayUrl ?? "", "previous"]);
	}

	// File path tag for local indexing, title tag for relay querying
	tags.push(["file", file.path]);
	tags.push(["title", file.basename]);

	// Wikilink-derived tags (e-tags for resolved, t-tags for unresolved)
	tags.push(...wikilinkTags);

	return {
		kind: 1,
		tags,
		content: body,
		created_at: Math.floor(Date.now() / 1000),
	};
}

export function buildTombstoneTemplate(
	filePath: string,
	previousEventId?: string | null,
	relayUrlOrOptions:
		| string
		| {
			relayUrl?: string;
			movedToPath?: string | null;
		}
		= {}
): EventTemplate {
	const options =
		typeof relayUrlOrOptions === "string"
			? { relayUrl: relayUrlOrOptions }
			: relayUrlOrOptions;

	const title = basenameFromPath(filePath);
	const tags: string[][] = [
		["subject", title],
		["title", title],
		["client", "emanate"],
		["snapshot"],
		["tombstone"],
		["file", filePath],
	];

	if (options.movedToPath) {
		tags.push(["moved-to", options.movedToPath]);
	}

	if (previousEventId) {
		tags.push(["e", previousEventId, options.relayUrl ?? "", "previous"]);
	}

	return {
		kind: 1,
		tags,
		content: "",
		created_at: Math.floor(Date.now() / 1000),
	};
}
