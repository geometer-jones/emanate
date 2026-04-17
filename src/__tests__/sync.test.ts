import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	queryRelays: vi.fn(),
	publishToRelays: vi.fn(),
	getSyncMeta: vi.fn(),
	setSyncMeta: vi.fn(),
	getUnpublishedEvents: vi.fn(),
	eventExists: vi.fn(),
	isEventMaterialized: vi.fn(),
	saveEvent: vi.fn(),
	markBroadcast: vi.fn(),
	getLatestEvent: vi.fn(),
	keepEvent: vi.fn(),
	dematerializePrevious: vi.fn(),
	markMaterialized: vi.fn(),
	getLatestNonTombstoneEvent: vi.fn(),
	getPubkeyFromSettings: vi.fn(),
	getAllRelayUrls: vi.fn(),
	suppressNextAutoSnapshot: vi.fn(),
	suppressNextDeleteTombstone: vi.fn(),
}));

vi.mock("obsidian", () => {
	class TFile {
		path: string;

		constructor(path = "") {
			this.path = path;
		}
	}

	return {
		Notice: class {
			constructor() {}
		},
		TFile,
	};
});

vi.mock("../relay-query", () => ({
	queryRelays: mocks.queryRelays,
}));

vi.mock("../relay", () => ({
	publishToRelays: mocks.publishToRelays,
}));

vi.mock("../store", () => ({
	getSyncMeta: mocks.getSyncMeta,
	setSyncMeta: mocks.setSyncMeta,
	getUnpublishedEvents: mocks.getUnpublishedEvents,
	eventExists: mocks.eventExists,
	isEventMaterialized: mocks.isEventMaterialized,
	saveEvent: mocks.saveEvent,
	markBroadcast: mocks.markBroadcast,
	getLatestEvent: mocks.getLatestEvent,
	keepEvent: mocks.keepEvent,
	dematerializePrevious: mocks.dematerializePrevious,
	markMaterialized: mocks.markMaterialized,
	getLatestNonTombstoneEvent: mocks.getLatestNonTombstoneEvent,
}));

vi.mock("../settings", () => ({
	getPubkeyFromSettings: mocks.getPubkeyFromSettings,
	getAllRelayUrls: mocks.getAllRelayUrls,
}));

vi.mock("../snapshot", () => ({
	suppressNextAutoSnapshot: mocks.suppressNextAutoSnapshot,
}));

vi.mock("../delete-guard", () => ({
	suppressNextDeleteTombstone: mocks.suppressNextDeleteTombstone,
}));

import { TFile } from "obsidian";
import { performSync } from "../sync";

