import { App, Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { decode, npubEncode, nsecEncode } from "nostr-tools/nip19";
import type { EmanatePluginLike } from "./types";
import { getRelayStatus, refreshRelayStatus, getBlossomStatus, refreshBlossomStatus } from "./relay-status";
import { publishRelayList } from "./relay";

export interface RelayConfig {
	url: string;
	inbox: boolean;
	outbox: boolean;
}

export interface EmanateSettings {
	privateKey: string;
	pubkeyCache: string;
	relays: RelayConfig[];
	blossomServers: string[];
	autoSnapshot: boolean;
	snapshotDelay: number;
	checkpointIntervalHours: number;
	gcRetentionDays: number;
	gcAutoIntervalMinutes: number;
	autoSync: boolean;
	syncIntervalMinutes: number;
	syncOnStartup: boolean;
}

export const MAX_SYNC_INTERVAL_MINUTES = 360;
export const MIN_SNAPSHOT_DELAY_SECONDS = 1;
export const MAX_SNAPSHOT_DELAY_SECONDS = 60;

export function normalizeRelayUrl(url: string): string | null {
	const trimmed = url.trim();
	if (!trimmed) return null;

	let normalized = trimmed;
	if (normalized.startsWith("https://")) {
		normalized = `wss://${normalized.slice("https://".length)}`;
	} else if (normalized.startsWith("http://")) {
		normalized = `ws://${normalized.slice("http://".length)}`;
	}

	if (!/^wss?:\/\//i.test(normalized)) {
		return null;
	}

	try {
		const parsed = new URL(normalized);
		if (!parsed.hostname) return null;
		return normalized;
	} catch {
		return null;
	}
}

function collectRelayUrls(
	settings: EmanateSettings,
	selector: (relay: RelayConfig) => boolean
): string[] {
	const seen = new Set<string>();
	for (const relay of settings.relays) {
		if (!selector(relay)) continue;
		const normalized = normalizeRelayUrl(relay.url);
		if (normalized) seen.add(normalized);
	}

	return [...seen];
}

export const DEFAULT_SETTINGS: EmanateSettings = {
	privateKey: "",
	pubkeyCache: "",
	relays: [],
	blossomServers: [],
	autoSnapshot: true,
	snapshotDelay: 3000,
	checkpointIntervalHours: 24,
	gcRetentionDays: 7,
	gcAutoIntervalMinutes: 30,
	autoSync: false,
	syncIntervalMinutes: 30,
	syncOnStartup: false,
};

export function clampSyncIntervalMinutes(minutes: number): number {
	if (!Number.isFinite(minutes)) return DEFAULT_SETTINGS.syncIntervalMinutes;
	return Math.max(0, Math.min(MAX_SYNC_INTERVAL_MINUTES, minutes));
}

export function clampSnapshotDelay(delayMs: number): number {
	if (!Number.isFinite(delayMs)) return DEFAULT_SETTINGS.snapshotDelay;
	const delaySeconds = delayMs / 1000;
	return Math.round(
		Math.max(MIN_SNAPSHOT_DELAY_SECONDS, Math.min(MAX_SNAPSHOT_DELAY_SECONDS, delaySeconds))
	) * 1000;
}

// ── Relay helpers ────────────────────────────────────────────────────

export function getInboxRelays(settings: EmanateSettings): string[] {
	return collectRelayUrls(settings, (r) => r.inbox && Boolean(r.url));
}

export function getOutboxRelays(settings: EmanateSettings): string[] {
	return collectRelayUrls(settings, (r) => r.outbox && Boolean(r.url));
}

export function getAllRelayUrls(settings: EmanateSettings): string[] {
	return collectRelayUrls(settings, (r) => Boolean(r.url));
}

export function hexToBytes(hex: string): Uint8Array {
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < hex.length; i += 2) {
		bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
	}
	return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

export function parsePrivateKey(key: string): Uint8Array | null {
	try {
		const trimmed = key.trim();
		if (trimmed.startsWith("ncryptsec1")) return null;
		if (trimmed.startsWith("nsec1")) {
			const decoded = decode(trimmed as `nsec1${string}`);
			if (decoded.type === "nsec") return decoded.data;
		}
		if (/^[0-9a-f]{64}$/i.test(trimmed)) {
			return hexToBytes(trimmed);
		}
	} catch {
		// invalid key
	}
	return null;
}

export function isEncryptedKey(key: string): boolean {
	return key.trim().startsWith("ncryptsec1");
}

export function getDisplayPubkey(settings: EmanateSettings): string | null {
	if (isEncryptedKey(settings.privateKey)) return null;
	if (settings.pubkeyCache) return settings.pubkeyCache;
	const sk = parsePrivateKey(settings.privateKey);
	if (!sk) return null;
	try {
		return getPublicKey(sk);
	} catch {
		return null;
	}
}

export function getPubkeyFromSettings(settings: EmanateSettings): string | null {
	if (isEncryptedKey(settings.privateKey)) return null;
	if (settings.pubkeyCache) return settings.pubkeyCache;
	const sk = parsePrivateKey(settings.privateKey);
	if (!sk) return null;
	try {
		return getPublicKey(sk);
	} catch {
		return null;
	}
}

export class EmanateSettingTab extends PluginSettingTab {
	plugin: EmanatePluginLike;
	private relayListTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(app: App, plugin: EmanatePluginLike) {
		super(app, plugin);
		this.plugin = plugin;
	}

	private publishRelayListDebounced(): void {
		if (this.relayListTimer) clearTimeout(this.relayListTimer);
		this.relayListTimer = setTimeout(() => {
			if (isEncryptedKey(this.plugin.settings.privateKey)) return;
			const sk = parsePrivateKey(this.plugin.settings.privateKey);
			if (!sk) return;
			const outboxUrls = getOutboxRelays(this.plugin.settings);
			if (outboxUrls.length === 0) return;
			publishRelayList(this.plugin.settings.relays, sk, outboxUrls).catch((e) => {
				console.warn("Emanate: failed to publish relay list", e);
			});
		}, 2000);
	}

	private refreshRibbonBadge(): void {
		this.plugin.updateRibbonBadge();
		requestAnimationFrame(() => {
			this.plugin.updateRibbonBadge();
			setTimeout(() => this.plugin.updateRibbonBadge(), 50);
			setTimeout(() => this.plugin.updateRibbonBadge(), 150);
			setTimeout(() => this.plugin.updateRibbonBadge(), 300);
		});
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "Emanate Settings" });

		// Keypair
		const hasLegacyEncryptedKey = isEncryptedKey(this.plugin.settings.privateKey);
		const pubkey = getPubkeyFromSettings(this.plugin.settings);
		if (hasLegacyEncryptedKey) {
			new Setting(containerEl)
				.setName("Legacy encrypted key")
				.setDesc("ncryptsec keys are no longer supported. Import the underlying nsec or hex private key to continue signing.")
				.addButton((btn) =>
					btn.setButtonText("Import keypair").setCta().onClick(() => {
						this.openKeyImportModal();
					})
				)
				.addButton((btn) =>
					btn
						.setButtonText("Clear keypair")
						.setWarning()
						.onClick(async () => {
							this.plugin.settings.privateKey = "";
							this.plugin.settings.pubkeyCache = "";
							await this.plugin.saveSettings();
							new Notice("Keypair cleared");
							this.display();
						})
				);
		} else if (pubkey) {
			const npub = npubEncode(pubkey);

			new Setting(containerEl)
				.setName("Public key (npub)")
				.setDesc(npub)
				.addButton((btn) =>
					btn.setIcon("copy").setTooltip("Copy npub").onClick(() => {
						navigator.clipboard.writeText(npub);
						new Notice("npub copied");
					})
				);

			const sk = parsePrivateKey(this.plugin.settings.privateKey);
			const nsec = sk ? nsecEncode(sk) : "";
			new Setting(containerEl)
				.setName("Private key (nsec)")
				.setDesc(nsec ? nsec.slice(0, 8) + "•••••••" + nsec.slice(-4) : "")
				.addButton((btn) =>
					btn.setIcon("copy").setTooltip("Copy nsec").onClick(() => {
						navigator.clipboard.writeText(nsec);
						new Notice("nsec copied — keep it secret!");
					})
				);

			new Setting(containerEl)
				.setName("Keypair")
				.setDesc("Clear removes your key. Import replaces it with a new one.")
				.addButton((btn) =>
					btn.setButtonText("Import keypair").onClick(() => {
						this.openKeyImportModal();
					})
				)
				.addButton((btn) =>
					btn
						.setButtonText("Clear keypair")
						.setWarning()
						.onClick(async () => {
							this.plugin.settings.privateKey = "";
							this.plugin.settings.pubkeyCache = "";
							await this.plugin.saveSettings();
							new Notice("Keypair cleared");
							this.display();
						})
				);
		} else {
			new Setting(containerEl)
				.setName("Nostr keypair")
				.setDesc("Generate a new keypair or import an existing one.")
				.addButton((btn) =>
					btn
						.setButtonText("Generate keypair")
						.setCta()
						.onClick(async () => {
							const sk = generateSecretKey();
							const nsec = nsecEncode(sk);
							const pk = getPublicKey(sk);
							this.plugin.settings.privateKey = nsec;
							this.plugin.settings.pubkeyCache = pk;
							await this.plugin.saveSettings();
							new Notice("New keypair generated.");
							this.display();
						})
				)
				.addButton((btn) =>
					btn.setButtonText("Import keypair").onClick(() => {
						this.openKeyImportModal();
					})
				);
		}

		// Relays (backup targets)
		containerEl.createEl("h3", { text: "Backup Relays" });
		this.plugin.settings.relays.forEach((relay: RelayConfig, i: number) => {
			const status = getRelayStatus(relay.url);
			const statusDot = status.status === "connected" ? "🟢" : status.status === "error" ? "🔴" : "⚪";

			new Setting(containerEl)
				.setName(`${statusDot} Relay ${i + 1}`)
				.setDesc(status.latencyMs ? `${status.latencyMs}ms` : status.lastError ?? "")
				.addText((text) =>
					text.setValue(relay.url).onChange(async (value) => {
						this.plugin.settings.relays[i].url = value;
						await this.plugin.saveSettings();
					})
				)
				.addButton((btn) =>
					btn.setButtonText("Test").onClick(async () => {
						btn.setButtonText("Testing...");
						const result = await refreshRelayStatus(relay.url);
						new Notice(
							result.status === "connected"
								? `${relay.url}: connected (${result.latencyMs}ms)`
								: `${relay.url}: failed — ${result.lastError}`
						);
						this.display();
					})
				)
				.addButton((btn) =>
					btn.setButtonText("Remove").onClick(async () => {
						this.plugin.settings.relays.splice(i, 1);
						await this.plugin.saveSettings();
						this.display();
					})
				);
		});
		new Setting(containerEl).addButton((btn) =>
			btn.setButtonText("Add relay").onClick(async () => {
				this.plugin.settings.relays.push({ url: "wss://", inbox: true, outbox: true });
				await this.plugin.saveSettings();
				this.display();
			})
		);

		// Blossom media servers
		containerEl.createEl("h3", { text: "Media Storage (Blossom)" });

		new Setting(containerEl)
			.setDesc("Blossom servers store images and other media. Authenticated with your Nostr key. Independent of relays.")
			.setHeading();

		this.plugin.settings.blossomServers.forEach((url: string, i: number) => {
			const status = getBlossomStatus(url);
			const statusDot = status.status === "connected" ? "🟢" : status.status === "error" ? "🔴" : "⚪";

			new Setting(containerEl)
				.setName(`${statusDot} Server ${i + 1}`)
				.setDesc(status.latencyMs ? `${status.latencyMs}ms` : status.lastError ?? "")
				.addText((text) =>
					text.setValue(url).onChange(async (value) => {
						this.plugin.settings.blossomServers[i] = value;
						await this.plugin.saveSettings();
					})
				)
				.addButton((btn) =>
					btn.setButtonText("Test").onClick(async () => {
						btn.setButtonText("Testing...");
						const result = await refreshBlossomStatus(url);
						new Notice(
							result.status === "connected"
								? `${url}: reachable (${result.latencyMs}ms)`
								: `${url}: failed — ${result.lastError}`
						);
						this.display();
					})
				)
				.addButton((btn) =>
					btn.setButtonText("Remove").onClick(async () => {
						this.plugin.settings.blossomServers.splice(i, 1);
						await this.plugin.saveSettings();
						this.display();
					})
				);
		});
		new Setting(containerEl).addButton((btn) =>
			btn.setButtonText("Add server").onClick(async () => {
				this.plugin.settings.blossomServers.push("https://");
				await this.plugin.saveSettings();
				this.display();
			})
		);

		// Auto-snapshot
		containerEl.createEl("h3", { text: "Auto-Snapshot" });

		new Setting(containerEl)
			.setName("Auto-snapshot notes")
			.setDesc("Automatically create a signed Nostr event when saving or creating notes. Events are stored locally and chained for version history.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.autoSnapshot)
					.onChange(async (value) => {
						this.plugin.settings.autoSnapshot = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Snapshot delay")
			.setDesc(`Seconds to wait after last edit before creating a snapshot (${MIN_SNAPSHOT_DELAY_SECONDS}-${MAX_SNAPSHOT_DELAY_SECONDS}).`)
			.addSlider((slider) =>
				slider
					.setLimits(MIN_SNAPSHOT_DELAY_SECONDS, MAX_SNAPSHOT_DELAY_SECONDS, 1)
					.setValue(clampSnapshotDelay(this.plugin.settings.snapshotDelay) / 1000)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.snapshotDelay = clampSnapshotDelay(value * 1000);
						await this.plugin.saveSettings();
					})
			);

		// Checkpoint
		containerEl.createEl("h3", { text: "Timing Checkpoints" });

		new Setting(containerEl)
			.setName("Checkpoint interval")
			.setDesc("How often to create a timing checkpoint (hours). Checkpoints anchor all chain tips to a single event, proving their age. Set to 0 to disable auto-checkpoints.")
			.addSlider((slider) =>
				slider
					.setLimits(0, 72, 1)
					.setValue(this.plugin.settings.checkpointIntervalHours)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.checkpointIntervalHours = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
				.setName("Create checkpoint now")
				.setDesc("Manually create a timing checkpoint referencing all current chain tips.")
				.addButton((btn) =>
					btn.setButtonText("Checkpoint").onClick(async () => {
						if (!await this.plugin.ensureSigningKeyAvailable()) {
							return;
						}
						const { createCheckpoint } = require("./checkpoint") as typeof import("./checkpoint");
					const created = await createCheckpoint(this.plugin);
					if (created) {
						new Notice("Checkpoint created.");
					}
				})
			);

		// Export
		containerEl.createEl("h3", { text: "Export" });

		new Setting(containerEl)
			.setName("Export full vault to relay")
			.setDesc("Snapshot and publish every markdown file. Use this for initial export or to ensure all files are backed up.")
			.addButton((btn) =>
				btn.setButtonText("Export All").onClick(async () => {
					if (!await this.plugin.ensureSigningKeyAvailable()) {
						return;
					}
					btn.setButtonText("Exporting...");
					const { exportFullVault } = require("./snapshot") as typeof import("./snapshot");
					const count = await exportFullVault(this.plugin);
					new Notice(`Exported ${count} files to relay.`);
					this.display();
				})
			);

		// Sync
		containerEl.createEl("h3", { text: "Sync" });

		new Setting(containerEl)
			.setName("Auto-sync")
			.setDesc("Periodically pull remote changes from relays into your vault.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.autoSync)
					.onChange(async (value) => {
						this.plugin.settings.autoSync = value;
						await this.plugin.saveSettings();
						if (value) {
							const { startSyncScheduler } = require("./sync") as typeof import("./sync");
							startSyncScheduler(this.plugin);
						} else {
							const { stopSyncScheduler } = require("./sync") as typeof import("./sync");
							stopSyncScheduler();
						}
					})
			);

		new Setting(containerEl)
			.setName("Sync interval")
			.setDesc("Minutes between automatic syncs. Set to 0 to disable scheduled sync.")
			.addSlider((slider) =>
				slider
					.setLimits(0, MAX_SYNC_INTERVAL_MINUTES, 5)
					.setValue(this.plugin.settings.syncIntervalMinutes)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.syncIntervalMinutes = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Sync on startup")
			.setDesc("Pull remote changes when Obsidian starts.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.syncOnStartup)
					.onChange(async (value) => {
						this.plugin.settings.syncOnStartup = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Sync now")
			.setDesc("Manually pull remote changes into your vault.")
			.addButton((btn) =>
				btn.setButtonText("Sync Now").onClick(async () => {
					btn.setButtonText("Syncing...");
					const { performSync } = require("./sync") as typeof import("./sync");
					const result = await performSync(this.plugin);
					const parts: string[] = [];
					if (result.pushed > 0) parts.push(`${result.pushed} pushed`);
					if (result.pulled > 0) parts.push(`${result.pulled} pulled`);
					if (result.conflicts.length > 0) parts.push(`${result.conflicts.length} conflicts`);
					if (result.errors.length > 0) parts.push(`${result.errors.length} errors`);
					new Notice(parts.length > 0 ? `Sync complete: ${parts.join(", ")}` : "Sync complete: everything up to date");
					this.display();
				})
			);

		new Setting(containerEl)
			.setName("Graveyard")
			.setDesc("Open deleted notes for restore, copy, or purge.")
			.addButton((btn) =>
				btn.setButtonText("Open Graveyard").onClick(async () => {
					await this.plugin.activateGraveyardView();
				})
			);
	}

	private openKeyImportModal(): void {
		new KeyImportModal(this.app, this.plugin, () => this.display()).open();
	}
}

// ── Key import modal ─────────────────────────────────────────────────

class KeyImportModal extends Modal {
	plugin: EmanatePluginLike;
	onDone: () => void;

	constructor(app: App, plugin: EmanatePluginLike, onDone: () => void) {
		super(app);
		this.plugin = plugin;
		this.onDone = onDone;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h2", { text: "Import Nostr keypair" });
		contentEl.createEl("p", {
			text: "Paste your nsec or 64-character hex private key.",
		});

		const keyInput = contentEl.createEl("input", {
			attr: {
				type: "password",
				placeholder: "nsec1... or 64-char hex",
				spellcheck: "false",
				autofocus: "true",
			},
		});
		keyInput.style.width = "100%";
		keyInput.style.marginBottom = "16px";

		const errorEl = contentEl.createEl("div", { cls: "emanate-import-error" });
		errorEl.style.color = "var(--text-error)";
		errorEl.style.marginBottom = "8px";

		const btnRow = contentEl.createEl("div");

		const importBtn = btnRow.createEl("button", {
			text: "Import",
			cls: "mod-cta",
		});
		importBtn.style.marginRight = "8px";

		const cancelBtn = btnRow.createEl("button", { text: "Cancel" });

		const doImport = async () => {
			errorEl.textContent = "";
			const value = keyInput.value.trim();
			if (!value) {
				errorEl.textContent = "No key provided";
				return;
			}

			if (isEncryptedKey(value)) {
				errorEl.textContent = "Encrypted ncryptsec keys are no longer supported. Import the underlying nsec or hex private key.";
				return;
			}

			const parsed = parsePrivateKey(value);
			if (!parsed) {
				errorEl.textContent = "Invalid key — expected nsec1... or a 64-character hex private key.";
				return;
			}

			try {
				const pk = getPublicKey(parsed);
				this.plugin.settings.privateKey = nsecEncode(parsed);
				this.plugin.settings.pubkeyCache = pk;
				await this.plugin.saveSettings();
				new Notice("Keypair imported.");
				this.close();
				this.onDone();
			} catch (e) {
				errorEl.textContent = `Import failed: ${(e as Error).message}`;
			}
		};

		importBtn.addEventListener("click", doImport);
		cancelBtn.addEventListener("click", () => this.close());
		keyInput.addEventListener("keydown", (e) => {
			if (e.key === "Enter") doImport();
			if (e.key === "Escape") this.close();
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
