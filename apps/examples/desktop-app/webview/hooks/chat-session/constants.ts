import type { ChatSessionConfig } from "@/lib/chat-schema";
import { desktopClient } from "@/lib/desktop-client";
import {
	type ExecutionTarget,
	readExecutionTargetFromWindow,
	readModelSelectionStorageFromWindow,
} from "@/lib/model-selection";
import { normalizeProviderId } from "@/lib/provider-id";
import {
	LOCAL_WORKSPACE_ENVIRONMENT_ID,
	readWorkspaceSelectionFromWindow,
} from "@/lib/workspace-paths";

export const CHAT_TRANSPORT_UNAVAILABLE_MESSAGE =
	"Chat connection is unavailable. Reopen the app window to restore realtime chat.";
export const CHAT_WS_ENDPOINT_RETRY_ATTEMPTS = 60;
export const CHAT_WS_ENDPOINT_RETRY_DELAY_MS = 100;
export const CHAT_WS_RECONNECT_BASE_DELAY_MS = 300;
export const CHAT_WS_RECONNECT_MAX_DELAY_MS = 3000;
export const CHAT_WS_REQUEST_TIMEOUT_MS = 120000;
export { OAUTH_PROVIDER_IDS as OAUTH_MANAGED_PROVIDERS } from "@/lib/provider-connection";

/**
 * The tier a new conversation starts on. Deliberately the gateway alias, not
 * an upstream model id: this client must never learn or display the engine
 * behind an alias, and `smart` is the balanced default every plan unlocks.
 */
export const ZAINO_DEFAULT_MODEL_ID = "smart";
const BUNDLED_DEFAULT_MODEL_ID = ZAINO_DEFAULT_MODEL_ID;

/**
 * The only model ids this build may send. A remembered selection is trusted
 * as-is by this function, so a value carried over from an older build — an
 * upstream id like `cline-free/nemotron-3.5-super-vl`, or a retired alias —
 * used to reach the gateway and fail with "Unknown model". Validation happens
 * here because this is the one place a stored model becomes a session's model;
 * the picker's own guard runs later and cannot help the first turn.
 */
const ZAINO_MODEL_IDS = new Set(["fast", "smart", "frontier", "fable"]);

