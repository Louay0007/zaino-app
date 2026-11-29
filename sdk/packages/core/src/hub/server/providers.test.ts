import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubReplyEnvelope } from "@cline/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { LocalRuntimeHost } from "../../runtime/host/local-runtime-host";
import { resetClineRecommendedModelsCacheForTests } from "../../services/llms/cline-recommended-models";
import { clearLiveModelsCatalogCache } from "../../services/llms/provider-defaults";
import * as ProviderRegistry from "../../services/providers/local-provider-registry";
import { ProviderSettingsManager } from "../../services/storage/provider-settings-manager";
import { FileSessionService } from "../../session/services/file-session-service";
import {
	HubCommandError,
	hasActiveHubSessions,
	NodeHubClient,
} from "../client";
import { createHubProvidersApi } from "../client/providers";
import { createInMemoryHubOwnerContext } from "../discovery";
import { HubServerTransport } from "./hub-server-transport";
import { startHubWebSocketServer } from "./hub-websocket-server";

let root: string;
let transport: HubServerTransport;
let transportStopped: boolean;
let api: ReturnType<typeof createHubProvidersApi>;
const send = vi.fn();

// Provider tests exercise transport and storage without running scheduled sessions.
// The production scheduler factory owns a separate SQLite runtime, so avoid it here.
function createTestRuntimeOptions() {
	return {
		sessionHost: new LocalRuntimeHost({
			sessionService: new FileSessionService(join(root, "sessions")),
		}),
		runtimeHandlers: {
			startSession: vi.fn(),
			sendSession: vi.fn(),
			abortSession: vi.fn(),
			stopSession: vi.fn(),
		},
	};
}

beforeEach(async () => {
	transportStopped = false;
	root = await mkdtemp(join(tmpdir(), "hub-providers-"));
	vi.stubEnv("CLINE_DATA_DIR", root);
	vi.stubEnv("CLINE_DIR", root);
	vi.stubEnv("CLINE_HOME_DIR", root);
	send.mockReset();
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({})),
	);
	transport = new HubServerTransport({
		...createTestRuntimeOptions(),
		workspaceRoot: root,
		eventLog: false,
		runQueue: false,
		sessionSearchOptions: { dbPath: ":memory:" },
	});
	send.mockImplementation(async (command, payload) =>
		transport.handleCommand({
			version: "v1",
			clientId: "providers-test",
			command,
			payload,
		}),
	);
	api = createHubProvidersApi({ command: send } as Pick<
		NodeHubClient,
		"command"
	>);
});
afterEach(async () => {
	try {
		if (!transportStopped) await transport?.stop();
		// Catch accidental SQLite fixture construction on every OS, including those
		// that allow deleting an open database and would hide Windows' EBUSY failure.
		expect(existsSync(join(root, "db", "sessions.db"))).toBe(false);
	} finally {
		vi.restoreAllMocks();
		clearLiveModelsCatalogCache();
		resetClineRecommendedModelsCacheForTests();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	}
});

