import { ItemView, WorkspaceLeaf, Notice, TFile } from "obsidian";
import * as Diff from "diff";
import type { EmanatePluginLike } from "./types";
import { getEventLineage, detectForks, observeStoreChanges, type StoredEvent } from "./store";

export const HISTORY_VIEW_TYPE = "emanate-history";

type ViewMode = "diff-current" | "diff-previous";

export class HistoryView extends ItemView {
	plugin: EmanatePluginLike;
	selectedEventId: string | null = null;
	viewMode: ViewMode = "diff-current";
	private sourceFilePath: string | null = null;
	private removeStoreListener: (() => void) | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: EmanatePluginLike) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return HISTORY_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Emanate History";
	}

	getIcon(): string {
		return "history";
	}

	async onOpen() {
		this.setSourceFile(this.app.workspace.getActiveFile());
		this.render();
		this.removeStoreListener?.();
		this.removeStoreListener = observeStoreChanges((change) => {
			if (!change.filePath || !this.sourceFilePath || change.filePath !== this.sourceFilePath) return;
			void this.render();
		});
		this.plugin.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				this.setSourceFile(file);
				this.selectedEventId = null;
				this.viewMode = "diff-current";
				this.render();
			})
		);
		this.plugin.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				this.setSourceFile(this.getFileFromLeaf(leaf));
				this.selectedEventId = null;
				this.viewMode = "diff-current";
				this.render();
			})
		);
	}

	async onClose() {
		this.removeStoreListener?.();
		this.removeStoreListener = null;
	}

	setSourceFile(file: TFile | null): void {
		if (file) {
			this.sourceFilePath = file.path;
		}
	}

	private getFileFromLeaf(leaf: WorkspaceLeaf | null): TFile | null {
		const candidate = (leaf?.view as { file?: unknown } | undefined)?.file;
		if (candidate instanceof TFile) return candidate;
		if (
			candidate &&
			typeof candidate === "object" &&
			typeof (candidate as { path?: unknown }).path === "string" &&
			typeof (candidate as { basename?: unknown }).basename === "string"
		) {
			return candidate as TFile;
		}
		return null;
	}

	private resolveSourceFile(): TFile | null {
		const activeFile = this.app.workspace.getActiveFile();
		if (activeFile) {
			this.setSourceFile(activeFile);
			return activeFile;
		}

		const activeLeafFile = this.getFileFromLeaf(this.app.workspace.activeLeaf);
		if (activeLeafFile) {
			this.setSourceFile(activeLeafFile);
			return activeLeafFile;
		}

		const recentLeafFile = this.getFileFromLeaf(this.app.workspace.getMostRecentLeaf());
		if (recentLeafFile) {
			this.setSourceFile(recentLeafFile);
			return recentLeafFile;
		}

		if (!this.sourceFilePath) return null;

		const file = this.app.vault.getAbstractFileByPath(this.sourceFilePath);
		return file instanceof TFile ? file : null;
	}

	async render() {
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass("emanate-history");

		// Split layout: scrollable list on top, fixed detail panel on bottom
		const listContainer = container.createEl("div", { cls: "emanate-history-list" });
		const detailContainer = container.createEl("div", { cls: "emanate-history-detail" });

		const file = this.resolveSourceFile();
		if (!file) {
			listContainer.createEl("p", { text: "Open a note to see its version history." });
			return;
		}

		const chain = getEventLineage(file.path, { includeMoveTombstones: false });

		if (chain.length === 0) {
			listContainer.createEl("p", { text: "No snapshots yet for this note." });
			listContainer.createEl("p", {
				text: "Snapshots are created automatically when you edit. Make sure a private key is set in settings.",
				cls: "emanate-hint",
			});
			return;
		}

		// Header
		const header = listContainer.createEl("div", { cls: "emanate-history-header" });
		header.createEl("span", {
			text: `${chain.length} snapshot${chain.length === 1 ? "" : "s"}`,
			cls: "emanate-snapshot-count",
		});

		// Detect forks
		const forks = detectForks(file.path);
		if (forks.length > 0) {
			const forkBanner = listContainer.createEl("div", { cls: "emanate-fork-banner" });
			forkBanner.createEl("span", {
				text: "Fork detected",
				cls: "emanate-fork-label",
			});
			forkBanner.createEl("span", {
				text: ` — ${forks.length} branch${forks.length > 1 ? "es" : ""} diverged. This note was edited concurrently.`,
				cls: "emanate-fork-desc",
			});
		}

		// Build a set of fork child event IDs for quick lookup
		const forkChildIds = new Set<string>();
		for (const fork of forks) {
			for (const child of fork.children) {
				forkChildIds.add(child.id);
			}
		}

		// Snapshot list (newest first)
		const list = listContainer.createEl("div", { cls: "emanate-snapshot-list" });
		const reversed = [...chain].reverse();

		for (const event of reversed) {
			const isForkChild = forkChildIds.has(event.id);
			const itemClasses = [
				"emanate-snapshot-item",
				event.id === this.selectedEventId ? "emanate-selected" : "",
				isForkChild ? "emanate-fork-child" : "",
			].filter(Boolean).join(" ");

			const item = list.createEl("div", { cls: itemClasses });

			item.addEventListener("click", () => {
				if (this.selectedEventId === event.id) {
					this.selectedEventId = null;
				} else {
					this.selectedEventId = event.id;
					this.viewMode = "diff-current";
				}
				this.render();
			});

			const meta = item.createEl("div", { cls: "emanate-snapshot-meta" });

			const date = new Date(event.created_at * 1000);
			const timeStr = date.toLocaleString(undefined, {
				month: "short",
				day: "numeric",
				hour: "2-digit",
				minute: "2-digit",
			});

			meta.createEl("span", { text: timeStr, cls: "emanate-snapshot-time" });

			if (isForkChild) {
				meta.createEl("span", { text: "fork", cls: "emanate-badge emanate-badge-fork" });
			}

			if (event.broadcast) {
				meta.createEl("span", { text: "Published", cls: "emanate-badge emanate-badge-broadcast" });
			}

			item.createEl("div", {
				text: event.id.slice(0, 8) + "...",
				cls: "emanate-snapshot-id",
			});

			// Show chain link indicator
			const eTag = event.tags.find((t) => t[0] === "e");
			if (eTag) {
				item.createEl("div", {
					text: `chains to ${eTag[1].slice(0, 8)}...`,
					cls: "emanate-chain-link",
				});
			}
		}

		// Detail area (fixed bottom panel)
		if (this.selectedEventId) {
			const selected = chain.find((e) => e.id === this.selectedEventId);
			if (selected) {
				this.renderDetail(detailContainer, selected, chain, file);
			}
		}
	}

	renderDetail(container: HTMLElement, event: StoredEvent, chain: StoredEvent[], file: TFile) {
		const detail = container.createEl("div", { cls: "emanate-preview" });

		// Header
		const detailHeader = detail.createEl("div", { cls: "emanate-preview-header" });
		const date = new Date(event.created_at * 1000);
		detailHeader.createEl("span", {
			text: `Snapshot from ${date.toLocaleString()}`,
			cls: "emanate-preview-title",
		});

		const actions = detailHeader.createEl("div", { cls: "emanate-preview-actions" });

		// Diff with current button
		const diffCurrentBtn = actions.createEl("button", {
			text: "Diff current",
			cls: this.viewMode === "diff-current" ? "mod-cta" : "",
		});
		diffCurrentBtn.addEventListener("click", async () => {
			this.viewMode = "diff-current";
			this.render();
		});

		// Diff with previous button (if there's a previous version)
		const idx = chain.findIndex((e) => e.id === event.id);
		if (idx > 0) {
			const diffPrevBtn = actions.createEl("button", {
				text: "Diff prev",
				cls: this.viewMode === "diff-previous" ? "mod-cta" : "",
			});
			diffPrevBtn.addEventListener("click", () => {
				this.viewMode = "diff-previous";
				this.render();
			});
		}

		// Restore + copy buttons
		const restoreBtn = actions.createEl("button", {
			text: "Restore",
		});
		restoreBtn.addEventListener("click", async () => {
			await this.restoreVersion(event, file);
		});

		const copyIdBtn = actions.createEl("button", { text: "Copy ID" });
		copyIdBtn.addEventListener("click", () => {
			navigator.clipboard.writeText(event.id);
			new Notice("Event ID copied");
		});

		// Render content based on mode
		const contentEl = detail.createEl("div", { cls: "emanate-preview-content" });

		if (this.viewMode === "diff-current") {
			this.renderDiffWithCurrent(contentEl, event, file);
		} else if (this.viewMode === "diff-previous") {
			const idx = chain.findIndex((e) => e.id === event.id);
			if (idx > 0) {
				this.renderDiffBetween(contentEl, chain[idx - 1].content, event.content);
			}
		}
	}

	async renderDiffWithCurrent(container: HTMLElement, event: StoredEvent, file: TFile) {
		const currentContent = await this.app.vault.read(file);
		// Strip frontmatter from current
		let currentBody = currentContent;
		const fmMatch = currentBody.match(/^---\n[\s\S]*?\n---\n?/);
		if (fmMatch) {
			currentBody = currentBody.slice(fmMatch[0].length);
		}
		currentBody = currentBody.trim();

		this.renderDiffBetween(container, event.content, currentBody);
	}

	renderDiffBetween(container: HTMLElement, oldText: string, newText: string) {
		const changes = Diff.diffLines(oldText, newText);

		// Stats
		let added = 0;
		let removed = 0;
		for (const change of changes) {
			if (change.added) added += change.count ?? 0;
			if (change.removed) removed += change.count ?? 0;
		}

		const stats = container.createEl("div", { cls: "emanate-diff-stats" });
		if (added > 0) stats.createEl("span", { text: `+${added} lines`, cls: "emanate-diff-added" });
		if (removed > 0) stats.createEl("span", { text: `-${removed} lines`, cls: "emanate-diff-removed" });
		if (added === 0 && removed === 0) stats.createEl("span", { text: "No changes", cls: "emanate-diff-unchanged" });

		// Diff output
		const diffEl = container.createEl("div", { cls: "emanate-diff-output" });

		for (const change of changes) {
			const lines = (change.value.endsWith("\n") ? change.value.slice(0, -1) : change.value).split("\n");

			for (const line of lines) {
				const lineEl = diffEl.createEl("div", { cls: "emanate-diff-line" });

				if (change.added) {
					lineEl.addClass("emanate-diff-line-add");
					lineEl.createEl("span", { text: "+", cls: "emanate-diff-marker" });
					lineEl.createEl("span", { text: line });
				} else if (change.removed) {
					lineEl.addClass("emanate-diff-line-remove");
					lineEl.createEl("span", { text: "-", cls: "emanate-diff-marker" });
					lineEl.createEl("span", { text: line });
				} else {
					lineEl.createEl("span", { text: " ", cls: "emanate-diff-marker" });
					lineEl.createEl("span", { text: line, cls: "emanate-diff-context" });
				}
			}
		}
	}

	async restoreVersion(event: StoredEvent, file: TFile) {
		const currentContent = await this.app.vault.read(file);

		let frontmatter = "";
		const fmMatch = currentContent.match(/^---\n[\s\S]*?\n---\n?/);
		if (fmMatch) {
			frontmatter = fmMatch[0];
		}

		const restored = frontmatter + event.content;
		await this.app.vault.modify(file, restored);

		new Notice(`Restored version from ${new Date(event.created_at * 1000).toLocaleString()}`);
		this.render();
	}
}