function sanitizeZainoModel(model: string | undefined): string | undefined {
	if (!model) return undefined;
	const trimmed = model.trim();
	if (!trimmed) return undefined;
	// Cloud picks were stored as `cline-pass/<id>` before the provider was
	// collapsed to `zaino`; keep the bare id if it is still one of ours.
	const bare = trimmed.replace(/^cline-pass\//, "");
	return ZAINO_MODEL_IDS.has(bare) ? bare : undefined;
}

let liveDefaultModelId: string | undefined;
let liveDefaultModelRequest: Promise<string | undefined> | undefined;

/**
 * Loads the live feed's first free model in the background. Never awaited by
 * the UI: callers keep the bundled default until it resolves, and it resolves
 * to undefined (keeping the bundled default) when the feed is unreachable.
 */
export function loadLiveClineDefaultModelId(): Promise<string | undefined> {
	liveDefaultModelRequest ??= desktopClient
		.invoke<{ free?: { id: string }[] }>("list_cline_recommended_models")
		.then((response) => {
			liveDefaultModelId = response?.free?.[0]?.id || undefined;
			return liveDefaultModelId;
		})
		.catch(() => undefined);
	return liveDefaultModelRequest;
}

/**
 * Whether `config` is still the untouched new-user default, so a late live
 * default may replace it without overriding anything the user chose.
 */
export function isUntouchedDefaultModel(config: ChatSessionConfig): boolean {
	return (
		config.provider === DEFAULT_CHAT_CONFIG.provider &&
		config.model === BUNDLED_DEFAULT_MODEL_ID &&
		// Cloud picks are stored under their own scope.
		!readModelSelectionStorageFromWindow(config.executionTarget)
			.lastModelByProvider[config.provider]
	);
}

export const DEFAULT_CHAT_CONFIG: ChatSessionConfig = {
	sessionId: undefined,
	executionTarget: "local",
	repoUrl: undefined,
	workspaceRoot: "",
	cwd: "",
	environmentId: LOCAL_WORKSPACE_ENVIRONMENT_ID,
	provider: "zaino",
	// New users start on the first bundled free model.
	model: BUNDLED_DEFAULT_MODEL_ID,
	apiKey: process.env.CLINE_API_KEY || "",
	mode: "act",
	systemPrompt: undefined,
	maxIterations: undefined,
	thinking: undefined,
	reasoningEffort: undefined,
	enableTools: true,
	autoApproveTools: true,
	missionStepInterval: undefined,
	missionTimeIntervalMs: undefined,
};

export function getInitialChatConfig(
	environmentId: string,
	options?: { executionTarget?: ExecutionTarget },
): ChatSessionConfig {
	const selection = readModelSelectionStorageFromWindow();
	const workspaceSelection = readWorkspaceSelectionFromWindow(environmentId);
	const rememberedProvider = normalizeProviderId(selection.lastProvider);
	const rememberedModelForProvider = rememberedProvider
		? (selection.lastModelByProvider[rememberedProvider] ??
			selection.lastModelByProvider[selection.lastProvider.trim()])
		: undefined;
	const rememberedModelForDefaultProvider =
		selection.lastModelByProvider[DEFAULT_CHAT_CONFIG.provider];
	const provider = rememberedProvider || DEFAULT_CHAT_CONFIG.provider;
	// A stale remembered id must not become the first turn's model: the gateway
	// rejects anything outside the four aliases, and the failure surfaces as a
	// raw "Unknown model" card before the user has typed anything.
	// Only the Zaino provider's ids are aliases this build constrains; a saved
	// selection for any other provider is left exactly as the user set it.
	const constrainToAliases = provider === DEFAULT_CHAT_CONFIG.provider;
	const remembered = constrainToAliases
		? (sanitizeZainoModel(rememberedModelForProvider) ??
			sanitizeZainoModel(rememberedModelForDefaultProvider))
		: rememberedModelForProvider;
	const fallbackModel = constrainToAliases
		? (liveDefaultModelId ?? DEFAULT_CHAT_CONFIG.model)
		: (remembered ?? DEFAULT_CHAT_CONFIG.model);
	const model = remembered ?? fallbackModel;

	const local: ChatSessionConfig = {
		...DEFAULT_CHAT_CONFIG,
		environmentId,
		provider,
		model,
		workspaceRoot: workspaceSelection.lastWorkspace,
		cwd: workspaceSelection.lastWorkspace,
	};
	// Cloud preferences apply only to the local environment.
	const executionTarget =
		options?.executionTarget ??
		(environmentId === LOCAL_WORKSPACE_ENVIRONMENT_ID
			? readExecutionTargetFromWindow()
			: "local");
	if (executionTarget !== "cloud") {
		return local;
	}
	return {
		...local,
		executionTarget: "cloud",
		provider: DEFAULT_CHAT_CONFIG.provider,
		model: getInitialCloudModel(provider, model),
		workspaceRoot: "",
		cwd: "",
	};
}

/**
 * The Cloud model picked in the model picker, else the local model when it is
 * the same metered transport. Zaino is the only provider this build serves —
 * `isClineProvider` names the inherited ids and would answer false for it, so
 * a local pick would silently fall back to the default.
 */
export function getInitialCloudModel(
	localProvider: string,
	localModel: string,
): string {
	const remembered = readModelSelectionStorageFromWindow("cloud")
		.lastModelByProvider.zaino;
	if (remembered) {
		return remembered;
	}
	return normalizeProviderId(localProvider) === "zaino" && localModel
		? localModel
		: ZAINO_DEFAULT_MODEL_ID;
}
