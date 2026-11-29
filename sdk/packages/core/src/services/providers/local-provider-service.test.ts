import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as LlmsModels from "@cline/llms";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetClineRecommendedModelsCacheForTests } from "../llms/cline-recommended-models";
import {
	clearLiveModelsCatalogCache,
	clearPrivateModelsCatalogCache,
} from "../llms/provider-defaults";
import { ProviderSettingsManager } from "../storage/provider-settings-manager";
import {
	parseModelsFile,
	registerCustomProvider,
	toProviderModel,
} from "./local-provider-registry";
import {
	addLocalProvider,
	createConfiguredStreamingTranscriptionSession,
	getLocalProviderModels,
	getLocalTranscriptionModels,
	isDedicatedTranscriptionModel,
	listLocalProviders,
	markLocalProviderEnabled,
	normalizeOAuthProvider,
	resolveLocalClineAuthToken,
	saveLocalProviderSettings,
	saveVoiceInputSettings,
	transcribeConfiguredVoiceInput,
	transcribeLocalAudio,
} from "./local-provider-service";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTempManager(): {
	manager: ProviderSettingsManager;
	cleanup: () => void;
} {
	const dir = mkdtempSync(
		path.join(os.tmpdir(), "local-provider-service-test-"),
	);
	const manager = new ProviderSettingsManager({
		filePath: path.join(dir, "providers.json"),
	});
	return {
		manager,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

// ---------------------------------------------------------------------------
// Shared state reset
// ---------------------------------------------------------------------------

afterEach(() => {
	clearLiveModelsCatalogCache();
	clearPrivateModelsCatalogCache();
	resetClineRecommendedModelsCacheForTests();
	LlmsModels.resetRegistry();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("live provider model loading", () => {
	it.each([
		"baseten",
		"hicap",
		"poolside",
		"litellm",
	])("does not fetch public models for unconfigured %s", async (providerId) => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		await getLocalProviderModels(providerId);
		expect(fetchMock).not.toHaveBeenCalled();
	});

});

describe("models registry parsing", () => {
	it("accepts model entries that use the record key as the model id", async () => {
		const parsed = parseModelsFile({
			version: 1,
			providers: {
				"schema-provider": {
					provider: {
						name: "Schema Provider",
						baseUrl: "https://schema.example.invalid/v1",
						defaultModelId: "alpha",
						protocol: "openai-responses",
					},
					models: {
						alpha: {
							name: "Alpha",
							capabilities: ["reasoning"],
							inputPrice: 1.25,
							outputPrice: 3.5,
							cacheReadsPrice: 0.25,
							cacheWritesPrice: 1.5,
							temperature: 0.2,
						},
					},
				},
			},
		});

		const entry = parsed.providers["schema-provider"];
		expect(entry?.models?.alpha?.id).toBeUndefined();
		if (!entry) {
			throw new Error("expected parsed provider entry");
		}

		registerCustomProvider("schema-provider", entry);

		await expect(
			LlmsModels.getProvider("schema-provider"),
		).resolves.toMatchObject({
			id: "schema-provider",
			protocol: "openai-responses",
			client: "openai",
		});
		await expect(
			LlmsModels.getModelsForProvider("schema-provider"),
		).resolves.toMatchObject({
			alpha: {
				pricing: {
					input: 1.25,
					output: 3.5,
					cacheRead: 0.25,
					cacheWrite: 1.5,
				},
				temperature: 0.2,
			},
		});
	});

	it("drops invalid model numbers and lets explicit capability booleans win", async () => {
		const parsed = parseModelsFile({
			version: 1,
			providers: {
				"normalized-provider": {
					provider: {
						name: "Normalized Provider",
						baseUrl: "https://normalized.example.invalid/v1",
					},
					models: {
						alpha: {
							maxTokens: -1,
							contextWindow: Number.POSITIVE_INFINITY,
							maxInputTokens: 0,
							capabilities: ["images", "files", "reasoning", "tools"],
							supportsVision: false,
							supportsAttachments: false,
							supportsReasoning: false,
							inputPrice: Number.NaN,
							outputPrice: 2,
							cacheReadsPrice: -1,
							temperature: -1,
							apiFormat: "openai-responses",
						},
					},
				},
			},
		});

		const entry = parsed.providers["normalized-provider"];
		expect(entry?.models?.alpha).toEqual({
			capabilities: ["images", "files", "reasoning", "tools"],
			supportsVision: false,
			supportsAttachments: false,
			supportsReasoning: false,
			outputPrice: 2,
			apiFormat: "openai-responses",
		});
		if (!entry) {
			throw new Error("expected normalized provider entry");
		}

		registerCustomProvider("normalized-provider", entry);

		await expect(
			LlmsModels.getModelsForProvider("normalized-provider"),
		).resolves.toMatchObject({
			alpha: {
				capabilities: ["tools"],
				apiFormat: "openai-responses",
				pricing: { output: 2 },
			},
		});
		const model = (await LlmsModels.getModelsForProvider("normalized-provider"))
			.alpha;
		expect(model).not.toHaveProperty("maxTokens");
		expect(model).not.toHaveProperty("contextWindow");
		expect(model).not.toHaveProperty("maxInputTokens");
		expect(model).not.toHaveProperty("temperature");
	});

	it("seeds tool calling and reasoning when capabilities are synthesized purely from boolean flags", async () => {
		const parsed = parseModelsFile({
			version: 1,
			providers: {
				"boolean-only-provider": {
					provider: {
						name: "Boolean Only Provider",
						baseUrl: "https://boolean-only.example.invalid/v1",
					},
					models: {
						// No explicit capabilities list: the entry only carries the
						// boolean convenience flag. The synthesized list must include
						// "tools", otherwise a non-empty list without it reads as an
						// authoritative denial to modelSupportsToolCalling (#13463).
						reasoner: {
							contextWindow: 16000,
							supportsReasoning: true,
						},
						// No flags at all: the capability list must stay absent so the
						// runtime keeps its fail-open behavior.
						bare: {
							contextWindow: 16000,
						},
						// Explicit partial list on a non-catalog model: nothing can
						// author a "no tools" stored entry (the VS Code legacy
						// migration writes exactly this shape), so "tools" must be
						// seeded here too.
						"partial-list": {
							capabilities: ["prompt-cache"],
						},
						// Non-language models must not gain a tools claim.
						"image-gen": {
							operation: "image-generation",
							capabilities: ["images"],
						},
						// Only a vision flag (what a settings UI's Supports Images
						// tick writes) must not read as a reasoning denial.
						"vision-only": {
							supportsVision: true,
						},
						// An explicit denial survives the seeding.
						"no-reasoning": {
							supportsVision: true,
							supportsReasoning: false,
						},
					},
				},
			},
		});

		const entry = parsed.providers["boolean-only-provider"];
		if (!entry) {
			throw new Error("expected boolean-only provider entry");
		}

		registerCustomProvider("boolean-only-provider", entry);

		const models = await LlmsModels.getModelsForProvider(
			"boolean-only-provider",
		);
		expect(models.reasoner?.capabilities).toEqual(
			expect.arrayContaining(["reasoning", "tools"]),
		);
		expect(models.bare).not.toHaveProperty("capabilities");
		expect(models["partial-list"]?.capabilities).toEqual(
			expect.arrayContaining(["prompt-cache", "reasoning", "tools"]),
		);
		expect(models["image-gen"]?.capabilities).not.toContain("tools");
		expect(models["image-gen"]?.capabilities).not.toContain("reasoning");
		expect(models["vision-only"]?.capabilities).toEqual(
			expect.arrayContaining(["images", "reasoning", "tools"]),
		);
		expect(models["no-reasoning"]?.capabilities).toEqual(
			expect.arrayContaining(["images", "tools"]),
		);
		expect(models["no-reasoning"]?.capabilities).not.toContain("reasoning");
	});

	it("keeps generated tool support when stale OpenCode Go metadata shadows a catalog model", async () => {
		const generatedModel =
			LlmsModels.getGeneratedModelsForProvider("opencode-go")["glm-5.3"];
		expect(generatedModel?.capabilities).toContain("tools");

		const parsed = parseModelsFile({
			version: 1,
			providers: {
				"opencode-go": {
					models: {
						"glm-5.3": {
							// Older clients persisted only capability projections they
							// understood. Once v4.1.11 began gating tools, this partial
							// list shadowed the catalog's "tools" capability and disabled
							// every edit/read tool for the model.
							capabilities: ["reasoning", "prompt-cache"],
						},
					},
				},
			},
		});

		const entry = parsed.providers["opencode-go"];
		if (!entry) {
			throw new Error("expected OpenCode Go provider entry");
		}

		registerCustomProvider("opencode-go", entry);

		const model = (await LlmsModels.getModelsForProvider("opencode-go"))[
			"glm-5.3"
		];
		expect(model?.capabilities).toEqual(
			expect.arrayContaining([
				"tools",
				"reasoning",
				"prompt-cache",
				"structured_output",
			]),
		);
	});

	it("skips malformed provider entries while preserving valid providers", () => {
		expect(
			parseModelsFile({
				version: 1,
				providers: {
					valid: {
						provider: {
							name: "Valid",
							baseUrl: "https://valid.example.invalid/v1",
						},
						models: {
							alpha: {
								name: "Alpha",
							},
						},
					},
					broken: {
						provider: {
							name: "Broken",
							baseUrl: 42,
						},
					},
				},
			}),
		).toEqual({
			version: 1,
			providers: {
				valid: {
					provider: {
						name: "Valid",
						baseUrl: "https://valid.example.invalid/v1",
					},
					models: {
						alpha: {
							name: "Alpha",
						},
					},
				},
			},
		});
	});

	it("falls back to an empty registry when the file shape is malformed", () => {
		expect(
			parseModelsFile({
				version: 1,
				providers: [],
			}),
		).toEqual({ version: 1, providers: {} });
	});
});

// ===========================================================================
// addLocalProvider – validation guards
// ===========================================================================

describe("addLocalProvider – validation", () => {
	let manager: ProviderSettingsManager;
	let cleanup: () => void;

	beforeEach(() => {
		({ manager, cleanup } = makeTempManager());
	});

	afterEach(() => cleanup());

	it("throws when providerId is empty", async () => {
		await expect(
			addLocalProvider(manager, {
				providerId: "   ",
				name: "X",
				baseUrl: "https://example.invalid",
				models: ["m"],
			}),
		).rejects.toThrow("providerId is required");
	});

});

// ===========================================================================
// addLocalProvider – capabilities → vision / reasoning flags

// ===========================================================================

describe("addLocalProvider – capabilities", () => {
	let manager: ProviderSettingsManager;
	let cleanup: () => void;

	beforeEach(() => {
		({ manager, cleanup } = makeTempManager());
	});

	afterEach(() => cleanup());

	it("exposes the model context window to provider catalog consumers", () => {
		expect(
			toProviderModel("wide-model", {
				name: "Wide Model",
				contextWindow: 1_000_000,
			}),
		).toMatchObject({
			id: "wide-model",
			name: "Wide Model",
			contextWindow: 1_000_000,
		});
	});

	it("preserves operation routing facts for provider catalog consumers", () => {
		expect(
			toProviderModel("realtime-whisper", {
				name: "Realtime Whisper",
				operation: "transcription",
				operationModes: ["streaming"],
				modalities: { input: ["audio"], output: ["text"] },
			}),
		).toMatchObject({
			operation: "transcription",
			operationModes: ["streaming"],
			inputModalities: ["audio"],
			outputModalities: ["text"],
		});
	});

	it.each([
		["absent", undefined],
		["empty", [] as const],
	])("leaves capability support undeclared when the list is %s", (_label, capabilities) => {
		expect(
			toProviderModel("sparse-model", {
				name: "Sparse Model",
				...(capabilities === undefined
					? {}
					: { capabilities: [...capabilities] }),
			}),
		).toMatchObject({
			supportsVision: undefined,
			supportsAttachments: undefined,
			supportsReasoning: undefined,
		});
	});

	it("reports a populated capability list as authoritative", () => {
		expect(
			toProviderModel("vision-only", {
				name: "Vision Only",
				capabilities: ["images"],
			}),
		).toMatchObject({
			supportsVision: true,
			supportsAttachments: false,
			supportsReasoning: false,
		});
	});

	it("uses an empty LiteLLM model list when no private model list is fetched", async () => {
		manager.saveProviderSettings(
			{
				provider: "litellm",
				baseUrl: "http://localhost:4010",
				model: "gpt-4o",
			},
			{ setLastUsed: false },
		);
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		const { models } = await getLocalProviderModels(
			"litellm",
			manager.getProviderConfig("litellm"),
		);

		expect(fetchMock).not.toHaveBeenCalled();
		expect(models).toEqual([]);
	});

});

describe("audio transcription", () => {
	let manager: ProviderSettingsManager;
	let cleanup: () => void;

	beforeEach(async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({})),
		);
		({ manager, cleanup } = makeTempManager());
		manager.saveProviderSettings(
			{
				provider: "groq",
				model: "whisper-large-v3",
				apiKey: "audio-key",
			},
			{ setLastUsed: false },
		);
		LlmsModels.registerModel("groq", "whisper-large-v3", {
			id: "whisper-large-v3",
			name: "Whisper Large v3",
			operation: "transcription",
			operationModes: ["batch"],
			modalities: { input: ["audio"], output: ["text"] },
		});
	});

	afterEach(() => cleanup());

	it("requires exact audio-to-text modalities instead of trusting operation labels", () => {
		expect(
			isDedicatedTranscriptionModel({
				inputModalities: ["audio"],
				outputModalities: ["text"],
			}),
		).toBe(true);
		expect(
			isDedicatedTranscriptionModel({
				operation: "transcription",
			}),
		).toBe(false);
		expect(
			isDedicatedTranscriptionModel({
				operation: "transcription",
				inputModalities: ["audio", "text", "image"],
				outputModalities: ["text"],
			}),
		).toBe(false);
		expect(
			isDedicatedTranscriptionModel({
				operation: "speech-generation",
			}),
		).toBe(false);
		expect(
			isDedicatedTranscriptionModel({
				operation: "language",
			}),
		).toBe(false);
	});

	it("transcribes with the configured provider and requested model", async () => {
		const transcribeSpy = vi
			.spyOn(LlmsModels, "transcribeAudio")
			.mockResolvedValue({ text: "transcribed text" });

		await expect(
			transcribeLocalAudio(manager, {
				providerId: "groq",
				modelId: "whisper-large-v3",
				audio: new Uint8Array([1, 2, 3]),
			}),
		).resolves.toEqual({ text: "transcribed text" });
		expect(transcribeSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				modelId: "whisper-large-v3",
				audio: new Uint8Array([1, 2, 3]),
				providerConfig: expect.objectContaining({
					providerId: "groq",
					apiKey: "audio-key",
				}),
			}),
		);
	});

	it.each([
		["openai-native", "gpt-realtime-whisper"],
		["elevenlabs", "scribe_v2_realtime"],
	])("offers and saves streaming transcription for %s", async (providerId, modelId) => {
		manager.saveProviderSettings(
			{ provider: providerId, apiKey: "audio-key" },
			{ setLastUsed: false },
		);
		const { models } = await getLocalTranscriptionModels(providerId);
		expect(models).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: modelId, operationModes: ["streaming"] }),
			]),
		);
		await saveVoiceInputSettings(manager, { providerId, modelId });
		expect(manager.getVoiceInputSettings()).toMatchObject({
			providerId,
			modelId,
		});
	});

	it("rejects batch-only models for voice input", async () => {
		await expect(
			saveVoiceInputSettings(manager, {
				providerId: "groq",
				modelId: "whisper-large-v3",
			}),
		).rejects.toThrow("does not support streaming transcription");
		expect(manager.getVoiceInputSettings()).toBeUndefined();
	});

	it.each([
		["groq", "realtime-whisper"],
	])("rejects streaming models on the batch-only %s transport", async (providerId, modelId) => {
		manager.saveProviderSettings(
			{ provider: providerId, apiKey: "audio-key" },
			{ setLastUsed: false },
		);
		LlmsModels.registerModel(providerId, modelId, {
			id: modelId,
			operation: "transcription",
			operationModes: ["streaming"],
			modalities: { input: ["audio"], output: ["text"] },
		});
		await expect(
			saveVoiceInputSettings(manager, {
				providerId,
				modelId,
			}),
		).rejects.toThrow("not a dedicated audio-to-text transcription model");
		manager.setVoiceInputSettings({ providerId, modelId });
		await expect(
			createConfiguredStreamingTranscriptionSession(manager),
		).rejects.toThrow("does not support streaming transcription");
	});

	it("rejects a voice input selection that is not an audio-to-text model", async () => {
		await expect(
			saveVoiceInputSettings(manager, {
				providerId: "groq",
				modelId: "missing-model",
			}),
		).rejects.toThrow(
			'Model "missing-model" is not a dedicated audio-to-text transcription model',
		);
		expect(manager.getVoiceInputSettings()).toBeUndefined();
	});

	it("resolves the built-in ElevenLabs endpoint from providers.json", async () => {
		manager.saveProviderSettings(
			{
				provider: "elevenlabs",
				model: "scribe_v2",
				apiKey: "eleven-key",
			},
			{ setLastUsed: false },
		);
		const transcribeSpy = vi
			.spyOn(LlmsModels, "transcribeAudio")
			.mockResolvedValue({ text: "ElevenLabs transcript" });

		await expect(
			transcribeLocalAudio(manager, {
				providerId: "elevenlabs",
				modelId: "scribe_v2",
				audio: new Uint8Array([1, 2, 3]),
			}),
		).resolves.toEqual({ text: "ElevenLabs transcript" });
		expect(transcribeSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				modelId: "scribe_v2",
				providerConfig: expect.objectContaining({
					providerId: "elevenlabs",
					apiKey: "eleven-key",
					baseUrl: "https://api.elevenlabs.io/v1",
				}),
			}),
		);
	});
});

