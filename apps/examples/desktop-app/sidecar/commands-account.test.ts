import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isClineAccountNotAuthenticatedResult } from "../webview/lib/zaino-account-state";
import type { SidecarContext } from "./types";

const zainoSettingsMock = vi.hoisted(() => vi.fn());
const persistProviderSettingsMock = vi.hoisted(() => vi.fn());
const clineAccountServiceCtorMock = vi.hoisted(() => vi.fn());
const executeClineAccountActionMock = vi.hoisted(() => vi.fn());
const runProviderOAuthLoginMock = vi.hoisted(() => vi.fn());
const fetchZainoUsageMock = vi.hoisted(() => vi.fn());
let testDataDir: string;

vi.mock("./oauth-login", () => ({
	runCancellableProviderOAuthLogin: runProviderOAuthLoginMock,
	cancelProviderOAuthLogin: vi.fn(),
}));

// The Zaino branch runs the portal device grant in its own module; leaving it
// real would make this unit test poll the network.
const startZainoDeviceAuthMock = vi.hoisted(() => vi.fn());
const completeZainoDeviceAuthMock = vi.hoisted(() => vi.fn());
vi.mock("./zaino-device-auth", async () => {
	const actual = await vi.importActual<typeof import("./zaino-device-auth")>(
		"./zaino-device-auth",
	);
	return {
		...actual,
		startZainoDeviceAuth: startZainoDeviceAuthMock,
		completeZainoDeviceAuth: completeZainoDeviceAuthMock,
	};
});

vi.mock("./zaino-account", async () => {
	const actual =
		await vi.importActual<typeof import("./zaino-account")>("./zaino-account");
	return {
		...actual,
		// The HTTP call is the only thing worth faking: the mapping from the
		// portal's bundle to the identity shape stays real.
		fetchZainoUsage: fetchZainoUsageMock,
	};
});

vi.mock("./context", async () => ({
	...(await vi.importActual<typeof import("./context")>("./context")),
	ensureSharedHubClient: vi.fn().mockResolvedValue({}),
}));

vi.mock("@cline/core", async () => {
	const actual =
		await vi.importActual<typeof import("@cline/core")>("@cline/core");
	return {
		...actual,
		// Reaching either of these means the deleted Cline account path ran.
		ClineAccountService: class {
			constructor(options: unknown) {
				clineAccountServiceCtorMock(options);
			}
		},
		executeClineAccountAction: executeClineAccountActionMock,
		ProviderSettingsManager: class {
			getProviderSettings = zainoSettingsMock;
			saveProviderSettings = persistProviderSettingsMock;
			getFilePath = () => join(testDataDir, "providers.json");
		},
	};
});

function createContext() {
	const capture = vi.fn();
	const updateCommonProperties = vi.fn();
	const ctx = {
		telemetry: { capture, setDistinctId: vi.fn(), updateCommonProperties },
		logger: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
		wsClients: new Set(),
		liveSessions: new Map(),
	} as unknown as SidecarContext;
	return { ctx, capture, updateCommonProperties };
}

/** A signed-in Zaino entry, as the device grant writes it. */
function signedInSettings() {
	return {
		provider: "zaino",
		model: "smart",
		baseUrl: "https://api.zaino.soon.it/v1",
		auth: {
			accessToken: "zn-test-key",
			accountId: "user-1",
			organizationId: "org-1",
			organizationName: "Zaino",
			metadata: { email: "dev@example.com", name: "Dev" },
		},
	};
}

async function runAccount(ctx: SidecarContext, operation = "fetchMe") {
	const { handleCommand } = await import("./commands");
	return handleCommand(ctx, "cline_account", { action: "clineAccount", operation });
}

beforeEach(() => {
	testDataDir = mkdtempSync(join(tmpdir(), "commands-account-test-"));
	vi.stubEnv("CLINE_DATA_DIR", testDataDir);
	vi.stubEnv("CLINE_DIR", testDataDir);
	zainoSettingsMock.mockReset();
	persistProviderSettingsMock.mockReset();
	clineAccountServiceCtorMock.mockReset();
	executeClineAccountActionMock.mockReset();
	fetchZainoUsageMock.mockReset();
	startZainoDeviceAuthMock.mockReset().mockResolvedValue({
		deviceCode: "device-code",
		userCode: "ABCD1234",
		verificationUrl: "https://zaino.soon.it/device?user_code=ABCD1234",
		expiresInSeconds: 900,
		intervalSeconds: 5,
	});
	completeZainoDeviceAuthMock.mockReset().mockResolvedValue({
		token: "zn-test-key",
		models: ["fast", "smart"],
		expiresAt: "2026-12-28T00:00:00.000Z",
		user: { id: "user-1", email: "dev@example.com", name: "Dev" },
		organization: { id: "org-1", slug: "zaino", name: "Zaino" },
	});
});

