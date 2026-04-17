import type { Plugin } from "obsidian";
import type { EmanateSettings } from "./settings";

/**
 * Interface for the EmanatePlugin instance, used by modules that need
 * access to the plugin. Extracted here to break circular type dependencies
 * with main.ts.
 */
export interface EmanatePluginLike extends Plugin {
	settings: EmanateSettings;
	saveSettings(): Promise<void>;
	updateStatusBar(): void;
	updateRibbonBadge(): void;
	activateGraveyardView(): Promise<void>;
	ensureSigningKeyAvailable(): Promise<boolean>;
}
