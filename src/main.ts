import { MarkdownView, Notice, Plugin, TFile } from "obsidian";
import {
	type EmanateSettings,
	DEFAULT_SETTINGS,
	EmanateSettingTab,
	clampSyncIntervalMinutes,
	clampSnapshotDelay,
	getAllRelayUrls,
	getPubkeyFromSettings,
	getOutboxRelays,
	isEncryptedKey,
	parsePrivateKey,
} from "./settings";
import { buildEventTemplate, buildTombstoneTemplate, isTombstoneEvent } from "./events";
import { signEvent } from "./signer";
import { publishToRelays } from "./relay";
import { initStore, closeStore, saveEvent, markBroadcast, getLatestPublishedEvent, getEventCount, getFileCount, pruneEvents, pruneAllTemporaryEvents, dematerializeByPath, getLatestEvent, keepEventsByPath } from "./store";
import { HISTORY_VIEW_TYPE, HistoryView } from "./history-view";
import { GRAVEYARD_VIEW_TYPE, GraveyardView } from "./graveyard-view";
import { startRelayStatusPolling, stopRelayStatusPolling } from "./relay-status";
import { startAutoSnapshot, stopAutoSnapshot, snapshotRename, bootScan, snapshotFileNow, suppressNextAutoSnapshot } from "./snapshot";
import { startCheckpointScheduler, stopCheckpointScheduler, createCheckpoint } from "./checkpoint";
import { performSync, startSyncScheduler, stopSyncScheduler, syncOnStartup } from "./sync";
import { processAssets } from "./blossom";
import { consumeDeleteTombstoneSuppression, suppressNextDeleteTombstone } from "./delete-guard";

