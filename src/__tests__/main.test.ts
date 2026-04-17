import { describe, it, expect, vi } from "vitest";

const snapshotMocks = vi.hoisted(() => ({
	snapshotFileNow: vi.fn(),
	suppressNextAutoSnapshot: vi.fn(),
}));

vi.mock("obsidian", () => ({
	Notice: class { constructor() {} },
	Plugin: class {},
	TFile: class {},
	MarkdownView: class {},
	App: class {},
	Modal: class {},
	PluginSettingTab: class {},
	Setting: class {},
	ItemView: class {},
	WorkspaceLeaf: class {},
	MarkdownRenderer: { render: vi.fn() },
	requestUrl: async () => ({ status: 200, json: {} }),
}));

vi.mock("../snapshot", async () => {
	const actual = await vi.importActual<typeof import("../snapshot")>("../snapshot");
	return {
		...actual,
		snapshotFileNow: snapshotMocks.snapshotFileNow,
		suppressNextAutoSnapshot: snapshotMocks.suppressNextAutoSnapshot,
	};
});

import EmanatePlugin from "../main";

describe("main", () => {
	const validPrivateKey = "11".repeat(32);

	it("saves the active markdown view before creating a manual snapshot", async () => {
		snapshotMocks.snapshotFileNow.mockResolvedValue(true);
		const save = vi.fn(async () => {});
		const file = { path: "notes/example.md", basename: "example", extension: "md" };
		const view = { file, save };

		const plugin = new EmanatePlugin();
		(plugin as any).settings = { privateKey: validPrivateKey };
		(plugin as any).app = {
			workspace: {
				getActiveViewOfType: vi.fn(() => view),
			},
		};
		(plugin as any).updateRibbonBadge = vi.fn();

		await (plugin as any).snapshotCurrentMarkdownView(view);

		expect(snapshotMocks.suppressNextAutoSnapshot).toHaveBeenCalledWith("notes/example.md");
		expect(save).toHaveBeenCalledTimes(1);
		expect(snapshotMocks.snapshotFileNow).toHaveBeenCalledWith(file, plugin);
	});

	it("cleans up stale history view registration before registering again", () => {
		const detachLeavesOfType = vi.fn();
		const unregisterView = vi.fn();
		const registerView = vi.fn();

		const plugin = new EmanatePlugin();
		(plugin as any).app = {
			workspace: {
				detachLeavesOfType,
			},
			viewRegistry: {
				unregisterView,
			},
		};
		(plugin as any).registerView = registerView;

		(plugin as any).registerHistoryView();

		expect(detachLeavesOfType).toHaveBeenCalledWith("emanate-history");
		expect(unregisterView).toHaveBeenCalledWith("emanate-history");
		expect(registerView).toHaveBeenCalledTimes(1);
		expect(registerView.mock.calls[0][0]).toBe("emanate-history");
	});

	it("rerenders an existing history leaf when reopening the history view", async () => {
		const render = vi.fn(async () => {});
		const setSourceFile = vi.fn();
		const file = { path: "notes/example.md" };
		const leaf = {
			view: {
				getViewType: () => "emanate-history",
				render,
				setSourceFile,
			},
		};
		const revealLeaf = vi.fn();

		const plugin = new EmanatePlugin();
		(plugin as any).app = {
			workspace: {
				getLeavesOfType: vi.fn(() => [leaf]),
				getRightLeaf: vi.fn(),
				getActiveFile: vi.fn(() => file),
				revealLeaf,
			},
		};

		await plugin.activateHistoryView();

		expect(revealLeaf).toHaveBeenCalledWith(leaf);
		expect(setSourceFile).toHaveBeenCalledWith(file);
		expect(render).toHaveBeenCalledTimes(1);
	});
});
