/**
 * Zaino AI device sign-in.
 *
 * The desktop app authenticates to the Zaino gateway with a customer key
 * (`zn-…`). The portal mints that key with an RFC 8628 device grant:
 *
 *   1. `POST /api/auth/device` — returns `device_code` (secret, only polled
 *      with), `user_code` (short, shown to the person) and
 *      `verification_url`.
 *   2. Open `verification_url`. The person signs in to the portal and
 *      approves the code there.
 *   3. Poll `POST /api/auth/device/token` until it returns
 *      `{ token, models, user, organization }`. The key plaintext is
 *      released exactly once, then nulled server-side.
 *
 * This replaces the inherited Cline WorkOS flow: that one pointed the browser
 * at Cline's identity tenant and stored a WorkOS token the Zaino gateway does
 * not accept, so a Zaino user could never actually sign in.
 */

import { setTimeout as sleep } from "node:timers/promises";
import { getClineEnvironmentConfig } from "@cline/shared";

/** Backend policy: 15-minute code TTL, 5s default poll interval. */
const DEFAULT_TTL_SECONDS = 900;
const DEFAULT_INTERVAL_SECONDS = 5;
/** Never poll faster than the backend's floor; back off on `slow_down`. */
const MIN_INTERVAL_SECONDS = 1;
const MAX_INTERVAL_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 30_000;

export interface ZainoDeviceAuthStart {
	deviceCode: string;
	userCode: string;
	verificationUrl: string;
	expiresInSeconds: number;
	intervalSeconds: number;
}

export interface ZainoDeviceGrant {
	/** The `zn-…` gateway key. Returned by the portal exactly once. */
	token: string;
	/** Model aliases the plan entitles, e.g. ["fast", "smart"]. */
	models: string[];
	expiresAt: string | null;
	user: { id: string; email: string; name: string | null };
	organization: { id: string; slug: string; name: string };
}

/** Why a sign-in attempt stopped, in words a person can act on. */
export class ZainoDeviceAuthError extends Error {
	readonly code: string;

	constructor(message: string, code: string) {
		super(message);
		this.name = "ZainoDeviceAuthError";
		this.code = code;
	}
}

/** Portal origin. The gateway API host serves model traffic, not this flow. */
export function zainoPortalOrigin(): string {
	const configured = process.env.ZAINO_PORTAL_ORIGIN?.trim();
	return (configured || getClineEnvironmentConfig().appBaseUrl).replace(
		/\/+$/,
		"",
	);
}

/** Human-facing device name for the portal's approval page and key list. */
function deviceName(): string {
	const host = (process.env.HOSTNAME || process.env.COMPUTERNAME || "").trim();
	const platform = process.platform;
	const label = host ? `${host} (${platform})` : `Zaino AI APP (${platform})`;
	return label.slice(0, 64);
}

