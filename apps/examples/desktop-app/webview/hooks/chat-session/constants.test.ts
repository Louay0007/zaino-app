// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/lib/desktop-client", () => ({ desktopClient: { invoke } }));

async function load() {
	vi.resetModules();
	return await import("./constants");
}

describe("live Zaino AI default model", () => {
	beforeEach(() => {
		invoke.mockReset();
		window.localStorage.clear();
	});

	it("starts on the gateway alias and never waits on the feed", async () => {
		invoke.mockReturnValue(new Promise(() => {}));
		const c = await load();
		void c.loadLiveClineDefaultModelId();
		// Aliases only: the client must never learn or display the engine
		// behind one, so the default is the tier name.
		expect(c.getInitialChatConfig("local").model).toBe("smart");
	});

	it("uses the live feed's first free model once it arrives", async () => {
		invoke.mockResolvedValue({ free: [{ id: "cline-free/live" }] });
		const c = await load();
		await c.loadLiveClineDefaultModelId();
		expect(c.getInitialChatConfig("local").model).toBe("cline-free/live");
	});

	it("keeps the bundled default when the feed fails", async () => {
		invoke.mockRejectedValue(new Error("offline"));
		const c = await load();
		expect(await c.loadLiveClineDefaultModelId()).toBeUndefined();
		expect(c.isUntouchedDefaultModel(c.getInitialChatConfig("local"))).toBe(true);
	});

	it("never adopts a remembered model the gateway would reject", async () => {
		const c = await load();
		const { writeModelSelectionStorageToWindow } = await import(
			"@/lib/model-selection"
		);
		// An upstream id from an older build, and a retired alias: the gateway
		// answers "Unknown model" for both, so neither may become the model of
		// the first turn.
		for (const stale of ["cline-free/nemotron-3.5-super-vl", "claude-smart"]) {
			writeModelSelectionStorageToWindow({
				lastProvider: "zaino",
				lastModelByProvider: { zaino: stale },
			});
			expect(c.getInitialChatConfig("local").model).toBe("smart");
		}
	});

	it("keeps a remembered alias, including the pre-rename cloud form", async () => {
		const c = await load();
		const { writeModelSelectionStorageToWindow } = await import(
			"@/lib/model-selection"
		);
		for (const [stored, expected] of [
			["fable", "fable"],
			["cline-pass/frontier", "frontier"],
		] as const) {
			writeModelSelectionStorageToWindow({
				lastProvider: "zaino",
				lastModelByProvider: { zaino: stored },
			});
			expect(c.getInitialChatConfig("local").model).toBe(expected);
		}
	});

	it("does not treat a remembered model as untouched", async () => {
		const c = await load();
		const { writeModelSelectionStorageToWindow } = await import(
			"@/lib/model-selection"
		);
		writeModelSelectionStorageToWindow({
			lastProvider: "zaino",
			lastModelByProvider: { zaino: "fable" },
		});
		expect(c.isUntouchedDefaultModel(c.getInitialChatConfig("local"))).toBe(false);
	});

	it("does not treat a saved cloud model as untouched", async () => {
		const c = await load();
		const { writeModelSelectionStorageToWindow } = await import(
			"@/lib/model-selection"
		);
		writeModelSelectionStorageToWindow(
			{
				lastProvider: "zaino",
				lastModelByProvider: { zaino: "frontier" },
			},
			"cloud",
		);
		const cloud = c.getInitialChatConfig("local", { executionTarget: "cloud" });
		expect(c.isUntouchedDefaultModel(cloud)).toBe(false);
	});
});