const _default = class EmanatePlugin extends Plugin {
	settings: EmanateSettings = DEFAULT_SETTINGS;
	statusBarItem: HTMLElement | null = null;
	private historyRibbon: HTMLElement | null = null;
	private historyRibbonNoRelaysState: boolean | null = null;
	private historyRibbonObserver: MutationObserver | null = null;
	private gcInterval: ReturnType<typeof setInterval> | null = null;

	async onload() {
		await this.loadSettings();

		await initStore(this);

		pruneEvents(this.settings.gcRetentionDays * 24 * 60 * 60);

		this.startAutoGc();

		// Register history view
		this.registerHistoryView();
		this.registerGraveyardView();

		// Ribbon icons
		this.renderHistoryRibbon(false);
		this.updateRibbonBadge();
		setTimeout(() => this.updateRibbonBadge(), 800);
		this.registerDomEvent(window, "focus", () => this.updateRibbonBadge());
		this.startHistoryRibbonObserver();

		// Status bar
		this.statusBarItem = this.addStatusBarItem();
		this.updateStatusBar();

		// Commands
		this.addCommand({
			id: "publish",
			name: "Publish note to Nostr",
			callback: () => this.publishNote(),
		});

		this.addCommand({
			id: "snapshot-current-file",
			name: "Snapshot current file",
			checkCallback: (checking) => {
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (!view?.file) return false;
				if (!checking) {
					void this.snapshotCurrentMarkdownView(view);
				}
				return true;
			},
			hotkeys: [{ modifiers: ["Mod"], key: "s" }],
		});

		this.addCommand({
			id: "show-history",
			name: "Show version history",
			callback: () => this.activateHistoryView(),
		});

		this.addCommand({
			id: "test-relays",
			name: "Test all relay connections",
			callback: () => this.testAllRelays(),
		});

		this.addCommand({
			id: "garbage-collect",
			name: "Garbage collect temporary events",
			callback: () => this.garbageCollect(),
		});

		this.addCommand({
			id: "create-checkpoint",
			name: "Create timing checkpoint",
			callback: () => {
				this.ensureSigningKeyAvailable()
					.then((available) => {
						if (!available) return false;
						return createCheckpoint(this);
					})
					.then((created) => {
						if (created) {
							new Notice("Checkpoint created.");
						}
					})
					.catch((e) => {
						new Notice(`Checkpoint failed: ${(e as Error).message}`);
					});
			},
		});

		this.addCommand({
			id: "sync",
			name: "Sync with relay",
			callback: () => this.runSync(),
		});

		this.addCommand({
			id: "open-graveyard",
			name: "Open graveyard",
			callback: () => this.activateGraveyardView(),
		});

		// Settings tab
		this.addSettingTab(new EmanateSettingTab(this.app, this));

		// Start auto-snapshot
		startAutoSnapshot(this);

		// Boot scan: snapshot any files that are stale or missing
		bootScan(this);

		// Start daily checkpoint scheduler
		startCheckpointScheduler(this);

		// Start auto-sync scheduler if enabled
		if (this.settings.autoSync) {
			startSyncScheduler(this);
		}

		// Sync on startup if enabled
		if (this.settings.syncOnStartup) {
			syncOnStartup(this);
		}

		// Start relay status polling
		startRelayStatusPolling(this);

		// Watch for vault file renames — snapshot at new path, chain to old
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
			if (file instanceof TFile && file.path.endsWith(".md")) {
				snapshotRename(file, oldPath, this);
			}
		}));

		// Watch for vault file deletions
		this.registerEvent(this.app.vault.on("delete", (file) => {
			if (file instanceof TFile && file.path.endsWith(".md")) {
				void this.handleDeletedFile(file);
			}
		}));
	}

	onunload() {
		this.stopAutoGc();
		this.historyRibbon = null;
		this.historyRibbonNoRelaysState = null;
		this.stopHistoryRibbonObserver();
		stopAutoSnapshot(this);
		stopCheckpointScheduler();
		stopSyncScheduler();
		stopRelayStatusPolling();
		this.app.workspace.detachLeavesOfType(HISTORY_VIEW_TYPE);
		this.app.workspace.detachLeavesOfType(GRAVEYARD_VIEW_TYPE);
		const viewRegistry = (this.app as { viewRegistry?: { unregisterView?: (type: string) => void } }).viewRegistry;
		if (typeof viewRegistry?.unregisterView === "function") {
			try {
				viewRegistry.unregisterView(HISTORY_VIEW_TYPE);
			} catch {}
			try {
				viewRegistry.unregisterView(GRAVEYARD_VIEW_TYPE);
			} catch {}
		}
		closeStore();
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		this.settings.syncIntervalMinutes = clampSyncIntervalMinutes(this.settings.syncIntervalMinutes);
		this.settings.snapshotDelay = clampSnapshotDelay(this.settings.snapshotDelay);
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.updateStatusBar();
		this.updateRibbonBadge();
	}

	updateStatusBar() {
		if (!this.statusBarItem) return;
		const pubkey = getPubkeyFromSettings(this.settings);
		const events = getEventCount();
		const files = getFileCount();
		if (pubkey) {
			this.statusBarItem.setText(`Nostr: ${pubkey.slice(0, 8)}... | ${events} snapshots across ${files} files`);
		} else {
			this.statusBarItem.setText(`Nostr: not configured | ${events} snapshots`);
		}
	}

	private collectExactHistoryRibbonIcons(): HTMLElement[] {
		const candidates = new Set<HTMLElement>();
		for (const ribbon of document.querySelectorAll<HTMLElement>('[data-emanate-history-ribbon]')) {
			candidates.add(ribbon);
		}
		for (const selector of [
			'[aria-label="Emanate: Show History"]',
			'[data-tooltip="Emanate: Show History"]',
			'[title="Emanate: Show History"]',
		]) {
			for (const ribbon of document.querySelectorAll<HTMLElement>(selector)) {
				candidates.add(ribbon);
			}
		}
		return Array.from(candidates);
	}

	private removeHistoryRibbonIconsExcept(keep: HTMLElement | null): void {
		for (const ribbon of this.collectExactHistoryRibbonIcons()) {
			if (keep && ribbon === keep) continue;
			ribbon.remove();
		}
	}

	private renderHistoryRibbon(noRelays: boolean): void {
		this.removeHistoryRibbonIconsExcept(null);

		const ribbon = this.addRibbonIcon(
			"history",
			"Emanate: Show History",
			() => this.activateHistoryView()
		);
		ribbon.addClass("emanate-ribbon-icon");
		ribbon.setAttribute("data-emanate-history-ribbon", "managed");

		if (noRelays) {
			const warnBadge = document.createElement("div");
			warnBadge.className = "emanate-warn-badge";
			warnBadge.textContent = "⚠";
			warnBadge.setAttribute("data-emanate-warn-badge", "managed");
			warnBadge.setAttribute("aria-label", "No relays configured");
			ribbon.appendChild(warnBadge);
		}

		this.historyRibbon = ribbon;
		this.historyRibbonNoRelaysState = noRelays;
	}

	private startHistoryRibbonObserver(): void {
		if (this.historyRibbonObserver) {
			this.historyRibbonObserver.disconnect();
		}

		const root = document.body;
		if (!root) return;

		this.historyRibbonObserver = new MutationObserver(() => {
			this.updateRibbonBadge();
		});

		this.historyRibbonObserver.observe(root, {
			childList: true,
			subtree: true,
		});
	}

	private collectHistoryRibbonTargets(): HTMLElement[] {
		const candidates = new Set<HTMLElement>();

		for (const ribbon of document.querySelectorAll<HTMLElement>("[data-emanate-history-ribbon]")) {
			candidates.add(ribbon);
		}

		for (const ribbon of document.querySelectorAll<HTMLElement>(".emanate-ribbon-icon")) {
			candidates.add(ribbon);
		}

		const exactSelectors = [
			'[aria-label="Emanate: Show History"]',
			'[data-tooltip="Emanate: Show History"]',
			'[title="Emanate: Show History"]',
			'[data-command="show-history"]',
			'[data-command-id="show-history"]',
			'[data-action="show-history"]',
			'.workspace-ribbon .side-dock-ribbon-action',
			'.mod-left-ribbon .side-dock-ribbon-action',
			'.mod-right-ribbon .side-dock-ribbon-action',
		];
		for (const selector of exactSelectors) {
			for (const ribbon of document.querySelectorAll<HTMLElement>(selector)) {
				candidates.add(ribbon);
			}
		}

		// Fallback: loosely match the ribbon tooltip/label text used for this button.
		for (const ribbon of document.querySelectorAll<HTMLElement>("[aria-label], [data-tooltip], [title]")) {
			const label = [
				ribbon.getAttribute("aria-label") ?? "",
				ribbon.getAttribute("data-tooltip") ?? "",
				ribbon.getAttribute("title") ?? "",
			].join(" ");
			if (
				/show history/i.test(label) ||
				/emanate: show history/i.test(label) ||
				/show version history/i.test(label)
			) {
				candidates.add(ribbon);
			}
		}

		return Array.from(candidates);
	}

	private stopHistoryRibbonObserver(): void {
		if (!this.historyRibbonObserver) return;
		this.historyRibbonObserver.disconnect();
		this.historyRibbonObserver = null;
	}

	updateRibbonBadge() {
		const noRelays = getAllRelayUrls(this.settings).length === 0;

		if (!this.historyRibbon || !this.historyRibbon.isConnected || this.historyRibbonNoRelaysState !== noRelays) {
			this.renderHistoryRibbon(noRelays);
			return;
		}

		this.removeHistoryRibbonIconsExcept(this.historyRibbon);
	}

	async activateHistoryView() {
		const { workspace } = this.app;
		const sourceFile = workspace.getActiveFile();
		let leaf = workspace.getLeavesOfType(HISTORY_VIEW_TYPE)[0];
		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			leaf = rightLeaf!;
			await leaf.setViewState({ type: HISTORY_VIEW_TYPE, active: true });
		}
		workspace.revealLeaf(leaf);

		const view = (leaf as { view?: { getViewType?: () => string; render?: () => unknown; setSourceFile?: (file: TFile | null) => void } }).view;
		if (view?.getViewType?.() === HISTORY_VIEW_TYPE && typeof view.render === "function") {
			view.setSourceFile?.(sourceFile);
			await view.render();
		}
	}

	async activateGraveyardView() {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(GRAVEYARD_VIEW_TYPE)[0];
		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			leaf = rightLeaf!;
			await leaf.setViewState({ type: GRAVEYARD_VIEW_TYPE, active: true });
		}
		workspace.revealLeaf(leaf);

		const view = (leaf as { view?: { getViewType?: () => string; render?: () => unknown } }).view;
		if (view?.getViewType?.() === GRAVEYARD_VIEW_TYPE && typeof view.render === "function") {
			await view.render();
		}
	}

	async testAllRelays() {
		new Notice("Testing relay connections...");
		const { refreshAllRelayStatuses } = await import("./relay-status");
		await refreshAllRelayStatuses(this);
		new Notice("Relay tests complete. Check settings for results.");
	}

	garbageCollect() {
		const { pruneAllTemporaryEvents, getTemporaryEventCount } = require("./store") as typeof import("./store");
		const before = getTemporaryEventCount();
		const paths = pruneAllTemporaryEvents();
		for (const path of paths) {
			const file = this.app.vault.getAbstractFileByPath(path);
			if (file) {
				suppressNextDeleteTombstone(path);
				this.app.vault.delete(file);
			}
		}
		const after = getTemporaryEventCount();
		new Notice(`GC: collected ${paths.length} events (${before} → ${after} temporary). ${paths.length} vault files deleted.`);
	}

	// ── Auto-GC ──────────────────────────────────────────────────────

	private startAutoGc() {
		this.stopAutoGc();
		const minutes = this.settings.gcAutoIntervalMinutes;
		if (minutes <= 0) return;
		this.gcInterval = setInterval(() => {
			const paths = pruneEvents(this.settings.gcRetentionDays * 24 * 60 * 60);
			for (const path of paths) {
				const file = this.app.vault.getAbstractFileByPath(path);
				if (file) {
					suppressNextDeleteTombstone(path);
					this.app.vault.delete(file);
				}
			}
		}, minutes * 60 * 1000);
	}

	private stopAutoGc() {
		if (this.gcInterval) {
			clearInterval(this.gcInterval);
			this.gcInterval = null;
		}
	}

	private registerHistoryView() {
		this.app.workspace.detachLeavesOfType(HISTORY_VIEW_TYPE);

		const viewRegistry = (this.app as { viewRegistry?: { unregisterView?: (type: string) => void } }).viewRegistry;
		if (typeof viewRegistry?.unregisterView === "function") {
			try {
				viewRegistry.unregisterView(HISTORY_VIEW_TYPE);
			} catch {}
		}

		this.registerView(HISTORY_VIEW_TYPE, (leaf) => new HistoryView(leaf, this));
	}

	private registerGraveyardView() {
		this.app.workspace.detachLeavesOfType(GRAVEYARD_VIEW_TYPE);
		const viewRegistry = (this.app as { viewRegistry?: { unregisterView?: (type: string) => void } }).viewRegistry;
		if (typeof viewRegistry?.unregisterView === "function") {
			try {
				viewRegistry.unregisterView(GRAVEYARD_VIEW_TYPE);
			} catch {}
		}
		this.registerView(GRAVEYARD_VIEW_TYPE, (leaf) => new GraveyardView(leaf, this));
	}

	private async handleDeletedFile(file: TFile): Promise<void> {
		const filePath = file.path;
		dematerializeByPath(filePath);
		this.updateStatusBar();

		if (consumeDeleteTombstoneSuppression(filePath)) {
			return;
		}

		const pubkey = getPubkeyFromSettings(this.settings);
		const previousEvent = getLatestEvent(filePath);
		if (!pubkey || !previousEvent || previousEvent.pubkey !== pubkey || isTombstoneEvent(previousEvent)) {
			return;
		}

		if (!this.settings.privateKey) {
			new Notice("Note deleted locally. No keypair is configured, so the delete was not synced.");
			return;
		}

		if (!await this.ensureSigningKeyAvailable()) {
			new Notice("Note deleted locally. The delete was not synced.");
			return;
		}

		try {
			const relayUrl = getAllRelayUrls(this.settings)[0] ?? "";
			const template = buildTombstoneTemplate(filePath, previousEvent.id, { relayUrl });
			const result = await signEvent(template, this.settings.privateKey);
			if (!result.ok) {
				new Notice(`Delete sync failed: ${result.error}`);
				return;
			}

			saveEvent(result.event, {
				filePath,
				source: "local",
				isMaterialized: false,
			});
			keepEventsByPath(filePath);

			const outboxRelays = getOutboxRelays(this.settings);
			if (outboxRelays.length > 0) {
				publishToRelays(result.event, outboxRelays)
					.then((results) => {
						if (results.some((relayResult) => relayResult.success)) {
							markBroadcast(result.event.id);
						}
					})
					.catch((e) => console.warn("Emanate: tombstone publish failed", e));
			}

			this.updateStatusBar();
		} catch (e) {
			console.warn("Emanate: delete tombstone failed", e);
		}
	}

	async ensureSigningKeyAvailable(): Promise<boolean> {
		if (!this.settings.privateKey) {
			new Notice("No private key configured. Set it in Emanate settings.");
			return false;
		}

		if (isEncryptedKey(this.settings.privateKey)) {
			new Notice("Encrypted ncryptsec keys are no longer supported. Re-import your key as nsec or hex in Emanate settings.");
			return false;
		}

		if (!parsePrivateKey(this.settings.privateKey)) {
			new Notice("Invalid private key configured. Re-import your key in Emanate settings.");
			return false;
		}

		return true;
	}

	private async snapshotCurrentMarkdownView(view: MarkdownView): Promise<void> {
		const file = view.file;
		if (!file) {
			new Notice("No active file");
			return;
		}

		if (!await this.ensureSigningKeyAvailable()) {
			return;
		}

		try {
			suppressNextAutoSnapshot(file.path);
			await view.save();
			const snapshotted = await snapshotFileNow(file, this);
			if (snapshotted) {
				new Notice(`Snapshot created for ${file.basename}`);
			} else {
				new Notice("Snapshot failed. Check console for details.");
			}
		} catch (e) {
			new Notice(`Snapshot failed: ${(e as Error).message}`);
		}
	}

	// ── Publish ─────────────────────────────────────────────────────────

	async publishNote() {
		const file = this.app.workspace.getActiveFile();
		if (!file) {
			new Notice("No active file");
			return;
		}

		if (!this.settings.privateKey) {
			new Notice("No private key configured. Set it in Emanate settings.");
			return;
		}

		const outboxRelays = getOutboxRelays(this.settings);
		if (outboxRelays.length === 0) {
			new Notice("No outbox relays configured. Add relays in Emanate settings.");
			return;
		}

		try {
			let content = await this.app.vault.read(file);
			const cache = this.app.metadataCache.getFileCache(file);
			const frontmatter = cache?.frontmatter;

			if (!await this.ensureSigningKeyAvailable()) {
				return;
			}

			// Upload embedded assets to Blossom
			content = await processAssets(
				content, file.path, this.app.metadataCache,
				this.app.vault, this.settings.blossomServers, this.settings.privateKey
			);

			const previousEvent = getLatestPublishedEvent(file.path);
			const previousEventId = previousEvent?.id ?? null;

			const template = buildEventTemplate(
				content,
				frontmatter,
				file,
				this.settings,
				previousEventId,
				this.app.metadataCache
			);

			new Notice("Signing event...");

			const result = await signEvent(template, this.settings.privateKey);

			if (!result.ok) {
				new Notice(`Signing failed: ${result.error}`);
				return;
			}

			new Notice("Publishing to relays...");

			const results = await publishToRelays(
				result.event,
				outboxRelays
			);

			const succeeded = results.filter((r) => r.success);
			const failed = results.filter((r) => !r.success);

			if (succeeded.length > 0) {
				saveEvent(result.event, { filePath: file.path, source: 'local' });
				markBroadcast(result.event.id);

				new Notice(
					`Published to ${succeeded.length}/${results.length} relay(s). Event: ${result.event.id.slice(0, 12)}...`
				);
			} else {
				const errors = failed.map((r) => `${r.relay}: ${r.message}`).join("\n");
				new Notice(`Publishing failed on all relays.\n${errors}`);
			}
		} catch (e) {
			new Notice(`Error: ${(e as Error).message}`);
		}
	}

	// ── Sync ─────────────────────────────────────────────────────────

	async runSync() {
		const pubkey = getPubkeyFromSettings(this.settings);
		if (!pubkey) {
			new Notice("No keypair configured. Set it in Emanate settings.");
			return;
		}

		if (getAllRelayUrls(this.settings).length === 0) {
			new Notice("No relays configured. Add relays in Emanate settings.");
			return;
		}

		new Notice("Syncing with relay...");

		try {
			const result = await performSync(this);
			const parts: string[] = [];
			if (result.pushed > 0) parts.push(`${result.pushed} pushed`);
			if (result.pulled > 0) parts.push(`${result.pulled} pulled`);
			if (result.conflicts.length > 0) parts.push(`${result.conflicts.length} conflicts`);
			if (result.errors.length > 0) parts.push(`${result.errors.length} errors`);
			new Notice(
				parts.length > 0
					? `Sync: ${parts.join(", ")}`
					: "Sync complete: everything up to date"
			);
		} catch (e) {
			new Notice(`Sync failed: ${(e as Error).message}`);
		}
	}
}

export { _default as default };