async function postJson(
	path: string,
	body: unknown,
	signal?: AbortSignal,
): Promise<{ status: number; payload: Record<string, unknown> }> {
	const response = await fetch(`${zainoPortalOrigin()}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		signal: signal
			? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
			: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	const payload = (await response.json().catch(() => ({}))) as Record<
		string,
		unknown
	>;
	return { status: response.status, payload };
}

/** Step 1: ask the portal for a device authorization. */
export async function startZainoDeviceAuth(options?: {
	signal?: AbortSignal;
}): Promise<ZainoDeviceAuthStart> {
	const { status, payload } = await postJson(
		"/api/auth/device",
		{ device_name: deviceName() },
		options?.signal,
	);
	if (status < 200 || status >= 300) {
		throw new ZainoDeviceAuthError(
			describeError(payload) ??
				`The Zaino portal rejected the sign-in request (HTTP ${status}).`,
			readErrorCode(payload) ?? "device_request_failed",
		);
	}

	const deviceCode = stringOr(payload.device_code, "");
	const userCode = stringOr(payload.user_code, "");
	const verificationUrl = stringOr(payload.verification_url, "");
	if (!deviceCode || !userCode || !verificationUrl) {
		throw new ZainoDeviceAuthError(
			"The Zaino portal returned an incomplete sign-in response.",
			"malformed_response",
		);
	}

	return {
		deviceCode,
		userCode,
		verificationUrl,
		expiresInSeconds: numberOr(payload.expires_in, DEFAULT_TTL_SECONDS),
		intervalSeconds: clampInterval(
			numberOr(payload.interval, DEFAULT_INTERVAL_SECONDS),
		),
	};
}

/**
 * Steps 2 and 3: open the approval page, then poll until the portal mints a
 * key. Polling is bounded by the code's own expiry, not a local timer.
 */
export async function completeZainoDeviceAuth(
	start: ZainoDeviceAuthStart,
	options: {
		signal?: AbortSignal;
		openUrl: (url: string) => void;
		onUserCode?: (userCode: string) => void;
	} = { openUrl: () => undefined },
): Promise<ZainoDeviceGrant> {
	let interval = start.intervalSeconds;
	const deadline = Date.now() + start.expiresInSeconds * 1000;

	options.openUrl(start.verificationUrl);
	options.onUserCode?.(start.userCode);

	for (;;) {
		if (options.signal?.aborted) {
			throw new ZainoDeviceAuthError("Sign-in was cancelled.", "cancelled");
		}
		if (Date.now() > deadline) {
			throw new ZainoDeviceAuthError(
				"This sign-in code expired. Start sign-in again.",
				"expired_token",
			);
		}

		const { status, payload } = await postJson(
			"/api/auth/device/token",
			{ device_code: start.deviceCode },
			options.signal,
		);

		if (status >= 200 && status < 300) {
			const token = stringOr(payload.token, "");
			if (!token) {
				throw new ZainoDeviceAuthError(
					"The portal approved the device but returned no key.",
					"malformed_response",
				);
			}
			return {
				token,
				models: Array.isArray(payload.models)
					? payload.models.filter(
							(model): model is string => typeof model === "string",
						)
					: [],
				expiresAt:
					typeof payload.expires_at === "string" ? payload.expires_at : null,
				user: readUser(payload.user),
				organization: readOrganization(payload.organization),
			};
		}

		switch (readErrorCode(payload)) {
			case "authorization_pending":
				await sleep(interval * 1000, undefined, { signal: options.signal });
				continue;
			case "slow_down":
				// RFC 8628 §3.5: add 5s to the interval and keep going.
				interval = clampInterval(interval + 5);
				await sleep(interval * 1000, undefined, { signal: options.signal });
				continue;
			case "expired_token":
				throw new ZainoDeviceAuthError(
					"This sign-in code expired. Start sign-in again.",
					"expired_token",
				);
			case "access_denied":
				throw new ZainoDeviceAuthError(
					"Sign-in was declined on the portal.",
					"access_denied",
				);
			case "invalid_grant":
				throw new ZainoDeviceAuthError(
					"This sign-in is no longer valid. Start sign-in again.",
					"invalid_grant",
				);
			case "payment_required":
				throw new ZainoDeviceAuthError(
					"Your Zaino plan has no active subscription. Pick a plan at zaino.soon.it, then sign in again.",
					"payment_required",
				);
			case "forbidden":
				throw new ZainoDeviceAuthError(
					"Your Zaino account is not a member of an organization with an active plan.",
					"forbidden",
				);
			default:
				throw new ZainoDeviceAuthError(
					describeError(payload) ??
						`The portal could not complete sign-in (HTTP ${status}).`,
					readErrorCode(payload) ?? "unknown",
				);
		}
	}
}

/**
 * The tier to start on: `smart` when the plan unlocks it (the balanced
 * default), otherwise the first alias the plan entitles.
 */
export function pickZainoModel(models: readonly string[]): string {
	if (models.includes("smart")) {
		return "smart";
	}
	return models[0] ?? "smart";
}

function readUser(value: unknown): ZainoDeviceGrant["user"] {
	const user = (value ?? {}) as Record<string, unknown>;
	return {
		id: stringOr(user.id, ""),
		email: stringOr(user.email, ""),
		name: typeof user.name === "string" ? user.name : null,
	};
}

function readOrganization(
	value: unknown,
): ZainoDeviceGrant["organization"] {
	const org = (value ?? {}) as Record<string, unknown>;
	return {
		id: stringOr(org.id, ""),
		slug: stringOr(org.slug, ""),
		name: stringOr(org.name, ""),
	};
}

function readErrorCode(payload: Record<string, unknown>): string | undefined {
	const error = payload.error as Record<string, unknown> | undefined;
	return typeof error?.code === "string" ? error.code : undefined;
}

function describeError(payload: Record<string, unknown>): string | undefined {
	const error = payload.error as Record<string, unknown> | undefined;
	if (typeof error?.message === "string") {
		return error.message;
	}
	return typeof payload.message === "string" ? payload.message : undefined;
}

function stringOr(value: unknown, fallback: string): string {
	return typeof value === "string" ? value : fallback;
}

function numberOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: fallback;
}

function clampInterval(seconds: number): number {
	return Math.min(MAX_INTERVAL_SECONDS, Math.max(MIN_INTERVAL_SECONDS, seconds));
}
