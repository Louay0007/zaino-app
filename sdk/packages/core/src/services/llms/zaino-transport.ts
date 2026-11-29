/**
 * Zaino's transport profile.
 *
 * Every field here was decided from a measurement against the live gateway
 * on 2026-11-28, not from a provider default:
 *
 * - **Chat Completions** (`/v1/chat/completions`) is the wire format. Median
 *   time-to-first-token over three streaming samples each: chat 2.05s,
 *   `/v1/responses` 2.24s, `/v1/messages` 3.32s. It is also the only format
 *   the edge meters on (see `edge/server.mjs`), so choosing it keeps usage
 *   accounting exact instead of relying on the shim.
 * - **1,048,576 input tokens** is what `GET /v1/models` advertises for every
 *   alias and what `config/litellm.yaml` sets. Verified: a 400,053-token
 *   prompt returned 200, so the client must not clip below the server.
 * - **65,536 output tokens** is the advertised ceiling; anything lower wastes
 *   the budget on long answers.
 * - **600s timeout** matches `timeout: 600` on every LiteLLM deployment. The
 *   old 180s cut long agent runs off mid-stream and wasted the upstream call.
 */

export const ZAINO_CHAT_PROTOCOL = "openai-chat" as const;

/** Advertised by `GET /v1/models` and set in `config/litellm.yaml`. */
export const ZAINO_MAX_INPUT_TOKENS = 1_048_576;
export const ZAINO_MAX_OUTPUT_TOKENS = 65_536;

/** Matches the `timeout: 600` on every Zaino deployment. */
export const ZAINO_TIMEOUT_MS = 600_000;

/**
 * Reasoning is **off** by default, measured 2026-11-28:
 *
 * - Codegen, `max_tokens: 16000`: `none` 6.0s / 472 tokens / working code;
 *   `low` 29.7s / 6,456 tokens (5,547 of them reasoning) for a comparable
 *   answer. Same task, ~5x the wall-clock and ~13x the billed tokens.
 * - A three-sentence debugging answer: 4.96s vs 7.85s at equal quality.
 *
 * `low` also has a footgun the default must not expose: with a 2,000-token
 * budget it spent every token on reasoning and returned *empty* content with
 * `finish_reason: stop`. See {@link ZAINO_REASONING_SAFE_OUTPUT_TOKENS}.
 */
export const ZAINO_DEFAULT_REASONING_EFFORT = "none" as const;

/**
 * Below this output budget a reasoning request can exhaust the cap before
 * emitting any answer, so the caller is asked to raise the budget instead of
 * silently returning nothing.
 */
export const ZAINO_REASONING_SAFE_OUTPUT_TOKENS = 4_096;

/**
 * Headers the gateway understands. `X-Title`/`HTTP-Referer` are what the
 * upstream uses to attribute traffic; they are already the Zaino values, and
 * pinning them here keeps a stray stored header from overriding them.
 */
export const ZAINO_REQUEST_HEADERS: Readonly<Record<string, string>> = {
	"X-Title": "Zaino AI",
	"HTTP-Referer": "https://zaino.soon.it",
};

/**
 * Applies the profile to a persisted settings entry. Explicit user choices
 * that are *narrower* are respected only where narrowing is meaningful
 * (a smaller output budget), while values that would silently degrade the
 * model — a missing context window, a shorter timeout, a different protocol —
 * are corrected.
 */
export function applyZainoSettingsProfile<
	T extends {
		protocol?: string;
		client?: string;
		maxTokens?: number;
		contextWindow?: number;
		timeout?: number;
		headers?: Record<string, string>;
	},
>(settings: T): T {
	const maxTokens =
		typeof settings.maxTokens === "number" &&
		settings.maxTokens > 0 &&
		settings.maxTokens <= ZAINO_MAX_OUTPUT_TOKENS
			? settings.maxTokens
			: ZAINO_MAX_OUTPUT_TOKENS;

	const contextWindow =
		typeof settings.contextWindow === "number" &&
		settings.contextWindow > 0
			? Math.max(settings.contextWindow, ZAINO_MAX_INPUT_TOKENS)
			: ZAINO_MAX_INPUT_TOKENS;

	const timeout =
		typeof settings.timeout === "number" && settings.timeout >= ZAINO_TIMEOUT_MS
			? settings.timeout
			: ZAINO_TIMEOUT_MS;

	return {
		...settings,
		protocol: ZAINO_CHAT_PROTOCOL,
		// `client` would re-route through the Responses adapter, which measured
		// slower and is served by the shim rather than metered directly.
		client: undefined,
		maxTokens,
		contextWindow,
		timeout,
		headers: { ...ZAINO_REQUEST_HEADERS, ...(settings.headers ?? {}) },
	};
}

/**
 * Raises an undersized output budget when reasoning is on.
 *
 * Measured: a reasoning request with a 2,000-token cap returned
 * `finish_reason: stop`, empty content and 2,000 reasoning tokens — a silent
 * failure the UI could only report as a blank answer. A budget large enough
 * for thinking *and* the answer removes it.
 */
export function ensureReasoningBudget(
	maxTokens: number | undefined,
	reasoningEffort: string | undefined,
): number {
	const budget =
		typeof maxTokens === "number" && maxTokens > 0
			? maxTokens
			: ZAINO_MAX_OUTPUT_TOKENS;
	if (reasoningEffort === undefined || reasoningEffort === "none") {
		return budget;
	}
	return Math.max(budget, ZAINO_REASONING_SAFE_OUTPUT_TOKENS);
}

/** True when a stored entry is missing any part of the profile. */
export function needsZainoSettingsProfile(settings: {
	protocol?: string;
	client?: string;
	maxTokens?: number;
	contextWindow?: number;
	timeout?: number;
}): boolean {
	return (
		settings.protocol !== ZAINO_CHAT_PROTOCOL ||
		settings.client !== undefined ||
		settings.maxTokens !== ZAINO_MAX_OUTPUT_TOKENS ||
		(settings.contextWindow ?? 0) < ZAINO_MAX_INPUT_TOKENS ||
		(settings.timeout ?? 0) < ZAINO_TIMEOUT_MS
	);
}
