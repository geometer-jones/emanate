import { requestUrl, TFile, type Vault } from "obsidian";
import { signNip98Request } from "./signer";
import { extractAssets, replaceAssetRefs } from "./asset-extract";
import { getAssetUpload, saveAssetUpload } from "./store";
import type { MetadataCache } from "obsidian";
import { parsePrivateKey } from "./settings";

/**
 * Compute SHA-256 hex of binary data using Web Crypto.
 */
export async function sha256Hex(data: ArrayBuffer): Promise<string> {
	const hash = await crypto.subtle.digest("SHA-256", data);
	return Array.from(new Uint8Array(hash))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/**
 * Upload binary data to one or more Blossom servers.
 * Returns the SHA256 and a list of successful URLs.
 *
 * Uses Obsidian's requestUrl to bypass CORS.
 * Auth is NIP-98 with x tag (body hash) and t tag (method) per BUD-06.
 */
export async function uploadToBlossom(
	data: ArrayBuffer,
	hash: string,
	sk: Uint8Array,
	servers: string[]
): Promise<{ sha256: string; urls: string[] }> {
	const urls: string[] = [];
	const buffer = Buffer.from(data);

	for (const server of servers) {
		const base = server.replace(/\/$/, "");
		const uploadUrl = `${base}/upload`;

		try {
			const authHeader = signNip98Request(uploadUrl, "PUT", sk, {
				bodySha256: hash,
			});

			const resp = await requestUrl({
				url: uploadUrl,
				method: "PUT",
				headers: {
					Authorization: authHeader,
					"Content-Type": "application/octet-stream",
				},
				body: buffer,
			});

			if (resp.status >= 200 && resp.status < 300) {
				urls.push(`${base}/${hash}`);
			} else {
				console.warn(
					`Emanate: Blossom upload to ${base} returned ${resp.status}`
				);
			}
		} catch (e) {
			console.warn(`Emanate: Blossom upload to ${base} failed:`, e);
		}
	}

	return { sha256: hash, urls };
}

/**
 * Check if a blob exists on a Blossom server.
 */
export async function checkBlossomBlob(
	sha256: string,
	serverUrl: string
): Promise<boolean> {
	const base = serverUrl.replace(/\/$/, "");
	try {
		const resp = await requestUrl({
			url: `${base}/${sha256}`,
			method: "HEAD",
		});
		return resp.status >= 200 && resp.status < 300;
	} catch {
		return false;
	}
}

/**
 * Extract embedded assets from markdown, upload to Blossom, replace refs.
 * Returns the modified content with Blossom URLs, or the original content
 * if no assets found or no servers configured.
 */
export async function processAssets(
	content: string,
	sourcePath: string,
	metadataCache: MetadataCache,
	vault: Vault,
	servers: string[],
	privateKey?: string
): Promise<string> {
	if (servers.length === 0) return content;

	const sk = privateKey ? parsePrivateKey(privateKey) : null;
	if (!sk) return content;

	const assets = extractAssets(content, metadataCache, sourcePath);
	if (assets.length === 0) return content;

	const urlMap = new Map<string, string>();

	for (const asset of assets) {
		// Skip if already processed in this pass
		if (urlMap.has(asset.vaultPath)) continue;

		try {
			const file = vault.getAbstractFileByPath(asset.vaultPath);
			if (!(file instanceof TFile)) continue;

			const data = await vault.readBinary(file);
			const hash = await sha256Hex(data);

			// Check if already uploaded with same hash
			const existing = getAssetUpload(asset.vaultPath);
			if (existing && existing.sha256 === hash) {
				urlMap.set(asset.vaultPath, existing.blossom_url);
				continue;
			}

			// Upload
			const result = await uploadToBlossom(data, hash, sk, servers);
			if (result.urls.length > 0) {
				const url = result.urls[0];
				urlMap.set(asset.vaultPath, url);
				saveAssetUpload(asset.vaultPath, hash, url);
			} else {
				console.warn(
					`Emanate: all Blossom servers failed for ${asset.vaultPath}`
				);
			}
		} catch (e) {
			console.warn(`Emanate: asset upload failed for ${asset.vaultPath}:`, e);
		}
	}

	if (urlMap.size === 0) return content;

	return replaceAssetRefs(content, assets, urlMap);
}
