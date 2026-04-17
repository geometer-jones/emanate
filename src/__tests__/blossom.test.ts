import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	requestUrl: vi.fn(),
	signNip98Request: vi.fn(() => "Nostr auth-token"),
	getAssetUpload: vi.fn(),
	saveAssetUpload: vi.fn(),
}));

vi.mock("obsidian", () => {
	class TFile {
		path: string;

		constructor(path = "") {
			this.path = path;
		}
	}

	return {
		requestUrl: mocks.requestUrl,
		TFile,
	};
});

vi.mock("../signer", () => ({
	signNip98Request: mocks.signNip98Request,
}));

vi.mock("../store", () => ({
	getAssetUpload: mocks.getAssetUpload,
	saveAssetUpload: mocks.saveAssetUpload,
}));

import { TFile } from "obsidian";
import { checkBlossomBlob, processAssets, uploadToBlossom } from "../blossom";

describe("blossom assets", () => {
	const privateKey = "11".repeat(32);
	const digestMock = vi.fn(async (_algorithm: string, data: BufferSource) => {
		const bytes = new Uint8Array(data as ArrayBuffer);
		const fill = bytes[0] ?? 0;
		return Uint8Array.from({ length: 32 }, () => fill).buffer;
	});

	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubGlobal("crypto", {
			subtle: {
				digest: digestMock,
			},
		});
		mocks.getAssetUpload.mockReturnValue(null);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("uploads to each Blossom server and collects only successful URLs", async () => {
		mocks.requestUrl
			.mockResolvedValueOnce({ status: 200 })
			.mockResolvedValueOnce({ status: 503 });
		const sessionKey = new Uint8Array([7, 7, 7]);

		const result = await uploadToBlossom(
			new Uint8Array([1, 2, 3]).buffer,
			"ab".repeat(32),
			sessionKey,
			["https://blossom-a.example/", "https://blossom-b.example"]
		);

		expect(mocks.signNip98Request).toHaveBeenCalledTimes(2);
		expect(mocks.signNip98Request).toHaveBeenNthCalledWith(
			1,
			"https://blossom-a.example/upload",
			"PUT",
			sessionKey,
			{ bodySha256: "ab".repeat(32) }
		);
		expect(mocks.requestUrl).toHaveBeenNthCalledWith(1, expect.objectContaining({
			url: "https://blossom-a.example/upload",
			method: "PUT",
			headers: expect.objectContaining({
				Authorization: "Nostr auth-token",
				"Content-Type": "application/octet-stream",
			}),
		}));
		expect(result).toEqual({
			sha256: "ab".repeat(32),
			urls: ["https://blossom-a.example/abababababababababababababababababababababababababababababababab"],
		});
	});

	it("checks whether a blob exists on a Blossom server", async () => {
		mocks.requestUrl.mockResolvedValueOnce({ status: 204 });
		await expect(checkBlossomBlob("cd".repeat(32), "https://blossom.example/")).resolves.toBe(true);

		mocks.requestUrl.mockRejectedValueOnce(new Error("offline"));
		await expect(checkBlossomBlob("cd".repeat(32), "https://blossom.example")).resolves.toBe(false);
	});

	it("returns content unchanged when uploads are disabled or the private key is invalid", async () => {
		const metadataCache = {
			getFirstLinkpathDest: vi.fn(() => new TFile("assets/photo.png")),
			vault: { getAbstractFileByPath: vi.fn(() => new TFile("assets/photo.png")) },
		} as any;
		const vault = {
			getAbstractFileByPath: vi.fn(() => new TFile("assets/photo.png")),
			readBinary: vi.fn(async () => new Uint8Array([1, 2, 3]).buffer),
		} as any;
		const content = "![[photo.png]]";

		await expect(processAssets(content, "notes/post.md", metadataCache, vault, [], privateKey)).resolves.toBe(content);

		await expect(
			processAssets(content, "notes/post.md", metadataCache, vault, ["https://blossom.example"], "not-a-key")
		).resolves.toBe(content);
	});

	it("uploads a referenced asset once, rewrites every matching ref, and caches the resulting URL", async () => {
		mocks.requestUrl.mockResolvedValue({ status: 201 });

		const file = new TFile("assets/photo.png");
		const metadataCache = {
			getFirstLinkpathDest: vi.fn((target: string) => (target === "photo.png" ? file : null)),
			vault: { getAbstractFileByPath: vi.fn(() => file) },
		} as any;
		const vault = {
			getAbstractFileByPath: vi.fn(() => file),
			readBinary: vi.fn(async () => new Uint8Array([1, 2, 3]).buffer),
		} as any;

		const result = await processAssets(
			"Hero ![[photo.png]] and repeat ![[photo.png]]",
			"notes/post.md",
			metadataCache,
			vault,
			["https://blossom.example/"],
			privateKey
		);

		const hash = "01".repeat(32);
		expect(vault.readBinary).toHaveBeenCalledTimes(1);
		expect(mocks.saveAssetUpload).toHaveBeenCalledWith(
			"assets/photo.png",
			hash,
			`https://blossom.example/${hash}`
		);
		expect(result).toBe(
			`Hero ![](https://blossom.example/${hash}) and repeat ![](https://blossom.example/${hash})`
		);
	});

	it("reuses the cached Blossom URL when the asset hash has not changed", async () => {
		const hash = "02".repeat(32);
		mocks.getAssetUpload.mockReturnValue({
			vault_path: "assets/photo.png",
			sha256: hash,
			blossom_url: `https://cached.example/${hash}`,
			uploaded_at: 1,
		});

		const file = new TFile("assets/photo.png");
		const metadataCache = {
			getFirstLinkpathDest: vi.fn(() => file),
			vault: { getAbstractFileByPath: vi.fn(() => file) },
		} as any;
		const vault = {
			getAbstractFileByPath: vi.fn(() => file),
			readBinary: vi.fn(async () => new Uint8Array([2, 4, 6]).buffer),
		} as any;

		const result = await processAssets(
			"![[photo.png]]",
			"notes/post.md",
			metadataCache,
			vault,
			["https://blossom.example"],
			privateKey
		);

		expect(mocks.requestUrl).not.toHaveBeenCalled();
		expect(mocks.saveAssetUpload).not.toHaveBeenCalled();
		expect(result).toBe(`![](https://cached.example/${hash})`);
	});

	it("reuploads an asset when the cached hash no longer matches the file bytes", async () => {
		mocks.requestUrl.mockResolvedValue({ status: 200 });
		mocks.getAssetUpload.mockReturnValue({
			vault_path: "assets/photo.png",
			sha256: "ff".repeat(32),
			blossom_url: "https://cached.example/old",
			uploaded_at: 1,
		});

		const file = new TFile("assets/photo.png");
		const metadataCache = {
			getFirstLinkpathDest: vi.fn(() => file),
			vault: { getAbstractFileByPath: vi.fn(() => file) },
		} as any;
		const vault = {
			getAbstractFileByPath: vi.fn(() => file),
			readBinary: vi.fn(async () => new Uint8Array([3, 4, 5]).buffer),
		} as any;

		const result = await processAssets(
			"![[photo.png]]",
			"notes/post.md",
			metadataCache,
			vault,
			["https://blossom.example"],
			privateKey
		);

		const hash = "03".repeat(32);
		expect(mocks.requestUrl).toHaveBeenCalledTimes(1);
		expect(mocks.saveAssetUpload).toHaveBeenCalledWith(
			"assets/photo.png",
			hash,
			`https://blossom.example/${hash}`
		);
		expect(result).toBe(`![](https://blossom.example/${hash})`);
	});

	it("leaves content untouched when every Blossom upload fails", async () => {
		mocks.requestUrl.mockResolvedValue({ status: 500 });

		const file = new TFile("assets/photo.png");
		const metadataCache = {
			getFirstLinkpathDest: vi.fn(() => file),
			vault: { getAbstractFileByPath: vi.fn(() => file) },
		} as any;
		const vault = {
			getAbstractFileByPath: vi.fn(() => file),
			readBinary: vi.fn(async () => new Uint8Array([4, 5, 6]).buffer),
		} as any;
		const content = "![[photo.png]]";

		await expect(
			processAssets(content, "notes/post.md", metadataCache, vault, ["https://blossom.example"], privateKey)
		).resolves.toBe(content);
		expect(mocks.saveAssetUpload).not.toHaveBeenCalled();
	});
});
