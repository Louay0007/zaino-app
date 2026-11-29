/**
 * Settings navigation constants, split from settings-view.tsx so the sidebar
 * (always mounted) can reference section names without pulling the entire
 * settings module graph — providers, MCP, marketplace, schedules — into the
 * initial chat bundle. The heavy views load on demand via next/dynamic.
 */

import { isLocalRuntime } from "@/lib/local-models";
import { readModelSelectionStorageFromWindow } from "@/lib/model-selection";
import { normalizeProviderId } from "@/lib/provider-id";

const ALL_SETTINGS_SECTIONS = [
	"General",
	"Account",
	"Voice",
	"Keybindings",
	"Channels",
	"Schedules",
	"Import",
	"Remote",
	"Debug",
	"About",
] as const;

/**
 * Zaino is the only provider this build serves, so the Provider group holds a
 * single page: the account. Local runtimes and bring-your-own-key were removed
 * rather than hidden — a page a user can open but that cannot connect
 * anything is worse than no page.
 */
export const PROVIDER_SECTIONS = ["Account"] as const;
export type ProviderSection = (typeof PROVIDER_SECTIONS)[number];

export const PROVIDER_SECTION_LABELS: Record<ProviderSection, string> = {
	Account: "Zaino AI Account",
};

export function isProviderSection(
	section: SettingsSection,
): section is ProviderSection {
	return (PROVIDER_SECTIONS as readonly string[]).includes(section);
}

/**
 * The Providers sub-page that manages the chat's current provider. There is
 * exactly one now, so a saved choice pointing anywhere else still lands on the
 * account page instead of a route that no longer exists.
 */
export function readProviderSectionInUse(): ProviderSection {
	return "Account";
}

// Customize is the unified hub for everything that extends Zaino AI — skills,
// MCP servers, plugins, rules, hooks, and tools. "Customize" is the installed
// inventory (labeled "Installed" in the sidebar group); "Marketplace" is the
// dedicated browse-and-install directory.
const ALL_CUSTOMIZATION_SECTIONS = ["Customize", "Marketplace"] as const;

// Sidebar labels for the Customize group: the Customize section shows what is
// installed, so its row reads "Installed" next to the Marketplace row.
export const CUSTOMIZATION_SECTION_LABELS: Record<
	(typeof ALL_CUSTOMIZATION_SECTIONS)[number],
	string
> = {
	Customize: "Installed",
	Marketplace: "Marketplace",
};

export type SettingsSection =
	| (typeof ALL_SETTINGS_SECTIONS)[number]
	| (typeof ALL_CUSTOMIZATION_SECTIONS)[number];

// Temporarily hidden from the sidebar. The views and routes still exist —
// remove a section from this set to surface it again.
const HIDDEN_SECTIONS: ReadonlySet<SettingsSection> = new Set(["Channels"]);

export const SETTINGS_SECTIONS = ALL_SETTINGS_SECTIONS.filter(
	(section) => !HIDDEN_SECTIONS.has(section),
);

export const CUSTOMIZATION_SECTIONS = ALL_CUSTOMIZATION_SECTIONS.filter(
	(section) => !HIDDEN_SECTIONS.has(section),
);
