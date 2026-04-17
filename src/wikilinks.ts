import type { MetadataCache } from "obsidian";

// ── Types ────────────────────────────────────────────────────────────

/** A raw wikilink extracted from markdown content. */
export interface ParsedWikilink {
	/** Full original match text, e.g. "[[page|alias]]" */
	raw: string;
	/** Link target without alias/heading/block, e.g. "folder/page" or "" for same-file refs */
	target: string;
	/** Display alias if present (part after |) */
	alias: string | null;
	/** Heading reference if present */
	heading: string | null;
	/** Block reference if present (without ^) */
	blockRef: string | null;
	/** Character offset where the match starts */
	startIndex: number;
	/** Character offset where the match ends */
	endIndex: number;
}

/** A wikilink resolved (or not) against the vault and store. */
export interface ResolvedWikilink extends ParsedWikilink {
	/** Vault file path if target was found, e.g. "notes/page.md" */
	filePath: string | null;
	/** Nostr event ID if the file has been published previously */
	eventId: string | null;
}

export interface WikilinkResult {
	/** Content with resolved wikilinks transformed to markdown links */
	content: string;
	/** Nostr tags: ["e", eventId] for resolved, ["t", topic] for unresolved */
	tags: string[][];
}

// ── Regex ────────────────────────────────────────────────────────────

// Covers: [[page]], [[folder/page]], [[page|alias]], [[page#heading]],
// [[page#^block]], [[#heading]], [[#^block]], and combinations.
const WIKILINK_REGEX =
	/\[\[([^|\]#]+)?(?:#(\^[a-zA-Z0-9_-]+|[^\]|]+))?(?:\|([^\]]+))?\]\]/g;

// ── Parse ────────────────────────────────────────────────────────────

export function parseWikilinks(content: string): ParsedWikilink[] {
	const links: ParsedWikilink[] = [];
	const regex = new RegExp(WIKILINK_REGEX.source, "g");
	for (const match of content.matchAll(regex)) {
		const target = (match[1] ?? "").trim();
		let heading: string | null = null;
		let blockRef: string | null = null;
		if (match[2]) {
			if (match[2].startsWith("^")) {
				blockRef = match[2].slice(1);
			} else {
				heading = match[2];
			}
		}
		links.push({
			raw: match[0],
			target,
			alias: match[3]?.trim() ?? null,
			heading,
			blockRef,
			startIndex: match.index!,
			endIndex: match.index! + match[0].length,
		});
	}
	return links;
}

// ── Resolve ──────────────────────────────────────────────────────────

type GetLatestEvent = (filePath: string) => { id: string } | null;

export function resolveWikilinks(
	links: ParsedWikilink[],
	metadataCache: MetadataCache,
	sourcePath: string,
	getLatestEvent: GetLatestEvent
): ResolvedWikilink[] {
	return links.map((link) => {
		let filePath: string | null = null;
		let eventId: string | null = null;

		if (link.target === "") {
			// Same-file heading/block reference like [[#heading]] or [[#^block]]
			filePath = sourcePath;
		} else {
			const resolved = metadataCache.getFirstLinkpathDest(
				link.target,
				sourcePath
			);
			if (resolved && resolved.extension === "md") {
				filePath = resolved.path;
			}
		}

		if (filePath) {
			try {
				const stored = getLatestEvent(filePath);
				eventId = stored?.id ?? null;
			} catch (e) {
				console.warn(
					"Emanate: failed to look up event for wikilink target",
					filePath,
					e
				);
			}
		}

		return { ...link, filePath, eventId };
	});
}

// ── Transform content ────────────────────────────────────────────────

export function transformContent(
	content: string,
	resolvedLinks: ResolvedWikilink[]
): string {
	// Process in reverse order so replacements don't shift earlier offsets
	const sorted = [...resolvedLinks].sort(
		(a, b) => b.startIndex - a.startIndex
	);

	let result = content;
	for (const link of sorted) {
		if (link.eventId) {
			const displayText = displayFor(link);
			let url = `nostr:${link.eventId}`;
			if (link.heading) {
				url += `#${encodeURIComponent(link.heading)}`;
			} else if (link.blockRef) {
				url += `#^${encodeURIComponent(link.blockRef)}`;
			}
			const replacement = `[${displayText}](${url})`;
			result =
				result.slice(0, link.startIndex) +
				replacement +
				result.slice(link.endIndex);
		}
		// Unresolved links are left as-is (preserving [[wikilink]] syntax)
	}
	return result;
}

function displayFor(link: ParsedWikilink): string {
	if (link.alias) return link.alias;
	if (link.target === "") {
		if (link.heading) return `#${link.heading}`;
		if (link.blockRef) return `#^${link.blockRef}`;
		return link.raw; // shouldn't happen but safe fallback
	}
	let text = link.target.includes("/")
		? link.target.split("/").pop()!
		: link.target;
	if (link.heading) text += `#${link.heading}`;
	else if (link.blockRef) text += `#^${link.blockRef}`;
	return text;
}

// ── Emit tags ────────────────────────────────────────────────────────

export function emitTags(resolvedLinks: ResolvedWikilink[]): string[][] {
	const tags: string[][] = [];
	const emittedEvents = new Set<string>();

	for (const link of resolvedLinks) {
		// Skip pure same-file refs ([[#heading]], [[#^block]]) — no cross-note reference
		if (link.target === "") continue;

		// Only emit e-tags for resolved links (links to published vault files)
		// Unresolved links are not emitted as tags — they stay as [[wikilinks]] in content
		if (link.eventId) {
			if (!emittedEvents.has(link.eventId)) {
				tags.push(["e", link.eventId]);
				emittedEvents.add(link.eventId);
			}
		}
	}

	return tags;
}

// ── Convenience ──────────────────────────────────────────────────────

export function processWikilinks(
	content: string,
	metadataCache: MetadataCache,
	sourcePath: string,
	getLatestEvent: GetLatestEvent
): WikilinkResult {
	const parsed = parseWikilinks(content);
	if (parsed.length === 0) {
		return { content, tags: [] };
	}
	const resolved = resolveWikilinks(
		parsed,
		metadataCache,
		sourcePath,
		getLatestEvent
	);
	return {
		content: transformContent(content, resolved),
		tags: emitTags(resolved),
	};
}
