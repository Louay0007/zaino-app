import { describe, expect, it } from "vitest";
import { normalizeDesktopArtifactNames } from "./normalize-desktop-artifacts";

describe("desktop artifact names", () => {
	it("names macOS bundles the way /download links them", () => {
		expect(
			normalizeDesktopArtifactNames({
				platform: "mac",
				arch: "arm64",
				files: ["Zaino AI APP_0.0.51_aarch64.dmg"],
			}),
		).toEqual([
			{
				source: "Zaino AI APP_0.0.51_aarch64.dmg",
				target: "zaino-desktop-mac-arm64.dmg",
			},
		]);

		expect(
			normalizeDesktopArtifactNames({
				platform: "mac",
				arch: "x64",
				files: ["Zaino AI APP_0.0.51_x64.dmg"],
			})[0]?.target,
		).toBe("zaino-desktop-mac-x64.dmg");
	});

	it("names Windows installers per architecture", () => {
		for (const [arch, name] of [
			["x64", "zaino-desktop-win-x64.exe"],
			["arm64", "zaino-desktop-win-arm64.exe"],
		] as const) {
			expect(
				normalizeDesktopArtifactNames({
					platform: "windows",
					arch,
					files: ["Zaino AI APP_0.0.51_x64-setup.exe", "ignored.msi"],
				}).map((entry) => entry.target),
			).toEqual([name]);
		}
	});

	it("publishes all three Linux formats with ecosystem-correct suffixes", () => {
		const plan = normalizeDesktopArtifactNames({
			platform: "linux",
			arch: "x64",
			files: [
				"Zaino AI APP_0.0.51_amd64.AppImage",
				"Zaino AI APP_0.0.51_amd64.deb",
				"Zaino AI APP-0.0.51-1.x86_64.rpm",
			],
		});

		expect(plan.map((entry) => entry.target)).toEqual([
			"zaino-desktop-linux-x86_64.AppImage",
			"zaino-desktop-linux-amd64.deb",
			"zaino-desktop-linux-x86_64.rpm",
		]);
	});

	it("uses aarch64/arm64 for the arm Linux builds", () => {
		expect(
			normalizeDesktopArtifactNames({
				platform: "linux",
				arch: "arm64",
				files: ["app_arm64.AppImage", "app_arm64.deb", "app.aarch64.rpm"],
			}).map((entry) => entry.target),
		).toEqual([
			"zaino-desktop-linux-arm64.AppImage",
			"zaino-desktop-linux-arm64.deb",
			"zaino-desktop-linux-aarch64.rpm",
		]);
	});

	it("finds bundles nested one directory per format", () => {
		// Tauri writes bundle/deb/*.deb, bundle/rpm/*.rpm, bundle/dmg/*.dmg.
		// Listing only the root found nothing, and Linux reported "no
		// publishable artifact" after a successful 180 MB build.
		const plan = normalizeDesktopArtifactNames({
			platform: "linux",
			arch: "x64",
			files: [
				"deb/Zaino AI APP_0.0.51_amd64.deb",
				"rpm/Zaino AI APP-0.0.51-1.x86_64.rpm",
			],
		});
		expect(plan.map((p) => p.target)).toEqual([
			"zaino-desktop-linux-amd64.deb",
			"zaino-desktop-linux-x86_64.rpm",
		]);
		expect(plan[0]?.source).toBe("deb/Zaino AI APP_0.0.51_amd64.deb");

		expect(
			normalizeDesktopArtifactNames({
				platform: "mac",
				arch: "arm64",
				files: ["dmg/Zaino AI APP_0.0.51_aarch64.dmg"],
			})[0]?.target,
		).toBe("zaino-desktop-mac-arm64.dmg");
	});

	it("drops formats the page does not publish", () => {
		// A .msi is classified by the route but the NSIS hooks do not run for
		// it, so shipping it would be an installer with the wrong behaviour.
		expect(
			normalizeDesktopArtifactNames({
				platform: "windows",
				arch: "x64",
				files: ["only.msi", "notes.txt"],
			}),
		).toEqual([]);
	});
});