// ===========================================================================
// models.json – built-in provider model overlays
// ===========================================================================

describe("authoritative voice model validation", () => {
	let manager: ProviderSettingsManager;
	let cleanup: () => void;
	let catalog: Array<Record<string, unknown>>;

	beforeEach(() => {
		({ manager, cleanup } = makeTempManager());
		manager.saveProviderSettings(
			{ provider: "vercel-ai-gateway", apiKey: "gateway-key" },
			{ setLastUsed: false },
		);
		catalog = [
			{
				id: "multimodal-live",
				type: "transcription",
				tags: ["websocket-transcription"],
				supported_specifications: ["v4"],
				modalities: { input: ["audio", "text", "image"], output: ["text"] },
			},
			{
				modalities: { input: ["audio"], output: ["text"] },
				id: "new/voice-model",
				type: "transcription",
				tags: ["websocket-transcription"],
				supported_specifications: ["v4"],
			},
			{
				modalities: { input: ["audio"], output: ["text"] },
				id: "google/gemini-3.5-transcribe-live",
				type: "transcription",
				supported_specifications: ["v4"],
				tags: ["websocket-transcription"],
			},
			{
				id: "transcribe-chat",
				type: "language",
				supported_specifications: ["v4"],
			},
		];
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ data: catalog })),
		);
	});
	afterEach(() => cleanup());

	it("uses current transcription models without merging removed bundled entries", async () => {
		const { models } = await getLocalTranscriptionModels("vercel-ai-gateway");
		expect(models.map((model) => model.id)).toEqual([
			"google/gemini-3.5-transcribe-live",
			"new/voice-model",
		]);
		await expect(
			saveVoiceInputSettings(manager, {
				providerId: "vercel-ai-gateway",
				modelId: "new/voice-model",
			}),
		).resolves.toMatchObject({ voiceInput: { modelId: "new/voice-model" } });
	});

	it.each([
		"transcribe-chat",
		"multimodal-live",
		"fish-audio/transcribe-1-free",
	])("rejects invalid or removed model %s on save and execution", async (modelId) => {
		const transcribe = vi.spyOn(LlmsModels, "transcribeAudio");
		const stream = vi.spyOn(
			LlmsModels,
			"createStreamingAudioTranscriptionSession",
		);
		await expect(
			saveVoiceInputSettings(manager, {
				providerId: "vercel-ai-gateway",
				modelId,
			}),
		).rejects.toThrow("not a dedicated audio-to-text transcription model");
		manager.setVoiceInputSettings({ providerId: "vercel-ai-gateway", modelId });
		await expect(
			transcribeConfiguredVoiceInput(manager, { audio: new Uint8Array([1]) }),
		).rejects.toThrow("not a dedicated audio-to-text transcription model");
		await expect(
			createConfiguredStreamingTranscriptionSession(manager),
		).rejects.toThrow("does not support streaming transcription");
		expect(transcribe).not.toHaveBeenCalled();
		expect(stream).not.toHaveBeenCalled();
	});

	it("revalidates a saved model when the upstream catalog changes", async () => {
		await saveVoiceInputSettings(manager, {
			providerId: "vercel-ai-gateway",
			modelId: "new/voice-model",
		});
		catalog = [];
		await expect(
			transcribeConfiguredVoiceInput(manager, { audio: new Uint8Array([1]) }),
		).rejects.toThrow("not a dedicated audio-to-text transcription model");
	});

	it("routes live models using gateway tags and rejects them on the batch path", async () => {
		const stream = vi
			.spyOn(LlmsModels, "createStreamingAudioTranscriptionSession")
			.mockResolvedValue({
				transport: "vercel-ai-gateway",
				modelId: "google/gemini-3.5-transcribe-live",
				baseUrl: "https://ai-gateway.vercel.sh/v4/ai",
				sampleRate: 24_000,
				token: "short-lived",
				url: "wss://gateway.test",
			});
		await saveVoiceInputSettings(manager, {
			providerId: "vercel-ai-gateway",
			modelId: "google/gemini-3.5-transcribe-live",
		});
		await expect(
			createConfiguredStreamingTranscriptionSession(manager),
		).resolves.toMatchObject({ token: "short-lived" });
		expect(stream).toHaveBeenCalledWith(
			expect.objectContaining({ modelId: "google/gemini-3.5-transcribe-live" }),
		);
		await expect(
			transcribeConfiguredVoiceInput(manager, { audio: new Uint8Array([1]) }),
		).rejects.toThrow("requires streaming transcription");
	});

	it("does not use stale models when the gateway cannot be verified", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("unavailable", { status: 503 })),
		);
		await expect(
			saveVoiceInputSettings(manager, {
				providerId: "vercel-ai-gateway",
				modelId: "openai/whisper-1",
			}),
		).rejects.toThrow("Unable to verify");
		expect(manager.getVoiceInputSettings()).toBeUndefined();
	});

	it("does not advertise voice models for providers without a transcription transport", async () => {
		LlmsModels.registerModel("anthropic", "transcribe", {
			id: "transcribe",
			operation: "transcription",
		});
		await expect(getLocalTranscriptionModels("anthropic")).resolves.toEqual({
			providerId: "anthropic",
			models: [],
		});
	});
});