afterEach(() => {
	rmSync(testDataDir, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

describe("cline_account on a Zaino credential", () => {
	it("answers fetchMe from the device grant without calling Cline's API", async () => {
		zainoSettingsMock.mockReturnValue(signedInSettings());
		const { ctx } = createContext();

		const result = (await runAccount(ctx, "fetchMe")) as {
			id: string;
			email: string;
			organizations: { organizationId: string }[];
		};

		expect(result.id).toBe("user-1");
		expect(result.email).toBe("dev@example.com");
		expect(result.organizations[0]?.organizationId).toBe("org-1");
		// The deleted path must stay deleted.
		expect(clineAccountServiceCtorMock).not.toHaveBeenCalled();
		expect(executeClineAccountActionMock).not.toHaveBeenCalled();
	});

	it("serves the plan bundle from the portal usage endpoint", async () => {
		zainoSettingsMock.mockReturnValue(signedInSettings());
		fetchZainoUsageMock.mockResolvedValue({
			planCode: "pro",
			models: ["fast", "smart"],
			tokenLimits: {},
			poolTokens: 50_000_000,
			poolUsedTokens: 1_000,
			remainingTokens: 49_999_000,
			tokenExhausted: [],
			periodStart: null,
			periodEnd: null,
			cadence: "period",
			keyExpiresAt: null,
		});
		const { ctx } = createContext();

		const usage = (await runAccount(ctx, "fetchZainoUsage")) as {
			planCode: string;
		};

		expect(usage.planCode).toBe("pro");
		expect(fetchZainoUsageMock).toHaveBeenCalledOnce();
	});

	it("refuses an operation the Zaino account does not expose", async () => {
		zainoSettingsMock.mockReturnValue(signedInSettings());
		const { ctx } = createContext();

		// Credits are a Cline-portal concept; pointing a user at a route that
		// does not exist is worse than saying where billing actually lives.
		await expect(runAccount(ctx, "fetchPaymentTransactions")).rejects.toThrow(
			/sign in to zaino\.soon\.it for billing/i,
		);
	});
});

describe("cline_account while signed out", () => {
	it("answers the typed signed-out result instead of attempting a request", async () => {
		zainoSettingsMock.mockReturnValue(undefined);
		const { ctx, capture } = createContext();

		const result = await runAccount(ctx, "fetchMe");

		expect(isClineAccountNotAuthenticatedResult(result)).toBe(true);
		expect(fetchZainoUsageMock).not.toHaveBeenCalled();
		expect(clineAccountServiceCtorMock).not.toHaveBeenCalled();
		// Being signed out is an expected state, not error telemetry.
		expect(capture).not.toHaveBeenCalled();
	});

	it("ignores a leftover Cline token from another build", async () => {
		// The allowlist rejected `cline`, so a token under that key cannot be a
		// usable credential — and must not resurrect the account service.
		zainoSettingsMock.mockImplementation((providerId: string) =>
			providerId === "cline"
				? { provider: "cline", auth: { accessToken: "persisted-token" } }
				: undefined,
		);
		const { ctx } = createContext();

		const result = await runAccount(ctx, "fetchMe");

		expect(isClineAccountNotAuthenticatedResult(result)).toBe(true);
		expect(clineAccountServiceCtorMock).not.toHaveBeenCalled();
		expect(executeClineAccountActionMock).not.toHaveBeenCalled();
	});
});

describe("zaino device sign-in", () => {
	it("persists the minted key under the zaino provider", async () => {
		const { ctx } = createContext();
		const { handleCommand } = await import("./commands");

		const result = await handleCommand(ctx, "run_provider_oauth_login", {
			provider: "zaino",
		});

		// The webview keys its credential cache by provider id.
		expect(result).toEqual({ provider: "zaino", accessToken: "zn-test-key" });
		// The Cline WorkOS path must not run for a Zaino sign-in.
		expect(runProviderOAuthLoginMock).not.toHaveBeenCalled();
		expect(persistProviderSettingsMock).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: "zaino",
				auth: expect.objectContaining({ accessToken: "zn-test-key" }),
			}),
			expect.anything(),
		);
	});

	it("surfaces a failed sign-in instead of pretending it succeeded", async () => {
		const { ctx } = createContext();
		completeZainoDeviceAuthMock.mockRejectedValueOnce(new Error("declined"));
		const { handleCommand } = await import("./commands");

		await expect(
			handleCommand(ctx, "run_provider_oauth_login", { provider: "zaino" }),
		).rejects.toThrow("declined");
		expect(persistProviderSettingsMock).not.toHaveBeenCalled();
	});
});
