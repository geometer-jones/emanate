import { ItemView, Notice, TFile, WorkspaceLeaf } from "obsidian";
import type { EmanatePluginLike } from "./types";
import { basenameFromPath, isTombstoneEvent } from "./events";
import {
	getLatestKnownEventsPerFile,
	getLatestNonTombstoneEvent,
	observeStoreChanges,
	purgeEventsByPath,
	type StoredEvent,
} from "./store";
import { snapshotFileNow, suppressNextAutoSnapshot } from "./snapshot";

export const GRAVEYARD_VIEW_TYPE = "emanate-graveyard";

interface GraveyardEntry {
	path: string;
	tombstone: StoredEvent;
	previousLive: StoredEvent | null;
}

export class GraveyardView extends ItemView {
	plugin: EmanatePluginLike;
	private removeStoreListener: (() => void) | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: EmanatePluginLike) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return GRAVEYARD_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Emanate Graveyard";
	}

	getIcon(): string {
		return "archive";
	}

	async onOpen() {
		await this.render();
		this.removeStoreListener?.();
		this.removeStoreListener = observeStoreChanges(() => {
			void this.render();
		});
	}

	async onClose() {
		this.removeStoreListener?.();
		this.removeStoreListener = null;
	}

	async render() {
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass("emanate-graveyard");

		const entries = this.getEntries();
		const header = container.createEl("div", { cls: "emanate-graveyard-header" });
		header.createEl("h2", { text: "Graveyard" });
		header.createEl("p", {
			text: entries.length === 0
				? "No deleted notes."
				: `${entries.length} tombstone${entries.length === 1 ? "" : "s"} available for restore.`,
			cls: "emanate-hint",
		});

		if (entries.length === 0) {
			return;
		}

		const list = container.createEl("div", { cls: "emanate-graveyard-list" });
		for (const entry of entries) {
			this.renderEntry(list, entry);
		}
	}

	private getEntries(): GraveyardEntry[] {
		return getLatestKnownEventsPerFile()
			.filter((event) => event.file_path && isTombstoneEvent(event))
			.map((tombstone) => ({
				path: tombstone.file_path!,
				tombstone,
				previousLive: getLatestNonTombstoneEvent(tombstone.file_path!),
			}))
			.sort((a, b) => b.tombstone.created_at - a.tombstone.created_at);
	}

	private renderEntry(container: HTMLElement, entry: GraveyardEntry): void {
		const item = container.createEl("div", { cls: "emanate-graveyard-item" });
		const meta = item.createEl("div", { cls: "emanate-graveyard-meta" });

		meta.createEl("div", {
			text: entry.path,
			cls: "emanate-graveyard-path",
		});
		meta.createEl("div", {
			text: `Deleted ${new Date(entry.tombstone.created_at * 1000).toLocaleString()}`,
			cls: "emanate-graveyard-time",
		});

		if (entry.previousLive) {
			const preview = entry.previousLive.content.trim().split("\n")[0] || basenameFromPath(entry.path);
			meta.createEl("div", {
				text: preview,
				cls: "emanate-graveyard-preview",
			});
		} else {
			meta.createEl("div", {
				text: "No restorable snapshot body available.",
				cls: "emanate-graveyard-preview",
			});
		}

		const actions = item.createEl("div", { cls: "emanate-graveyard-actions" });
		const restoreBtn = actions.createEl("button", { text: "Restore" });
		const copyBtn = actions.createEl("button", { text: "Copy" });
		const purgeBtn = actions.createEl("button", { text: "Purge" });

		const hasRestorableBody = !!entry.previousLive;
		restoreBtn.toggleAttribute("disabled", !hasRestorableBody);
		copyBtn.toggleAttribute("disabled", !hasRestorableBody);

		restoreBtn.addEventListener("click", () => {
			void this.restoreEntry(entry);
		});
		copyBtn.addEventListener("click", () => {
			void this.copyEntry(entry);
		});
		purgeBtn.addEventListener("click", () => {
			this.purgeEntry(entry);
		});
	}

	private async restoreEntry(entry: GraveyardEntry): Promise<void> {
		if (!entry.previousLive) {
			new Notice("No live snapshot is available to restore.");
			return;
		}

		if (this.app.vault.getAbstractFileByPath(entry.path)) {
			new Notice("The original path already exists. Use Copy instead.");
			return;
		}

		try {
			const restoredFile = await this.createFileWithoutAutoSnapshot(entry.path, entry.previousLive.content);
			const synced = await snapshotFileNow(restoredFile, this.plugin);
			new Notice(
				synced
					? `Restored ${entry.path}`
					: `Restored ${entry.path} locally. Publish or snapshot it to sync the restore.`
			);
			await this.render();
		} catch (e) {
			new Notice(`Restore failed: ${(e as Error).message}`);
		}
	}

	private async copyEntry(entry: GraveyardEntry): Promise<void> {
		if (!entry.previousLive) {
			new Notice("No live snapshot is available to copy.");
			return;
		}

		const copyPath = this.findAvailableCopyPath(entry.path);
		try {
			const copyFile = await this.createFileWithoutAutoSnapshot(copyPath, entry.previousLive.content);
			const synced = await snapshotFileNow(copyFile, this.plugin);
			new Notice(
				synced
					? `Copied to ${copyPath}`
					: `Copied to ${copyPath} locally. Publish or snapshot it to sync the copy.`
			);
		} catch (e) {
			new Notice(`Copy failed: ${(e as Error).message}`);
		}
	}

	private purgeEntry(entry: GraveyardEntry): void {
		const confirmed = window.confirm(
			`Purge ${entry.path} from the local Emanate store?\n\nPublished relay copies may still exist and can reappear on future syncs.`
		);
		if (!confirmed) return;

		purgeEventsByPath(entry.path);
		new Notice(`Purged local graveyard record for ${entry.path}`);
		void this.render();
	}

	private async createFileWithoutAutoSnapshot(filePath: string, content: string): Promise<TFile> {
		await this.ensureParentFolders(filePath);
		suppressNextAutoSnapshot(filePath);
		return this.app.vault.create(filePath, content);
	}

	private async ensureParentFolders(filePath: string): Promise<void> {
		const lastSlash = filePath.lastIndexOf("/");
		if (lastSlash <= 0) return;

		const dir = filePath.slice(0, lastSlash);
		const parts = dir.split("/");
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			if (!this.app.vault.getAbstractFileByPath(current)) {
				try {
					await this.app.vault.createFolder(current);
				} catch {
					// Folder may have been created concurrently.
				}
			}
		}
	}

	private findAvailableCopyPath(originalPath: string): string {
		const extMatch = originalPath.match(/(\.[^./]+)$/);
		const ext = extMatch?.[1] ?? "";
		const base = ext ? originalPath.slice(0, -ext.length) : originalPath;
		let candidate = `${base} copy${ext}`;
		let index = 2;
		while (this.app.vault.getAbstractFileByPath(candidate)) {
			candidate = `${base} copy ${index}${ext}`;
			index++;
		}
		return candidate;
	}
}
