import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("obsidian", () => ({
	Notice: class { constructor() {} },
	TFile: class {},
}));

const mocks = vi.hoisted(() => ({
	signEvent: vi.fn(),
	saveEvent: vi.fn(),
	dematerializePrevious: vi.fn(),
	keepEventsByPath: vi.fn(),
	flushStore: vi.fn(async () => {}),
	processAssets: vi.fn(async (content: string) => content),
	getLatestEvent: vi.fn(),
	parseWikilinks: vi.fn(),
	resolveWikilinks: vi.fn(),
}));

vi.mock("../events", () => ({
	buildEventTemplate: vi.fn((_content, _frontmatter, file, _settings, previousEventId, _metadataCache, _relayUrl, isSnapshot) => ({
		kind: 1,
		tags: [
			["file", file.path],
			...(isSnapshot ? [["snapshot"]] : []),
			...(previousEventId ? [["e", previousEventId, "", "previous"]] : []),
		],
		content: "",
		created_at: 1,
	})),
	buildTombstoneTemplate: vi.fn((filePath, previousEventId, options = {}) => ({
		kind: 1,
		tags: [
			["file", filePath],
			["snapshot"],
			["tombstone"],
			...(options.movedToPath ? [["moved-to", options.movedToPath]] : []),
			...(previousEventId ? [["e", previousEventId, "", "previous"]] : []),
		],
		content: "",
		created_at: 1,
	})),
}));

vi.mock("../signer", () => ({
	signEvent: mocks.signEvent,
}));

vi.mock("../store", () => ({
	saveEvent: mocks.saveEvent,
	getLatestEvent: mocks.getLatestEvent,
	keepEventsByPath: mocks.keepEventsByPath,
	dematerializePrevious: mocks.dematerializePrevious,
	markBroadcast: vi.fn(),
	flushStore: mocks.flushStore,
}));

vi.mock("../settings", () => ({
	getOutboxRelays: vi.fn(() => []),
	getAllRelayUrls: vi.fn(() => []),
}));

vi.mock("../relay", () => ({
	publishToRelays: vi.fn(async () => []),
}));

vi.mock("../wikilinks", () => ({
	parseWikilinks: mocks.parseWikilinks,
	resolveWikilinks: mocks.resolveWikilinks,
}));

vi.mock("../blossom", () => ({
	processAssets: mocks.processAssets,
}));

import { exportFullVault, snapshotRename, startAutoSnapshot, stopAutoSnapshot, suppressNextAutoSnapshot } from "../snapshot";