describe("sync", () => {
	const remoteTip = {
		id: "remote-1",
		pubkey: "pubkey-1",
		kind: 1,
		content: "remote body",
		created_at: 2_000,
		sig: "sig-1",
		tags: [
			["client", "emanate"],
			["file", "notes/remote.md"],
			["title", "remote"],
		],
	};

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getPubkeyFromSettings.mockReturnValue("pubkey-1");
		mocks.getAllRelayUrls.mockReturnValue(["wss://relay-a.example", "wss://relay-b.example"]);
		mocks.getUnpublishedEvents.mockReturnValue([]);
		mocks.getSyncMeta.mockReturnValue(null);
		mocks.queryRelays.mockResolvedValue([remoteTip]);
		mocks.publishToRelays.mockResolvedValue([]);
		mocks.eventExists.mockReturnValue(false);
		mocks.isEventMaterialized.mockReturnValue(false);
		mocks.getLatestEvent.mockReturnValue(null);
		mocks.getLatestNonTombstoneEvent.mockReturnValue(null);
	});

	it("materializes a known remote tip that exists in the store but not in the vault", async () => {
		const createFolder = vi.fn(async () => {});
		const create = vi.fn(async () => ({}));
		const plugin = {
			settings: {},
			app: {
				vault: {
					getAbstractFileByPath: vi.fn(() => null),
					createFolder,
					create,
				},
			},
		} as any;

		mocks.eventExists.mockReturnValue(true);
		mocks.isEventMaterialized.mockReturnValue(false);

		const result = await performSync(plugin);

		expect(createFolder).toHaveBeenCalledWith("notes");
		expect(create).toHaveBeenCalledWith("notes/remote.md", "remote body");
		expect(mocks.saveEvent).not.toHaveBeenCalled();
		expect(mocks.dematerializePrevious).toHaveBeenCalledWith("remote-1", "notes/remote.md");
		expect(mocks.markMaterialized).toHaveBeenCalledWith("remote-1", "notes/remote.md");
		expect(mocks.keepEvent).toHaveBeenCalledWith("remote-1");
		expect(result.pulled).toBe(1);
		expect(result.skipped).toBe(0);
	});

	it("recreates a materialized remote tip when the vault file is missing", async () => {
		const createFolder = vi.fn(async () => {});
		const create = vi.fn(async () => ({}));
		const plugin = {
			settings: {},
			app: {
				vault: {
					getAbstractFileByPath: vi.fn(() => null),
					createFolder,
					create,
				},
			},
		} as any;

		mocks.eventExists.mockReturnValue(true);
		mocks.isEventMaterialized.mockReturnValue(true);
		mocks.getLatestEvent.mockReturnValue({
			id: "remote-1",
			content: "remote body",
			created_at: 2_000,
			tags: [],
		});

		const result = await performSync(plugin);

		expect(create).toHaveBeenCalledWith("notes/remote.md", "remote body");
		expect(mocks.saveEvent).not.toHaveBeenCalled();
		expect(mocks.markMaterialized).toHaveBeenCalledWith("remote-1", "notes/remote.md");
		expect(result.pulled).toBe(1);
		expect(result.skipped).toBe(0);
	});

	it("marks an overwritten remote tip as materialized after a safe overwrite", async () => {
		const existingFile = new TFile("notes/remote.md");
		const modify = vi.fn(async () => {});
		const plugin = {
			settings: {},
			app: {
				vault: {
					getAbstractFileByPath: vi.fn((path: string) =>
						path === "notes/remote.md" ? existingFile : null
					),
					read: vi.fn(async () => "---\ntitle: Remote\n---\nremote body\n"),
					modify,
				},
			},
		} as any;

		mocks.getLatestEvent.mockReturnValue({
			id: "local-1",
			content: "remote body",
			created_at: 1_000,
			tags: [],
		});

		const result = await performSync(plugin);

		expect(mocks.saveEvent).toHaveBeenCalledWith(remoteTip, { source: "ingested" });
		expect(modify).toHaveBeenCalledWith(existingFile, "remote body");
		expect(mocks.dematerializePrevious).toHaveBeenCalledWith("remote-1", "notes/remote.md");
		expect(mocks.markMaterialized).toHaveBeenCalledWith("remote-1", "notes/remote.md");
		expect(mocks.keepEvent).toHaveBeenCalledWith("remote-1");
		expect(result.pulled).toBe(1);
	});

	it("uses the unified relay list for pull queries", async () => {
		const plugin = {
			settings: {},
			app: {
				vault: {
					getAbstractFileByPath: vi.fn(() => null),
					createFolder: vi.fn(async () => {}),
					create: vi.fn(async () => ({})),
				},
			},
		} as any;

		await performSync(plugin);

		expect(mocks.queryRelays).toHaveBeenCalledWith(
			["wss://relay-a.example", "wss://relay-b.example"],
			expect.any(Array)
		);
	});

	it("stores the latest pulled event timestamp instead of wall clock time", async () => {
		const plugin = {
			settings: {},
			app: {
				vault: {
					getAbstractFileByPath: vi.fn(() => null),
					createFolder: vi.fn(async () => {}),
					create: vi.fn(async () => ({})),
				},
			},
		} as any;

		mocks.queryRelays.mockResolvedValue([
			remoteTip,
			{
				...remoteTip,
				id: "remote-2",
				created_at: 2_500,
				tags: [
					["client", "emanate"],
					["file", "notes/other.md"],
					["title", "other"],
				],
			},
		]);

		await performSync(plugin);

		expect(mocks.setSyncMeta).toHaveBeenLastCalledWith("last_sync_timestamp", "2500");
	});

	it("filters non-emanate events locally instead of using an invalid relay tag query", async () => {
		const plugin = {
			settings: {},
			app: {
				vault: {
					getAbstractFileByPath: vi.fn(() => null),
					createFolder: vi.fn(async () => {}),
					create: vi.fn(async () => ({})),
				},
			},
		} as any;

		mocks.queryRelays.mockResolvedValue([
			remoteTip,
			{
				...remoteTip,
				id: "other-client",
				tags: [
					["client", "something-else"],
					["file", "notes/ignored.md"],
				],
			},
		]);

		const result = await performSync(plugin);

		expect(mocks.queryRelays).toHaveBeenCalledWith(
			["wss://relay-a.example", "wss://relay-b.example"],
			[
				{
					authors: ["pubkey-1"],
					kinds: [1],
					since: 0,
				},
			]
		);
		expect(result.pulled).toBe(1);
	});

	it("does not recreate a missing file when the remote tip is a tombstone", async () => {
		const plugin = {
			settings: {},
			app: {
				vault: {
					getAbstractFileByPath: vi.fn(() => null),
					createFolder: vi.fn(async () => {}),
					create: vi.fn(async () => ({})),
				},
			},
		} as any;

		mocks.queryRelays.mockResolvedValue([
			{
				...remoteTip,
				id: "remote-delete",
				content: "",
				tags: [
					["client", "emanate"],
					["file", "notes/remote.md"],
					["title", "remote"],
					["tombstone"],
				],
			},
		]);

		const result = await performSync(plugin);

		expect(plugin.app.vault.create).not.toHaveBeenCalled();
		expect(mocks.keepEvent).toHaveBeenCalledWith("remote-delete");
		expect(result.pulled).toBe(0);
		expect(result.skipped).toBe(1);
	});

	it("deletes an unchanged local file when the remote tip is a tombstone", async () => {
		const existingFile = new TFile("notes/remote.md");
		const deleteFile = vi.fn(async () => {});
		const plugin = {
			settings: {},
			app: {
				vault: {
					getAbstractFileByPath: vi.fn(() => existingFile),
					read: vi.fn(async () => "remote body"),
					delete: deleteFile,
				},
			},
		} as any;

		mocks.queryRelays.mockResolvedValue([
			{
				...remoteTip,
				id: "remote-delete",
				content: "",
				tags: [
					["client", "emanate"],
					["file", "notes/remote.md"],
					["title", "remote"],
					["tombstone"],
				],
			},
		]);
		mocks.getLatestNonTombstoneEvent.mockReturnValue({
			id: "local-live",
			content: "remote body",
			created_at: 1_000,
			tags: [],
		});

		const result = await performSync(plugin);

		expect(mocks.suppressNextDeleteTombstone).toHaveBeenCalledWith("notes/remote.md");
		expect(deleteFile).toHaveBeenCalledWith(existingFile);
		expect(mocks.dematerializePrevious).toHaveBeenCalledWith("remote-delete", "notes/remote.md");
		expect(mocks.keepEvent).toHaveBeenCalledWith("remote-delete");
		expect(result.pulled).toBe(1);
		expect(result.conflicts).toEqual([]);
	});

	it("applies a remote rename by retiring the old path and materializing the new path", async () => {
		const moveTombstone = {
			...remoteTip,
			id: "remote-move",
			content: "",
			tags: [
				["client", "emanate"],
				["file", "notes/old.md"],
				["title", "old"],
				["tombstone"],
				["moved-to", "notes/new.md"],
			],
		};
		const renameTip = {
			...remoteTip,
			id: "remote-rename",
			tags: [
				["client", "emanate"],
				["file", "notes/new.md"],
				["title", "new"],
				["renamed-from", "notes/old.md"],
			],
		};

		const knownEvents = new Set<string>();
		const materializedEvents = new Set<string>();
		mocks.eventExists.mockImplementation((id: string) => knownEvents.has(id));
		mocks.saveEvent.mockImplementation((event: { id: string }) => {
			knownEvents.add(event.id);
		});
		mocks.markMaterialized.mockImplementation((id: string) => {
			materializedEvents.add(id);
		});
		mocks.isEventMaterialized.mockImplementation((id: string) => materializedEvents.has(id));

		let oldExists = true;
		let newExists = false;
		const oldFile = new TFile("notes/old.md");
		const newFile = new TFile("notes/new.md");
		const deleteFile = vi.fn(async () => {
			oldExists = false;
		});
		const create = vi.fn(async () => {
			newExists = true;
			return newFile;
		});

		const plugin = {
			settings: {},
			app: {
				vault: {
					getAbstractFileByPath: vi.fn((path: string) => {
						if (path === "notes/old.md" && oldExists) return oldFile;
						if (path === "notes/new.md" && newExists) return newFile;
						return null;
					}),
					read: vi.fn(async (file: TFile) => (file === oldFile ? "remote body" : "remote body")),
					delete: deleteFile,
					createFolder: vi.fn(async () => {}),
					create,
					modify: vi.fn(async () => {}),
				},
			},
		} as any;

		mocks.queryRelays.mockResolvedValue([moveTombstone, renameTip]);
		mocks.getLatestEvent.mockImplementation((path: string) => {
			if (path === "notes/new.md") return null;
			return {
				id: "local-old",
				content: "remote body",
				created_at: 1_000,
				tags: [],
			};
		});
		mocks.getLatestNonTombstoneEvent.mockImplementation((path: string) =>
			path === "notes/old.md"
				? {
					id: "local-old",
					content: "remote body",
					created_at: 1_000,
					tags: [],
				}
				: null
		);

		const result = await performSync(plugin);

		expect(create).toHaveBeenCalledWith("notes/new.md", "remote body");
		expect(deleteFile).toHaveBeenCalledWith(oldFile);
		expect(mocks.dematerializePrevious).toHaveBeenCalledWith("remote-move", "notes/old.md");
		expect(mocks.dematerializePrevious).toHaveBeenCalledWith("remote-rename", "notes/new.md");
		expect(mocks.markMaterialized).toHaveBeenCalledWith("remote-rename", "notes/new.md");
		expect(mocks.keepEvent).toHaveBeenCalledWith("remote-move");
		expect(mocks.keepEvent).toHaveBeenCalledWith("remote-rename");
		expect(result.pulled).toBe(1);
		expect(result.conflicts).toEqual([]);
	});
});