// ===========================================================================
// listLocalProviders

// ===========================================================================

describe("listLocalProviders", () => {
	let manager: ProviderSettingsManager;
	let cleanup: () => void;

	beforeEach(() => {
		({ manager, cleanup } = makeTempManager());
	});

	afterEach(() => cleanup());

	it("hides Zaino when the Zaino feature flag is disabled", async () => {
		const { providers } = await listLocalProviders(manager, {
			isClinePassEnabled: false,
		});

		expect(providers.map((p) => p.id)).not.toContain("cline-pass");
	});

	it("marks alias providers enabled without copying shared OAuth credentials", async () => {
		manager.saveProviderSettings(
			{
				provider: "cline",
				auth: {
					accessToken: "shared-token",
					refreshToken: "shared-refresh",
				},
			},
			{ setLastUsed: false, tokenSource: "oauth" },
		);

		markLocalProviderEnabled(manager, "cline-pass", { tokenSource: "oauth" });

		const state = manager.read();
		expect(state.providers["cline-pass"]?.settings).toEqual({
			provider: "cline-pass",
		});
		expect(state.providers["cline-pass"]?.tokenSource).toBe("oauth");
	});
});

describe("zaino provider settings", () => {
	let manager: ProviderSettingsManager;
	let cleanup: () => void;

	beforeEach(() => {
		({ manager, cleanup } = makeTempManager());
	});

	afterEach(() => cleanup());

	it("updates the zaino api key and clears it when empty", async () => {
		await saveLocalProviderSettings(manager, {
			providerId: "zaino",
			apiKey: "new-key",
		});
		expect(manager.getProviderSettings("zaino")?.apiKey).toBe("new-key");

		await saveLocalProviderSettings(manager, { providerId: "zaino", apiKey: "" });
		expect(manager.getProviderSettings("zaino")).not.toHaveProperty("apiKey");
	});

	it("disabling zaino removes it and clears the last-used selection", async () => {
		await saveLocalProviderSettings(manager, {
			providerId: "zaino",
			apiKey: "key",
		});
		manager.saveProviderSettings(
			{ provider: "zaino", model: "smart" },
			{ setLastUsed: true },
		);

		const result = await saveLocalProviderSettings(manager, {
			providerId: "zaino",
			enabled: false,
		});

		expect(result.enabled).toBe(false);
		expect(manager.getProviderSettings("zaino")).toBeUndefined();
		expect(manager.getLastUsedProviderSettings()).toBeUndefined();
	});

	it("rejects a provider id outside zaino before touching persisted settings", async () => {
		const before = manager.read();
		await expect(
			saveLocalProviderSettings(manager, {
				providerId: "anthropic",
				apiKey: "key",
			}),
		).rejects.toThrow(/only supports the zaino provider/);
		expect(manager.read()).toEqual(before);
	});
});

