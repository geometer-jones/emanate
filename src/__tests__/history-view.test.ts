import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const noticeMock = vi.hoisted(() => vi.fn());
const storeMocks = vi.hoisted(() => ({
	getEventLineage: vi.fn(() => []),
	detectForks: vi.fn(() => []),
	observeStoreChanges: vi.fn(),
}));

vi.mock("obsidian", () => ({
	Notice: class {
		constructor(message?: string) {
			noticeMock(message);
		}
	},
	ItemView: class {
		app: any;
		containerEl: any;
		constructor(public leaf?: unknown) {}
	},
	WorkspaceLeaf: class {},
	TFile: class {},
}));

vi.mock("../store", () => storeMocks);

import { HistoryView } from "../history-view";
import { getEventLineage, detectForks } from "../store";
import type { StoredEvent } from "../store";

class FakeElement {
	tag: string;
	text = "";
	cls = "";
	children: FakeElement[] = [];
	listeners: Record<string, Array<(...args: unknown[]) => unknown>> = {};

	constructor(tag: string, options?: { text?: string; cls?: string }) {
		this.tag = tag;
		this.text = options?.text ?? "";
		this.cls = options?.cls ?? "";
	}

	createEl(tag: string, options?: { text?: string; cls?: string }): FakeElement {
		const child = new FakeElement(tag, options);
		this.children.push(child);
		return child;
	}

	addEventListener(type: string, handler: (...args: unknown[]) => unknown): void {
		if (!this.listeners[type]) {
			this.listeners[type] = [];
		}
		this.listeners[type].push(handler);
	}

	addClass(name: string): void {
		this.cls = this.cls ? `${this.cls} ${name}` : name;
	}

	empty(): void {
		this.children = [];
	}

	findByTag(tag: string): FakeElement[] {
		const matches: FakeElement[] = [];
		if (this.tag === tag) matches.push(this);
		for (const child of this.children) {
			matches.push(...child.findByTag(tag));
		}
		return matches;
	}

	findByClass(cls: string): FakeElement[] {
		const matches: FakeElement[] = [];
		if (this.cls.split(" ").includes(cls)) matches.push(this);
		for (const child of this.children) {
			matches.push(...child.findByClass(cls));
		}
		return matches;
	}

	findButton(text: string): FakeElement | undefined {
		return this.findByTag("button").find((button) => button.text === text);
	}

	async click(): Promise<void> {
		for (const handler of this.listeners.click ?? []) {
			await handler();
		}
	}
}

function makeEvent(overrides: Partial<StoredEvent> = {}): StoredEvent {
	return {
		id: "evt-12345678",
		pubkey: "pubkey",
		kind: 1,
		content: "snapshot body",
		created_at: 1_700_000_000,
		sig: "sig",
		tags: [],
		file_path: "notes/test.md",
		source: "local",
		seen_on: [],
		broadcast: false,
		is_materialized: true,
		is_temporary: false,
		feed_scope: null,
		...overrides,
	};
}