describe("snapshot export", () => {
	const validPrivateKey = "11".repeat(32);

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.signEvent.mockResolvedValue({
			ok: true,
			event: {
				id: "evt-1",
				pubkey: "pk",
				kind: 1,
				content: "",
				created_at: 1,
				sig: "sig",
				tags: [],
			},
		});
		mocks.getLatestEvent.mockReturnValue(null);
		mocks.parseWikilinks.mockReturnValue([]);
		mocks.resolveWikilinks.mockReturnValue([]);
	});

	it("exports frontmatter-only markdown files", async () => {
		const file = {
			path: "notes/stub.md",
			basename: "stub",
			extension: "md",
		};

		const plugin = {
			settings: {
				privateKey: validPrivateKey,
				blossomServers: [],
			},
			app: {
				vault: {
					getMarkdownFiles: () => [file],
					read: vi.fn(async () => "---\ntitle: Stub\n---\n"),
				},
				metadataCache: {
					getFileCache: vi.fn(() => ({ frontmatter: { title: "Stub" } })),
				},
			},
			updateStatusBar: vi.fn(),
		} as any;

		const count = await exportFullVault(plugin);

		expect(count).toBe(1);
		expect(mocks.saveEvent).toHaveBeenCalledTimes(1);
		expect(mocks.saveEvent).toHaveBeenCalledWith(expect.objectContaining({ id: "evt-1" }), {
			filePath: "notes/stub.md",
			source: "local",
		});
		expect(mocks.flushStore).toHaveBeenCalledTimes(1);
	});

	it("does not recurse through unresolved links on the first snapshot", async () => {
		const file = {
			path: "notes/home.md",
			basename: "home",
			extension: "md",
		};
		const getAbstractFileByPath = vi.fn(() => {
			throw new Error("should not recurse on first snapshot");
		});

		mocks.parseWikilinks.mockReturnValue([
			{
				raw: "[[Target]]",
				target: "Target",
				alias: null,
				heading: null,
				blockRef: null,
				startIndex: 0,
				endIndex: 10,
			},
		]);
		mocks.resolveWikilinks.mockReturnValue([
			{
				raw: "[[Target]]",
				target: "Target",
				alias: null,
				heading: null,
				blockRef: null,
				startIndex: 0,
				endIndex: 10,
				filePath: "Target.md",
				eventId: null,
			},
		]);

		const plugin = {
			settings: {
				privateKey: validPrivateKey,
				blossomServers: [],
			},
			app: {
				vault: {
					getMarkdownFiles: () => [file],
					read: vi.fn(async () => "---\ntitle: Home\n---\n[[Target]]"),
					getAbstractFileByPath,
				},
				metadataCache: {
					getFileCache: vi.fn(() => ({ frontmatter: { title: "Home" } })),
				},
			},
			updateStatusBar: vi.fn(),
		} as any;

		const count = await exportFullVault(plugin);

		expect(count).toBe(1);
		expect(getAbstractFileByPath).not.toHaveBeenCalled();
		expect(mocks.saveEvent).toHaveBeenCalledTimes(1);
	});

	it("cancels a pending debounced auto-snapshot when suppression is requested", async () => {
		vi.useFakeTimers();
		mocks.signEvent.mockResolvedValue({
			ok: true,
			event: {
				id: "evt-1",
				pubkey: "pk",
				kind: 1,
				content: "",
				created_at: 1,
				sig: "sig",
				tags: [],
			},
		});

		const file = {
			path: "notes/home.md",
			basename: "home",
			extension: "md",
		};

		const listeners = new Map<string, (file: any) => void>();
		const plugin = {
			settings: {
				autoSnapshot: true,
				privateKey: validPrivateKey,
				snapshotDelay: 1000,
				blossomServers: [],
			},
			app: {
				vault: {
					on: vi.fn((name: string, callback: (target: any) => void) => {
						listeners.set(name, callback);
						return { name, callback };
					}),
					off: vi.fn(),
					read: vi.fn(async () => "# Home"),
				},
				metadataCache: {
					getFileCache: vi.fn(() => ({ frontmatter: {} })),
				},
			},
			updateStatusBar: vi.fn(),
		} as any;

		startAutoSnapshot(plugin);
		listeners.get("modify")?.(file);
		suppressNextAutoSnapshot(file.path);

		await vi.advanceTimersByTimeAsync(1000);

		expect(mocks.signEvent).not.toHaveBeenCalled();

		stopAutoSnapshot(plugin);
		vi.useRealTimers();
	});

	it("emits a move tombstone and chained rename snapshot when a file is renamed", async () => {
		mocks.getLatestEvent.mockImplementation((path: string) =>
			path === "notes/old.md"
				? {
					id: "previous-1",
					pubkey: "pk",
					kind: 1,
					content: "old body",
					created_at: 1,
					sig: "sig",
					tags: [],
				}
				: null
		);
		mocks.signEvent
			.mockResolvedValueOnce({
				ok: true,
				event: {
					id: "move-1",
					pubkey: "pk",
					kind: 1,
					content: "",
					created_at: 1,
					sig: "sig",
					tags: [
						["file", "notes/old.md"],
						["snapshot"],
						["tombstone"],
						["moved-to", "notes/new.md"],
						["e", "previous-1", "", "previous"],
					],
				},
			})
			.mockResolvedValueOnce({
				ok: true,
				event: {
					id: "rename-1",
					pubkey: "pk",
					kind: 1,
					content: "",
					created_at: 2,
					sig: "sig",
					tags: [
						["file", "notes/new.md"],
						["snapshot"],
						["e", "move-1", "", "previous"],
						["renamed-from", "notes/old.md"],
					],
				},
			});

		const file = {
			path: "notes/new.md",
			basename: "new",
			extension: "md",
		};

		const plugin = {
			settings: {
				privateKey: validPrivateKey,
				blossomServers: [],
			},
			app: {
				vault: {
					read: vi.fn(async () => "# Renamed"),
				},
				metadataCache: {
					getFileCache: vi.fn(() => ({ frontmatter: {} })),
				},
			},
			updateStatusBar: vi.fn(),
		} as any;

		await snapshotRename(file as any, "notes/old.md", plugin);

		expect(mocks.signEvent).toHaveBeenCalledTimes(2);
		expect(mocks.signEvent.mock.calls[0]?.[0].tags).toEqual(
			expect.arrayContaining([
				["tombstone"],
				["moved-to", "notes/new.md"],
				["e", "previous-1", "", "previous"],
			])
		);
		expect(mocks.signEvent.mock.calls[1]?.[0].tags).toEqual(
			expect.arrayContaining([
				["e", "move-1", "", "previous"],
				["renamed-from", "notes/old.md"],
			])
		);
		expect(mocks.saveEvent).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: "move-1" }), {
			filePath: "notes/old.md",
			source: "local",
			isMaterialized: false,
		});
		expect(mocks.saveEvent).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: "rename-1" }), {
			filePath: "notes/new.md",
			source: "local",
		});
		expect(mocks.dematerializePrevious).toHaveBeenNthCalledWith(1, "move-1", "notes/old.md");
		expect(mocks.dematerializePrevious).toHaveBeenNthCalledWith(2, "rename-1", "notes/new.md");
		expect(mocks.keepEventsByPath).toHaveBeenCalledWith("notes/old.md");
		expect(mocks.keepEventsByPath).toHaveBeenCalledWith("notes/new.md");
	});
});
