import { describe, expect, it } from "vitest";
import {
	bundleRoot,
	expectedExtensions,
	linuxBundleTargets,
	signingBlocker,
} from "./package-plan";

describe("signing decisions", () => {
	it("allows an unsigned build only when explicitly asked for", () => {
		for (const platform of ["mac", "windows", "linux"] as const) {
			expect(signingBlocker({ platform, allowUnsigned: true, env: {} })).toBeNull();
		}
	});

	it("blocks an unsigned macOS package unless notarization is configured", () => {
		expect(
			signingBlocker({ platform: "mac", allowUnsigned: false, env: {} }),
		).toMatch(/Developer ID/);

		// A certificate without notarization still ships a Gatekeeper warning.
		expect(
			signingBlocker({
				platform: "mac",
				allowUnsigned: false,
				env: { APPLE_CERTIFICATE: "base64", APPLE_ID: "a@b.c" },
			}),
		).toMatch(/notarization/);

		expect(
			signingBlocker({
				platform: "mac",
				allowUnsigned: false,
				env: {
					APPLE_CERTIFICATE: "base64",
					APPLE_ID: "a@b.c",
					APPLE_PASSWORD: "pw",
					APPLE_TEAM_ID: "T",
				},
			}),
		).toBeNull();

		// The API-key form is equally valid.
		expect(
			signingBlocker({
				platform: "mac",
				allowUnsigned: false,
				env: {
					APPLE_SIGNING_IDENTITY: "Developer ID",
					APPLE_API_KEY: "key",
					APPLE_API_KEY_ID: "id",
					APPLE_API_ISSUER: "issuer",
				},
			}),
		).toBeNull();
	});

	it("names the missing Windows secrets instead of failing inside NSIS", () => {
		expect(
			signingBlocker({ platform: "windows", allowUnsigned: false, env: {} }),
		).toMatch(/Azure Trusted Signing/);

		expect(
			signingBlocker({
				platform: "windows",
				allowUnsigned: false,
				env: { AZURE_TENANT_ID: "t", AZURE_CLIENT_ID: "c" },
			}),
		).toMatch(/Azure Trusted Signing/);

		expect(
			signingBlocker({
				platform: "windows",
				allowUnsigned: false,
				env: {
					AZURE_TENANT_ID: "t",
					AZURE_CLIENT_ID: "c",
					AZURE_CLIENT_SECRET: "s",
				},
			}),
		).toBeNull();
	});

	it("never blocks Linux, which installs unsigned", () => {
		expect(
			signingBlocker({ platform: "linux", allowUnsigned: false, env: {} }),
		).toBeNull();
	});
});

describe("bundle directory", () => {
	it("uses target/release/bundle for a native build", () => {
		expect(bundleRoot("/app", "")).toBe("/app/src-tauri/target/release/bundle");
	});

	it("uses target/<triple>/release/bundle for a cross-arch build", () => {
		// The bug this pins: a macOS x64 job on an arm64 runner writes here, and
		// a packager that looks at the native path finds nothing after a
		// successful 20-minute build.
		expect(bundleRoot("/app", "x86_64-apple-darwin")).toBe(
			"/app/src-tauri/target/x86_64-apple-darwin/release/bundle",
		);
		expect(bundleRoot("/app", "aarch64-pc-windows-msvc")).toBe(
			"/app/src-tauri/target/aarch64-pc-windows-msvc/release/bundle",
		);
	});
});

describe("Linux targets", () => {
	it("asks for deb and rpm, never AppImage", () => {
		// linuxdeploy cannot process the Bun-compiled CLI and aborts the step.
		expect(linuxBundleTargets()).toBe("deb,rpm");
		expect(linuxBundleTargets()).not.toContain("appimage");
	});

	it("expects the extensions each platform actually produces", () => {
		expect(expectedExtensions("mac")).toEqual([".dmg"]);
		expect(expectedExtensions("windows")).toEqual([".exe"]);
		expect(expectedExtensions("linux")).toEqual([".deb", ".rpm"]);
	});
});
