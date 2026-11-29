// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountView } from "./account-view";

const { invoke, subscribe, openExternalUrl } = vi.hoisted(() => ({
	invoke: vi.fn(),
	subscribe: vi.fn(() => () => {}),
	openExternalUrl: vi.fn(),
}));

vi.mock("@/lib/desktop-client", () => ({
	desktopClient: { invoke, subscribe },
	openExternalUrl,
}));

let container: HTMLDivElement;
let root: Root;

const IDENTITY = {
	id: "user-1",
	email: "louay@example.com",
	displayName: "Louay",
	photoUrl: "",
	createdAt: new Date(0).toISOString(),
	updatedAt: new Date(0).toISOString(),
	organizations: [
		{
			active: true,
			memberId: "member-1",
			name: "Zaino",
			organizationId: "org-1",
			roles: ["owner"],
		},
	],
};

const USAGE = {
	planCode: "pro",
	models: ["fast", "smart", "frontier", "fable"],
	tokenLimits: { smart: 50_000_000 },
	poolTokens: 50_000_000,
	poolUsedTokens: 12_000_000,
	remainingTokens: 38_000_000,
	tokenExhausted: [],
	periodStart: "2026-11-01T00:00:00.000Z",
	periodEnd: "2026-12-01T00:00:00.000Z",
	cadence: "period",
	keyExpiresAt: "2026-12-28T00:00:00.000Z",
};

function text(): string {
	return container.textContent ?? "";
}

async function render(): Promise<void> {
	await act(async () => {
		root.render(<AccountView />);
	});
}

function mockSignedIn(usage: unknown = USAGE) {
	invoke.mockImplementation(async (command: string, args?: { operation?: string }) => {
		if (command !== "cline_account") return undefined;
		if (args?.operation === "fetchMe") return IDENTITY;
		if (args?.operation === "fetchZainoUsage") return usage;
		return undefined;
	});
}

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	invoke.mockReset();
	subscribe.mockReset();
	subscribe.mockReturnValue(() => {});
	openExternalUrl.mockReset();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.restoreAllMocks();
});

describe("AccountView signed out", () => {
	it("renders the sign-in prompt from the typed signed-out result and stops fetching", async () => {
		invoke.mockImplementation(async (command: string, args?: { operation?: string }) => {
			if (command !== "cline_account") return undefined;
			if (args?.operation === "fetchMe") {
				return {
					signedIn: false,
					code: "ACCOUNT_NOT_AUTHENTICATED",
				};
			}
			throw new Error("should not fetch account data when signed out");
		});

		await render();

		expect(text()).toContain("Sign in to Zaino AI");
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(openExternalUrl).not.toHaveBeenCalled();
	});
});

describe("AccountView signed in", () => {
	it("renders identity, plan, the shared pool and the model aliases", async () => {
		mockSignedIn();
		await render();

		const rendered = text();
		expect(rendered).toContain("Louay");
		expect(rendered).toContain("louay@example.com");
		expect(rendered).toContain("Zaino Pro");
		expect(rendered).toContain("12M used of 50M");
		expect(rendered).toContain("smart");
		expect(rendered).toContain("Sign out");
	});

	it("shows the out-of-tokens notice from the exhausted aliases", async () => {
		mockSignedIn({ ...USAGE, tokenExhausted: ["fast", "smart", "frontier", "fable"] });
		await render();

		const rendered = text();
		expect(rendered).toContain("Out of tokens for this period");
		expect(rendered).toContain("Failed requests are never billed");
	});

	it("keeps the account usable when only the usage read fails", async () => {
		invoke.mockImplementation(async (command: string, args?: { operation?: string }) => {
			if (command !== "cline_account") return undefined;
			if (args?.operation === "fetchMe") return IDENTITY;
			throw new Error("The Zaino portal could not read your plan (HTTP 502).");
		});

		await render();

		const rendered = text();
		expect(rendered).toContain("Louay");
		expect(rendered).toContain("Not available");
		expect(rendered).toContain("The Zaino portal could not read your plan");
	});

	it("signs out by clearing the zaino provider credential", async () => {
		mockSignedIn();
		await render();

		const signOut = [...container.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Sign out",
		);
		expect(signOut).toBeDefined();

		await act(async () => {
			signOut?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});

		const clearCall = invoke.mock.calls.find(
			([command, args]) =>
				command === "save_provider_settings" &&
				(args as { provider?: string })?.provider === "zaino",
		);
		expect(clearCall).toBeDefined();
		await act(async () => {
			await Promise.resolve();
		});
		expect(text()).toContain("Sign in to Zaino AI");
	});
});