describe("history view buttons", () => {
	const clipboardWriteText = vi.fn();

	beforeEach(() => {
		noticeMock.mockReset();
		clipboardWriteText.mockReset();
		storeMocks.getEventLineage.mockReset();
		storeMocks.getEventLineage.mockReturnValue([]);
		storeMocks.detectForks.mockReset();
		storeMocks.detectForks.mockReturnValue([]);
		storeMocks.observeStoreChanges.mockReset();
		Object.defineProperty(globalThis, "navigator", {
			value: { clipboard: { writeText: clipboardWriteText } },
			configurable: true,
			writable: true,
		});
	});

	afterEach(() => {
		delete (globalThis as { navigator?: unknown }).navigator;
	});

	it("renders only the requested actions when a previous snapshot exists", () => {
		const view = new HistoryView({} as any, {} as any);
		const container = new FakeElement("div");
		const event = makeEvent();
		const chain = [makeEvent({ id: "evt-prev", content: "previous body" }), event];

		vi.spyOn(view, "renderDiffWithCurrent").mockImplementation(async () => {});
		vi.spyOn(view, "renderDiffBetween").mockImplementation(() => {});

		view.renderDetail(container as any, event, chain, { path: "notes/test.md" } as any);

		const labels = container.findByTag("button").map((button) => button.text);
		expect(labels).toEqual(["Diff current", "Diff prev", "Restore", "Copy ID"]);
	});

	it("wires the four buttons to their expected behaviors", async () => {
		const view = new HistoryView({} as any, {} as any);
		const container = new FakeElement("div");
		const event = makeEvent();
		const file = { path: "notes/test.md" };
		const chain = [makeEvent({ id: "evt-prev", content: "previous body" }), event];

		const renderSpy = vi.spyOn(view, "render").mockImplementation(async () => {});
		const restoreSpy = vi.spyOn(view, "restoreVersion").mockImplementation(async () => {});
		const diffCurrentSpy = vi.spyOn(view, "renderDiffWithCurrent").mockImplementation(async () => {});
		const diffBetweenSpy = vi.spyOn(view, "renderDiffBetween").mockImplementation(() => {});

		view.renderDetail(container as any, event, chain, file as any);

		const diffCurrentButton = container.findButton("Diff current");
		const diffPrevButton = container.findButton("Diff prev");
		const restoreButton = container.findButton("Restore");
		const copyIdButton = container.findButton("Copy ID");

		expect(diffCurrentButton).toBeDefined();
		expect(diffPrevButton).toBeDefined();
		expect(restoreButton).toBeDefined();
		expect(copyIdButton).toBeDefined();
		expect(diffCurrentSpy).toHaveBeenCalledTimes(1);

		view.viewMode = "diff-previous";
		await diffCurrentButton!.click();
		expect(view.viewMode).toBe("diff-current");
		expect(renderSpy).toHaveBeenCalledTimes(1);

		await diffPrevButton!.click();
		expect(view.viewMode).toBe("diff-previous");
		expect(renderSpy).toHaveBeenCalledTimes(2);

		await restoreButton!.click();
		expect(restoreSpy).toHaveBeenCalledWith(event, file);

		await copyIdButton!.click();
		expect(clipboardWriteText).toHaveBeenCalledWith(event.id);
		expect(noticeMock).toHaveBeenCalledWith("Event ID copied");

		expect(diffBetweenSpy).not.toHaveBeenCalled();
	});

	it("rerenders when the tracked file receives a new snapshot", async () => {
		let storeListener: ((change: { filePath: string | null }) => void) | null = null;
		storeMocks.observeStoreChanges.mockImplementation((listener) => {
			storeListener = listener;
			return vi.fn();
		});

		const file = { path: "notes/test.md" };
		const plugin = { registerEvent: vi.fn() };
		const view = new HistoryView({} as any, plugin as any);
		view.app = {
			workspace: {
				getActiveFile: vi.fn(() => file),
				on: vi.fn(() => ({ off: vi.fn() })),
			},
		} as any;

		const renderSpy = vi.spyOn(view, "render").mockImplementation(async () => {});

		await view.onOpen();
		expect(renderSpy).toHaveBeenCalledTimes(1);
		expect(storeListener).not.toBeNull();

		storeListener?.({ filePath: file.path });
		expect(renderSpy).toHaveBeenCalledTimes(2);

		storeListener?.({ filePath: "notes/other.md" });
		expect(renderSpy).toHaveBeenCalledTimes(2);
	});

	it("unsubscribes from store updates on close", async () => {
		const unsubscribe = vi.fn();
		storeMocks.observeStoreChanges.mockReturnValue(unsubscribe);

		const file = { path: "notes/test.md" };
		const plugin = { registerEvent: vi.fn() };
		const view = new HistoryView({} as any, plugin as any);
		view.app = {
			workspace: {
				getActiveFile: vi.fn(() => file),
				on: vi.fn(() => ({ off: vi.fn() })),
			},
		} as any;

		vi.spyOn(view, "render").mockImplementation(async () => {});

		await view.onOpen();
		await view.onClose();

		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("renders a readable published chip for broadcast snapshots", async () => {
		const view = new HistoryView({} as any, {} as any);
		const content = new FakeElement("div");
		view.containerEl = { children: [new FakeElement("div"), content] } as any;
		view.app = {
			workspace: {
				getActiveFile: () => ({ path: "notes/test.md" }),
				activeLeaf: null,
				getMostRecentLeaf: () => null,
			},
			vault: {
				getAbstractFileByPath: () => null,
			},
		} as any;

		vi.mocked(getEventLineage).mockReturnValue([makeEvent({ broadcast: true })]);
		vi.mocked(detectForks).mockReturnValue([]);

		await view.render();

		const labels = content.findByTag("span").map((span) => span.text);
		expect(labels).toContain("Published");
	});

	it("does not display the event kind in the snapshot list", async () => {
		const view = new HistoryView({} as any, {} as any);
		const content = new FakeElement("div");
		view.containerEl = { children: [new FakeElement("div"), content] } as any;
		view.app = {
			workspace: {
				getActiveFile: () => ({ path: "notes/test.md" }),
				activeLeaf: null,
				getMostRecentLeaf: () => null,
			},
			vault: {
				getAbstractFileByPath: () => null,
			},
		} as any;

		vi.mocked(getEventLineage).mockReturnValue([makeEvent({ kind: 1, broadcast: true })]);
		vi.mocked(detectForks).mockReturnValue([]);

		await view.render();

		const labels = content.findByTag("span").map((span) => span.text);
		expect(labels).not.toContain("Kind 1");
	});

	it("renders the event id on its own line below the snapshot meta", async () => {
		const view = new HistoryView({} as any, {} as any);
		const content = new FakeElement("div");
		view.containerEl = { children: [new FakeElement("div"), content] } as any;
		view.app = {
			workspace: {
				getActiveFile: () => ({ path: "notes/test.md" }),
				activeLeaf: null,
				getMostRecentLeaf: () => null,
			},
			vault: {
				getAbstractFileByPath: () => null,
			},
		} as any;

		vi.mocked(getEventLineage).mockReturnValue([makeEvent({ id: "abcdef1234567890", broadcast: true })]);
		vi.mocked(detectForks).mockReturnValue([]);

		await view.render();

		const idElements = content.findByClass("emanate-snapshot-id");
		expect(idElements).toHaveLength(1);
		expect(idElements[0]?.tag).toBe("div");
		expect(idElements[0]?.text).toBe("abcdef12...");
	});

	it("renders lineage history for a renamed note using previous links across paths", async () => {
		const view = new HistoryView({} as any, {} as any);
		const content = new FakeElement("div");
		view.containerEl = { children: [new FakeElement("div"), content] } as any;
		view.app = {
			workspace: {
				getActiveFile: () => ({ path: "notes/new.md" }),
				activeLeaf: null,
				getMostRecentLeaf: () => null,
			},
			vault: {
				getAbstractFileByPath: () => null,
			},
		} as any;

		vi.mocked(getEventLineage).mockReturnValue([
			makeEvent({ id: "old-path", file_path: "notes/old.md" }),
			makeEvent({ id: "new-path", file_path: "notes/new.md" }),
		]);
		vi.mocked(detectForks).mockReturnValue([]);

		await view.render();

		const labels = content.findByTag("span").map((span) => span.text);
		expect(labels).toContain("2 snapshots");
	});
});
