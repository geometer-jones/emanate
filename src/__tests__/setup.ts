import { vi } from "vitest";

vi.mock("obsidian", () => ({
	App: class {},
	Modal: class {},
	Notice: class { constructor() {} },
	PluginSettingTab: class {},
	Setting: class {},
	ItemView: class {},
	WorkspaceLeaf: class {},
	TFile: class {},
	requestUrl: async () => ({ status: 200, json: {} }),
}));