describe("hub provider management", () => {
	it.each([
		"providers.add",
		"providers.settings.save",
		"providers.models.update",
	] as const)("refuses %s during drain before validation or persistence", async (command) => {
		await transport.handleCommand({ version: "v1", command: "hub.drain" });
		expect(
			await transport.handleCommand({ version: "v1", command, payload: {} }),
		).toMatchObject({ ok: false, error: { code: "hub_draining" } });
	});

	it("releases activity tracking when a provider write fails", async () => {
		vi.spyOn(ProviderRegistry, "writeModelsFile").mockRejectedValueOnce(
			new Error("model write failed"),
		);
		await expect(
			api.add({
				providerId: "failed-provider",
				name: "Failed Provider",
				baseUrl: "https://example.test/v1",
				models: ["model"],
			}),
		).rejects.toMatchObject({ code: "provider_error" });
		const status = await transport.handleCommand({
			version: "v1",
			command: "hub.status",
		});
		expect(status.payload).toMatchObject({
			idle: true,
			activeProviderMutations: 0,
		});
		const sessions = await transport.handleCommand({
			version: "v1",
			command: "session.list",
		});
		expect(hasActiveHubSessions(sessions.payload)).toBe(false);
	});

	it("clears shared Zaino credentials and legacy secrets on disable", async () => {
		const manager = new ProviderSettingsManager();
		manager.saveProviderSettings({
			provider: "cline",
			apiKey: "secret",
			auth: { accountId: "account", accessToken: "token" },
		});
		await writeFile(
			join(root, "secrets.json"),
			JSON.stringify({
				"cline:clineAccountId": "legacy",
				clineApiKey: "legacy-key",
				unrelated: "keep",
			}),
		);
		expect(
			await api.saveSettings({ providerId: "cline-pass", enabled: false }),
		).toMatchObject({ enabled: false, clineCredentialsChanged: true });
		expect(
			new ProviderSettingsManager().getProviderSettings("cline"),
		).toBeUndefined();
		expect(
			JSON.parse(await readFile(join(root, "secrets.json"), "utf8")),
		).toEqual({ unrelated: "keep" });
	});

	it("returns recommended models with the offline fallback", async () => {
		const result = await api.recommendedModels();
		expect(result.recommended.length).toBeGreaterThan(0);
		expect(result).toMatchObject({
			free: expect.any(Array),
			clinePass: expect.any(Array),
		});
	});

	it("denies provider access to a registered loopback page without the Hub token", async () => {
		await api.saveSettings({ providerId: "zaino", apiKey: "original-key" });
		const server = await startHubWebSocketServer({
			host: "127.0.0.1",
			port: 0,
			owner: createInMemoryHubOwnerContext("provider-origin-test"),
			workspaceRoot: root,
			...createTestRuntimeOptions(),
			eventLog: false,
			runQueue: false,
			sessionSearchOptions: { dbPath: ":memory:" },
		});
		const socket = new WebSocket(server.url, {
			origin: "http://localhost:3125",
		});
		let requestId = 0;
		const command = (name: string, payload: Record<string, unknown> = {}) =>
			new Promise<HubReplyEnvelope>((resolve, reject) => {
				const id = String(++requestId);
				socket.once("message", (data) => {
					try {
						resolve(JSON.parse(String(data)).envelope);
					} catch (error) {
						reject(error);
					}
				});
				socket.send(
					JSON.stringify({
						kind: "command",
						envelope: {
							version: "v1",
							requestId: id,
							clientId: "local-page",
							command: name,
							payload,
						},
					}),
				);
			});
		try {
			await new Promise<void>((resolve, reject) => {
				socket.once("open", resolve);
				socket.once("error", reject);
			});
			expect(
				await command("client.register", {
					clientId: "local-page",
					clientType: "browser",
					displayName: "Local page",
					transport: "browser",
					actorKind: "client",
					// A caller cannot grant itself token authority through registration.
					tokenAuthenticated: true,
					crossWorkspace: true,
				}),
			).toMatchObject({ ok: true });
			for (const name of [
				"providers.list",
				"providers.models.list",
				"providers.models.recommended",
				"providers.settings.save",
				"providers.add",
				"providers.models.update",
			]) {
				const reply = await command(name, {
					providerId: "zaino",
					apiKey: "attacker-key",
					tokenAuthenticated: true,
				});
				expect(reply).toMatchObject({
					ok: false,
					error: { code: "authentication_required" },
				});
				expect(reply.payload).toBeUndefined();
				expect(JSON.stringify(reply)).not.toContain("original-key");
			}
			expect(
				new ProviderSettingsManager().getProviderSettings("zaino")?.apiKey,
			).toBe("original-key");
		} finally {
			socket.terminate();
			await server.close();
		}
	});

	it("serves provider reads and writes over a token-authenticated connection without a workspace", async () => {
		const server = await startHubWebSocketServer({
			host: "127.0.0.1",
			port: 0,
			owner: createInMemoryHubOwnerContext("provider-rpc-test"),
			...createTestRuntimeOptions(),
			eventLog: false,
			runQueue: false,
			sessionSearchOptions: { dbPath: ":memory:" },
		});
		const client = new NodeHubClient({
			url: server.url,
			authToken: server.authToken,
			clientType: "provider-test",
		});
		try {
			await client.connect();
			const remote = createHubProvidersApi(client);
			await remote.saveSettings({
				providerId: "zaino",
				apiKey: "from-websocket",
			});
			expect(
				new ProviderSettingsManager().getProviderSettings("zaino")?.apiKey,
			).toBe("from-websocket");
			expect((await remote.list()).providers).toContainEqual(
				expect.objectContaining({ id: "zaino", enabled: true }),
			);
		} finally {
			await client.dispose();
			await server.close();
		}
	});

	it("rejects invalid writes before changing persisted settings", async () => {
		await api.saveSettings({ providerId: "zaino", apiKey: "keep" });
		const result = await transport.handleCommand({
			version: "v1",
			command: "providers.settings.save",
			payload: { providerId: "zaino", enabled: "no" },
		});
		expect(result).toMatchObject({
			ok: false,
			error: { code: "invalid_payload" },
		});
		expect(
			new ProviderSettingsManager().getProviderSettings("zaino")?.apiKey,
		).toBe("keep");
	});

	it("requires registration on browser connections for provider access", async () => {
		const result = await transport.handleCommand(
			{ version: "v1", command: "providers.list" },
			null,
		);
		expect(result).toMatchObject({
			ok: false,
			error: { code: "client_not_registered" },
		});
	});

	it("propagates failures without falling back to local writes", async () => {
		send.mockResolvedValueOnce({
			ok: false,
			error: { code: "provider_error", message: "write failed" },
		});
		await expect(
			api.saveSettings({ providerId: "cline", apiKey: "never" }),
		).rejects.toBeInstanceOf(HubCommandError);
		expect(
			new ProviderSettingsManager().getProviderSettings("cline"),
		).toBeUndefined();
		expect(send).toHaveBeenCalledTimes(1);
	});
});
