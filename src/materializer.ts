import { type Event } from "nostr-tools";
import { type Plugin, Notice, normalizePath } from "obsidian";
import { markMaterialized, isEventMaterialized, isReplaced, getMaterializedPath } from "./store";
import { getProfile } from "./store";

import type { EmanatePluginLike } from "./types";

/**
 * Materialize a Nostr event as a .md file in the vault.
 * Used by history view to restore previous versions.
 */
export interface MaterializeOptions {
	topicPath?: string;
	title?: string;
	folderOverride?: string;
}

export async function materializeEvent(
	event: Event,
	plugin: EmanatePluginLike,
	folderOrOptions?: string | MaterializeOptions,
	topicPath?: string,
	title?: string
): Promise<string> {
	let opts: MaterializeOptions;
	if (typeof folderOrOptions === 'string') {
		opts = { folderOverride: folderOrOptions, topicPath, title };
	} else {
		opts = folderOrOptions ?? {};
	}

	if (isEventMaterialized(event.id)) {
		return "";
	}

	if (isReplaced(event.pubkey, event.kind, event.created_at)) {
		return "";
	}

	const basePath = opts.folderOverride
		? normalizePath(opts.folderOverride)
		: normalizePath("Emanate/Restored");

	// Ensure folder exists
	if (!plugin.app.vault.getAbstractFileByPath(basePath)) {
		await plugin.app.vault.createFolder(basePath);
	}

	const filename = buildFilename(event, opts.title);
	const filePath = normalizePath(`${basePath}/${filename}.md`);

	const content = buildNoteContent(event, plugin);

	await plugin.app.vault.create(filePath, content);

	markMaterialized(event.id, filePath);

	return filePath;
}

function buildFilename(event: Event, title?: string): string {
	if (title) {
		return sanitizeFilename(title).slice(0, 60) + "-" + event.id.slice(0, 8);
	}

	if (event.kind === 0) {
		try {
			const data = JSON.parse(event.content);
			const name = data.display_name || data.name;
			if (name) {
				return sanitizeFilename(name).slice(0, 60) + "-" + event.pubkey.slice(0, 8);
			}
		} catch { /* malformed profile */ }
		return "profile-" + event.pubkey.slice(0, 12);
	}

	const titleTag = event.tags.find((t) => t[0] === "title" || t[0] === "subject");
	if (titleTag && titleTag[1]) {
		return sanitizeFilename(titleTag[1]).slice(0, 80) + "-" + event.id.slice(0, 8);
	}
	return event.id.slice(0, 16);
}

function sanitizeFilename(name: string): string {
	return name
		.replace(/[/\\:*?"<>|]/g, "-")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.toLowerCase();
}

function buildNoteContent(event: Event, plugin: EmanatePluginLike): string {
	const profile = getProfile(event.pubkey);
	const authorName = profile?.display_name || profile?.name || event.pubkey.slice(0, 12) + "...";

	const now = new Date(event.created_at * 1000).toISOString();
	const tags = event.tags
		.filter((t) => t[0] === "t")
		.map((t) => t[1]);

	const frontmatter: Record<string, any> = {
		nostr: {
			eventId: event.id,
			pubkey: event.pubkey,
			kind: event.kind,
			createdAt: now,
		},
		author: authorName,
		materialized: true,
	};

	if (tags.length > 0) {
		frontmatter.tags = tags;
	}

	const fmLines = ["---"];
	for (const [key, value] of Object.entries(frontmatter)) {
		fmLines.push(serializeYaml(key, value));
	}
	fmLines.push("---");

	return fmLines.join("\n") + "\n\n" + event.content + "\n";
}

function serializeYaml(key: string, value: any, indent = 0): string {
	const prefix = "  ".repeat(indent);
	if (value === null || value === undefined) {
		return `${prefix}${key}: null`;
	}
	if (typeof value === "string") {
		if (value.includes(":") || value.includes("#") || value.includes("'") || value.includes('"')) {
			return `${prefix}${key}: "${value.replace(/"/g, '\\"')}"`;
		}
		return `${prefix}${key}: ${value}`;
	}
	if (typeof value === "number" || typeof value === "boolean") {
		return `${prefix}${key}: ${value}`;
	}
	if (Array.isArray(value)) {
		if (value.length === 0) return `${prefix}${key}: []`;
		const lines = [`${prefix}${key}:`];
		for (const item of value) {
			lines.push(`${prefix}  - ${typeof item === "string" ? item : JSON.stringify(item)}`);
		}
		return lines.join("\n");
	}
	if (typeof value === "object") {
		const lines = [`${prefix}${key}:`];
		for (const [k, v] of Object.entries(value)) {
			lines.push(serializeYaml(k, v, indent + 1));
		}
		return lines.join("\n");
	}
	return `${prefix}${key}: ${value}`;
}
