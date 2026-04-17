import { TFile, type MetadataCache } from "obsidian";

/** File extensions that should be treated as binary assets for Blossom upload. */
const ASSET_EXTENSIONS = new Set([
	"png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "ico",
	"mp3", "wav", "ogg", "flac", "aac", "m4a",
	"mp4", "webm", "mov", "avi", "mkv",
	"pdf", "zip", "gz", "tar",
]);

function isAssetFile(path: string): boolean {
	const ext = path.split(".").pop()?.toLowerCase() ?? "";
	return ASSET_EXTENSIONS.has(ext);
}

export interface ExtractedAsset {
	/** The raw text matched in the markdown (e.g. "![[photo.jpg]]") */
	rawRef: string;
	/** Resolved vault-relative path */
	vaultPath: string;
	/** Character index where rawRef starts in the content */
	startIndex: number;
	/** Character index where rawRef ends */
	endIndex: number;
}

/**
 * Find all embedded asset references in markdown content.
 * Handles Obsidian wiki-embeds (![[...]]) and standard markdown images (![...](...)).
 * Skips external URLs (http://, https://, app://).
 */
export function extractAssets(
	content: string,
	metadataCache: MetadataCache,
	sourcePath: string
): ExtractedAsset[] {
	const assets: ExtractedAsset[] = [];

	// Wiki-embeds: ![[image.png]], ![[folder/image.png|300]]
	const wikiRe = /!\[\[([^\]|]+)(?:\|[^]]+)?\]\]/g;
	let m: RegExpExecArray | null;
	while ((m = wikiRe.exec(content)) !== null) {
		const target = m[1].trim();
		const file = metadataCache.getFirstLinkpathDest(target, sourcePath);
		if (file && file instanceof TFile && isAssetFile(file.path)) {
			assets.push({
				rawRef: m[0],
				vaultPath: file.path,
				startIndex: m.index,
				endIndex: m.index + m[0].length,
			});
		}
	}

	// Standard markdown images: ![alt](path)
	const mdRe = /!\[([^\]]*)\]\(([^)]+)\)/g;
	while ((m = mdRe.exec(content)) !== null) {
		const path = m[2].trim();
		// Skip external URLs and app:// local paths
		if (/^(https?:\/\/|app:\/\/)/i.test(path)) continue;
		// Skip data URIs
		if (path.startsWith("data:")) continue;

		// Resolve relative to source file's folder
		const sourceDir = sourcePath.includes("/")
			? sourcePath.substring(0, sourcePath.lastIndexOf("/"))
			: "";
		const resolved = resolveRelativePath(sourceDir, path);

		// Check if file exists in vault
		const file = metadataCache.vault.getAbstractFileByPath(resolved);
		if (file && file instanceof TFile && isAssetFile(file.path)) {
			assets.push({
				rawRef: m[0],
				vaultPath: file.path,
				startIndex: m.index,
				endIndex: m.index + m[0].length,
			});
		}
	}

	return assets;
}

/**
 * Replace asset references in content with Blossom URLs.
 * Processes in reverse index order to preserve offsets.
 */
export function replaceAssetRefs(
	content: string,
	assets: ExtractedAsset[],
	urlMap: Map<string, string>
): string {
	// Filter to only assets that have a mapped URL
	const replacements = assets
		.filter((a) => urlMap.has(a.vaultPath))
		.sort((a, b) => b.startIndex - a.startIndex);

	let result = content;
	for (const asset of replacements) {
		const url = urlMap.get(asset.vaultPath)!;
		const replacement = `![](${url})`;
		result =
			result.substring(0, asset.startIndex) +
			replacement +
			result.substring(asset.endIndex);
	}
	return result;
}

function resolveRelativePath(sourceDir: string, relativePath: string): string {
	// Normalize path separators
	let normalized = relativePath.replace(/\\/g, "/");

	// Decode URI components (%20 etc.)
	try {
		normalized = decodeURIComponent(normalized);
	} catch {
		// invalid encoding, use as-is
	}

	// If absolute vault path (starts with /)
	if (normalized.startsWith("/")) {
		return normalized.substring(1);
	}

	// Join with source directory
	const parts = (sourceDir + "/" + normalized).split("/");
	const resolved: string[] = [];
	for (const part of parts) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			resolved.pop();
		} else {
			resolved.push(part);
		}
	}
	return resolved.join("/");
}