// ===========================================================================
// normalizeOAuthProvider

// ===========================================================================

describe("normalizeOAuthProvider", () => {
	it("normalizes 'cline' to 'cline'", () => {
		expect(normalizeOAuthProvider("cline")).toBe("cline");
		expect(normalizeOAuthProvider("  CLINE  ")).toBe("cline");
	});

	it("normalizes 'oca' to 'oca'", () => {
		expect(normalizeOAuthProvider("oca")).toBe("oca");
		expect(normalizeOAuthProvider("OCA")).toBe("oca");
	});

	it("normalizes 'openai-codex' to 'openai-codex'", () => {
		expect(normalizeOAuthProvider("openai-codex")).toBe("openai-codex");
		expect(normalizeOAuthProvider("OPENAI-CODEX")).toBe("openai-codex");
	});

	it("throws for unsupported providers", () => {
		expect(() => normalizeOAuthProvider("anthropic")).toThrow(
			"does not support OAuth login",
		);
		expect(() => normalizeOAuthProvider("")).toThrow();
	});
});

// ===========================================================================
// resolveLocalClineAuthToken

// ===========================================================================

describe("resolveLocalClineAuthToken", () => {
	it("returns undefined when settings is undefined", () => {
		expect(resolveLocalClineAuthToken(undefined)).toBeUndefined();
	});

	it("returns accessToken when present", () => {
		expect(
			resolveLocalClineAuthToken({
				provider: "cline" as never,
				auth: { accessToken: "tok123" },
			}),
		).toBe("tok123");
	});

	it("falls back to apiKey when accessToken is absent", () => {
		expect(
			resolveLocalClineAuthToken({
				provider: "cline" as never,
				apiKey: "api-key-456",
			}),
		).toBe("api-key-456");
	});

	it("prefers accessToken over apiKey", () => {
		expect(
			resolveLocalClineAuthToken({
				provider: "cline" as never,
				apiKey: "api-key",
				auth: { accessToken: "access-token" },
			}),
		).toBe("access-token");
	});

	it("returns undefined when both accessToken and apiKey are empty strings", () => {
		expect(
			resolveLocalClineAuthToken({
				provider: "cline" as never,
				apiKey: "   ",
				auth: { accessToken: "  " },
			}),
		).toBeUndefined();
	});

	it("returns undefined when both fields are absent", () => {
		expect(
			resolveLocalClineAuthToken({ provider: "cline" as never }),
		).toBeUndefined();
	});
});
