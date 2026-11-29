/**
 * Zaino account surface.
 *
 * The desktop app authenticates with a `zn-…` gateway key, so the only
 * account data the portal will answer for that credential is
 * `GET /api/device/usage` — plan code, entitled aliases, the single shared
 * token pool and the key's own expiry. There is no Zaino equivalent of
 * Cline's credits/balance/transactions endpoints, and calling them would
 * 404 against our own host.
 *
 * So this module maps the real bundle onto the identity shape the app
 * already renders (avatar, email, organization), and exposes the pool as
 * the plan summary instead of inventing a credit balance.
 */

import type { ProviderSettingsManager } from "@cline/core";
import {
	applyZainoSettingsProfile,
	needsZainoSettingsProfile,
} from "@cline/core";
import { getClineEnvironmentConfig } from "@cline/shared";

/**
 * Model traffic. Prices, aliases and the `zn-` key live behind this host, and
 * every route is under `/v1` (`/v1/chat/completions`, `/v1/models`). A bare
 * origin here is not cosmetic: the gateway answers 404 for `/chat/completions`,
 * which surfaced as a chat turn failing with "Not found".
 */
export const ZAINO_API_BASE_URL = ensureV1Path(
	getClineEnvironmentConfig().apiBaseUrl,
);

/** Normalize a gateway base URL to end in `/v1`, idempotently. */
export function ensureV1Path(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, "");
	return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

export const ZAINO_PROVIDER = "zaino";

/** Same id the SDK's allowlist and built-in provider use. */
export const ZAINO_PROVIDER_ID = ZAINO_PROVIDER;

export interface ZainoUsageBundle {
	planCode: string | null;
	models: string[];
	tokenLimits: Record<string, unknown>;
	poolTokens: number | null;
	poolUsedTokens: number;
	remainingTokens: number | null;
	tokenExhausted: string[];
	periodStart: string | null;
	periodEnd: string | null;
	cadence: string | null;
	keyExpiresAt: string | null;
}

export interface ZainoIdentity {
	id: string;
	email: string;
	displayName: string;
	photoUrl: string;
	createdAt: string;
	updatedAt: string;
	organizations: Array<{
		active: boolean;
		memberId: string;
		name: string;
		organizationId: string;
		roles: Array<"admin" | "member" | "owner">;
	}>;
}

export interface ZainoAccountSummary {
	identity: ZainoIdentity;
	usage: ZainoUsageBundle | null;
	/** Why the usage read failed, when it did; identity still resolves. */
	usageError: string | null;
}

/**
 * Brings a persisted Zaino entry up to the transport profile.
 *
 * Entries written before the profile existed have no protocol, no context
 * window and a 180s timeout, so they silently cap the app at a quarter of the
 * context the gateway accepts. This runs once per launch and writes only when
 * something actually changed.
 */
export function migrateZainoSettings(
	manager: ProviderSettingsManager,
): { changed: boolean; settingsPath: string } {
	const existing = manager.getProviderSettings(ZAINO_PROVIDER);
	const settingsPath = manager.getFilePath();
	if (!existing) {
		return { changed: false, settingsPath };
	}
	const profiled = applyZainoSettingsProfile({
		protocol: existing.protocol,
		client: existing.client,
		maxTokens: existing.maxTokens,
		contextWindow: existing.contextWindow,
		timeout: existing.timeout,
		headers: existing.headers,
	});
	const baseUrl = ensureV1Path(existing.baseUrl ?? ZAINO_API_BASE_URL);
	const needsWrite =
		needsZainoSettingsProfile(existing) || baseUrl !== existing.baseUrl;
	if (!needsWrite) {
		return { changed: false, settingsPath };
	}
	manager.saveProviderSettings(
		{ ...existing, ...profiled, baseUrl, provider: ZAINO_PROVIDER },
		{ setLastUsed: false },
	);
	return { changed: true, settingsPath };
}

/** The persisted Zaino credential, or undefined when signed out. */
export function readZainoKey(
	manager: ProviderSettingsManager,
): string | undefined {
	const settings = manager.getProviderSettings(ZAINO_PROVIDER);
	return (
		settings?.auth?.accessToken?.trim() ||
		settings?.apiKey?.trim() ||
		undefined
	);
}

export function readZainoBaseUrl(manager: ProviderSettingsManager): string {
	const override = manager.getProviderSettings(ZAINO_PROVIDER)?.baseUrl?.trim();
	return ensureV1Path(override || ZAINO_API_BASE_URL);
}

/**
 * Identity from the settings written at sign-in. The device grant is the only
 * place the portal tells us who the key belongs to — `/api/device/usage`
 * deliberately carries no PII — so reading it back is the whole lookup.
 */
