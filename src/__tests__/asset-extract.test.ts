import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("obsidian", () => {
	class TFile {
		path: string;

		constructor(path = "") {
			this.path = path;
		}
	}

	return { TFile };
});

import { TFile } from "obsidian";
import { extractAssets, replaceAssetRefs } from "../asset-extract";

describe("asset extraction", () => {
	const getFirstLinkpathDest = vi.fn();
	const getAbstractFileByPath = vi.fn();
	const metadataCache = {
		getFirstLinkpathDest,
		vault: {
			getAbstractFileByPath,
		},
	} as any;

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("extracts wiki embeds for supported asset file types", () => {
		getFirstLinkpathDest.mockImplementation((target: string) => {
			if (target === "photo.png") return new TFile("assets/photo.png");
			if (target === "docs/report.pdf") return new TFile("docs/report.pdf");
			return null;
		});

		const content = "Hero ![[photo.png]] and attachment ![[docs/report.pdf|300]]";
		const assets = extractAssets(content, metadataCache, "notes/post.md");

		expect(assets).toEqual([
			{
				rawRef: "![[photo.png]]",
				vaultPath: "assets/photo.png",
				startIndex: 5,
				endIndex: 19,
			},
			{
				rawRef: "![[docs/report.pdf|300]]",
				vaultPath: "docs/report.pdf",
				startIndex: 35,
				endIndex: 59,
			},
		]);
		expect(getFirstLinkpathDest).toHaveBeenCalledWith("photo.png", "notes/post.md");
		expect(getFirstLinkpathDest).toHaveBeenCalledWith("docs/report.pdf", "notes/post.md");
	});

	it("extracts markdown assets using resolved relative and absolute vault paths", () => {
		getAbstractFileByPath.mockImplementation((path: string) => {
			if (path === "assets/My Photo.png") return new TFile("assets/My Photo.png");
			if (path === "docs/report.pdf") return new TFile("docs/report.pdf");
			return null;
		});

		const content = [
			"Inline ![photo](../assets/My%20Photo.png)",
			"Absolute ![report](/docs/report.pdf)",
		].join("\n");
		const assets = extractAssets(content, metadataCache, "notes/post.md");

		expect(assets).toEqual([
			{
				rawRef: "![photo](../assets/My%20Photo.png)",
				vaultPath: "assets/My Photo.png",
				startIndex: 7,
				endIndex: 41,
			},
			{
				rawRef: "![report](/docs/report.pdf)",
				vaultPath: "docs/report.pdf",
				startIndex: 51,
				endIndex: 78,
			},
		]);
		expect(getAbstractFileByPath).toHaveBeenCalledWith("assets/My Photo.png");
		expect(getAbstractFileByPath).toHaveBeenCalledWith("docs/report.pdf");
	});

	it("ignores external, inline, and non-asset markdown references", () => {
		getAbstractFileByPath.mockImplementation((path: string) => {
			if (path === "docs/spec.md") return new TFile("docs/spec.md");
			return null;
		});

		const content = [
			"![remote](https://cdn.example.com/logo.png)",
			"![local-app](app://obsidian/local.png)",
			"![inline](data:image/png;base64,abc123)",
			"![doc](../docs/spec.md)",
		].join("\n");

		expect(extractAssets(content, metadataCache, "notes/post.md")).toEqual([]);
	});

	it("replaces multiple asset refs in reverse order so offsets stay valid", () => {
		const assets = [
			{
				rawRef: "![[photo.png]]",
				vaultPath: "assets/photo.png",
				startIndex: 6,
				endIndex: 20,
			},
			{
				rawRef: "![pdf](docs/report.pdf)",
				vaultPath: "docs/report.pdf",
				startIndex: 25,
				endIndex: 49,
			},
		];
		const urlMap = new Map([
			["assets/photo.png", "https://blossom.example/photo"],
			["docs/report.pdf", "https://blossom.example/report"],
		]);

		const result = replaceAssetRefs(
			"Start ![[photo.png]] then ![pdf](docs/report.pdf) end",
			assets,
			urlMap
		);

		expect(result).toBe(
			"Start ![](https://blossom.example/photo) then ![](https://blossom.example/report) end"
		);
	});
});
