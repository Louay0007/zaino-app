/**
 * Zaino Desktop ships exactly one provider.
 *
 * This app is the official client for the Zaino AI gateway, so the picker is
 * closed to everything else: no bring-your-own-key, no local runtimes, no
 * upstream vendors. Every list a user can see or add to goes through here, so
 * adding a provider has to be a deliberate edit to this file rather than a
 * side effect of some other code path.
 *
 * Keep in sync with the `zaino` built-in provider in
 * `@cline/llms/providers/builtins.ts` — that spec owns the base URL, the
 * credential env var and the alias list.
 */
export const ZAINO_PROVIDER_ID = "zaino";

/** The only provider ids this build may show, configure or add. */
export const ALLOWED_PROVIDER_IDS: readonly string[] = [ZAINO_PROVIDER_ID];

export function isAllowedProvider(providerId: string): boolean {
	return ALLOWED_PROVIDER_IDS.includes(providerId.trim().toLowerCase());
}

/**
 * Filter a provider id list down to what this build serves, preserving order.
 * Used by the picker builder so a provider registered at runtime (a custom
 * OpenAI-compatible endpoint, a restored settings file) cannot appear.
 */
export function allowedProviderIds(providerIds: readonly string[]): string[] {
	return providerIds.filter(isAllowedProvider);
}