function identityFromSettings(
	manager: ProviderSettingsManager,
): ZainoIdentity | null {
	const auth = manager.getProviderSettings(ZAINO_PROVIDER)?.auth;
	const accountId = auth?.accountId?.trim();
	if (!accountId) {
		return null;
	}
	const metadata = (auth?.metadata ?? {}) as Record<string, unknown>;
	const email = typeof metadata.email === "string" ? metadata.email : "";
	const name = typeof metadata.name === "string" ? metadata.name : "";
	const organizationId = auth?.organizationId?.trim() ?? "";
	const organizationName = auth?.organizationName?.trim() ?? "";
	const stamp = new Date(0).toISOString();

	return {
		id: accountId,
		email,
		displayName: name || email || "Zaino AI user",
		photoUrl: "",
		createdAt: stamp,
		updatedAt: stamp,
		organizations: organizationId
			? [
					{
						active: true,
						memberId: accountId,
						name: organizationName || organizationId,
						organizationId,
						roles: ["owner"],
					},
				]
			: [],
	};
}

/**
 * Reads the plan/usage bundle. `model` is optional: passing the alias about
 * to be used lets the portal answer 429 up front when the pool is spent,
 * which is how the app learns to show "out of tokens" before spending a call.
 */
export async function fetchZainoUsage(
	manager: ProviderSettingsManager,
	options: { model?: string; signal?: AbortSignal } = {},
): Promise<ZainoUsageBundle> {
	const key = readZainoKey(manager);
	if (!key) {
		throw new Error("No Zaino AI account auth token found.");
	}
	const origin = readZainoBaseUrl(manager).replace(/\/v1$/, "");
	const url = new URL(`${origin}/api/device/usage`);
	if (options.model?.trim()) {
		url.searchParams.set("model", options.model.trim());
	}

	const response = await fetch(url, {
		headers: { authorization: `Bearer ${key}` },
		signal: options.signal
			? AbortSignal.any([options.signal, AbortSignal.timeout(20_000)])
			: AbortSignal.timeout(20_000),
	});
	const payload = (await response.json().catch(() => ({}))) as Record<
		string,
		unknown
	>;

	if (response.status === 429) {
		const error = payload.error as Record<string, unknown> | undefined;
		throw new Error(
			typeof error?.message === "string"
				? error.message
				: "You are out of tokens for this period.",
		);
	}
	if (response.status === 401 || response.status === 403) {
		throw new Error(
			"Your Zaino AI sign-in is no longer valid. Sign in again to continue.",
		);
	}
	if (!response.ok) {
		const error = payload.error as Record<string, unknown> | undefined;
		throw new Error(
			typeof error?.message === "string"
				? error.message
				: `The Zaino portal could not read your plan (HTTP ${response.status}).`,
		);
	}

	return {
		planCode: typeof payload.planCode === "string" ? payload.planCode : null,
		models: Array.isArray(payload.models)
			? payload.models.filter((m): m is string => typeof m === "string")
			: [],
		tokenLimits:
			payload.tokenLimits && typeof payload.tokenLimits === "object"
				? (payload.tokenLimits as Record<string, unknown>)
				: {},
		poolTokens:
			typeof payload.poolTokens === "number" ? payload.poolTokens : null,
		poolUsedTokens:
			typeof payload.poolUsedTokens === "number" ? payload.poolUsedTokens : 0,
		remainingTokens:
			typeof payload.remainingTokens === "number"
				? payload.remainingTokens
				: null,
		tokenExhausted: Array.isArray(payload.tokenExhausted)
			? payload.tokenExhausted.filter(
					(m): m is string => typeof m === "string",
				)
			: [],
		periodStart:
			typeof payload.periodStart === "string" ? payload.periodStart : null,
		periodEnd: typeof payload.periodEnd === "string" ? payload.periodEnd : null,
		cadence: typeof payload.cadence === "string" ? payload.cadence : null,
		keyExpiresAt:
			typeof payload.keyExpiresAt === "string" ? payload.keyExpiresAt : null,
	};
}

/** Identity plus a best-effort usage read — the account card's one source. */
export async function readZainoAccountSummary(
	manager: ProviderSettingsManager,
	options: { model?: string; signal?: AbortSignal } = {},
): Promise<ZainoAccountSummary | null> {
	const identity = identityFromSettings(manager);
	if (!identity) {
		return null;
	}
	try {
		const usage = await fetchZainoUsage(manager, options);
		return { identity, usage, usageError: null };
	} catch (error) {
		return {
			identity,
			usage: null,
			usageError: error instanceof Error ? error.message : String(error),
		};
	}
}
