import { describe, expect, it } from "vitest";
import { toProviderConfig } from "./provider-settings";
import {
	applyZainoSettingsProfile,
	needsZainoSettingsProfile,
	ZAINO_MAX_INPUT_TOKENS,
	ZAINO_MAX_OUTPUT_TOKENS,
	ZAINO_TIMEOUT_MS,
} from "./zaino-transport";

describe("Zaino transport profile", () => {
	it("fills every missing field with the measured value", () => {
		const profiled = applyZainoSettingsProfile({});

		expect(profiled).toMatchObject({
			protocol: "openai-chat",
			client: undefined,
			maxTokens: ZAINO_MAX_OUTPUT_TOKENS,
			contextWindow: ZAINO_MAX_INPUT_TOKENS,
			timeout: ZAINO_TIMEOUT_MS,
		});
		expect(profiled.headers?.["X-Title"]).toBe("Zaino AI");
	});

	it("keeps a narrower output budget but never a narrower context", () => {
		const profiled = applyZainoSettingsProfile({
			maxTokens: 8_192,
			contextWindow: 200_000,
			timeout: 180_000,
		});

		// A smaller answer budget is a choice worth honouring.
		expect(profiled.maxTokens).toBe(8_192);
		// A smaller context or shorter timeout only costs the user tokens and
		// wall-clock, so both are raised to the measured ceiling.
		expect(profiled.contextWindow).toBe(ZAINO_MAX_INPUT_TOKENS);
		expect(profiled.timeout).toBe(ZAINO_TIMEOUT_MS);
	});

	it("drops a client that would re-route to the slower Responses endpoint", () => {
		const profiled = applyZainoSettingsProfile({ client: "openai" });
		expect(profiled.client).toBeUndefined();
		expect(profiled.protocol).toBe("openai-chat");
	});

	it("reports an entry that still needs the profile", () => {
		expect(needsZainoSettingsProfile({})).toBe(true);
		expect(
			needsZainoSettingsProfile({
				protocol: "openai-chat",
				maxTokens: ZAINO_MAX_OUTPUT_TOKENS,
				contextWindow: ZAINO_MAX_INPUT_TOKENS,
				timeout: ZAINO_TIMEOUT_MS,
			}),
		).toBe(false);
	});

	it("surfaces the profile through toProviderConfig", () => {
		const config = toProviderConfig(
			{
				provider: "zaino",
				model: "smart",
				baseUrl: "https://api.zaino.soon.it",
				auth: { accessToken: "zn-test" },
			},
			{ includeKnownModels: false },
		);

		expect(config).toMatchObject({
			baseUrl: "https://api.zaino.soon.it/v1",
			maxInputTokens: ZAINO_MAX_INPUT_TOKENS,
			maxOutputTokens: ZAINO_MAX_OUTPUT_TOKENS,
			timeoutMs: ZAINO_TIMEOUT_MS,
		});
		// Chat Completions: no Responses routing, no explicit client.
		expect(config.clientType).toBeUndefined();
		expect(config.routingProviderId).toBeUndefined();
	});

	it("leaves other providers untouched", () => {
		const config = toProviderConfig(
			{
				provider: "openai-compatible",
				model: "my-model",
				baseUrl: "https://example.test/v1",
				timeout: 5_000,
			},
			{ includeKnownModels: false },
		);
		expect(config.timeoutMs).toBe(5_000);
		expect(config.maxInputTokens).toBeUndefined();
	});
});
