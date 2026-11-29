/**
 * Pure decisions for packaging, extracted so they can be tested.
 *
 * Everything here used to be inline in `package-desktop.ts`, which calls
 * `process.exit` and shells out to Tauri — so no test could reach it, and the
 * first time any of it was wrong was 20 minutes into a CI build.
 */

export type DesktopPlatform = "mac" | "windows" | "linux";

export interface PackagingFlags {
	/** `--allow-unsigned` (or the historical `--allow-unsigned-mac`). */
	allowUnsigned: boolean;
}

/**
 * Whether signing is configured well enough to produce a shippable artifact.
 *
 * Returns `null` when the build may proceed, or the reason it must not. The
 * macOS case is the stricter one because an unsigned `.app` opened from a
 * browser shows as "damaged"; Windows merely warns via SmartScreen.
 */
export function signingBlocker(input: {
	platform: DesktopPlatform;
	allowUnsigned: boolean;
	env: Record<string, string | undefined>;
}): string | null {
	const { platform, allowUnsigned, env } = input;
	if (allowUnsigned) {
		return null;
	}

	if (platform === "mac") {
		const hasCertificate = Boolean(
			env.APPLE_CERTIFICATE || env.APPLE_SIGNING_IDENTITY,
		);
		const hasNotarization = Boolean(
			(env.APPLE_ID && env.APPLE_PASSWORD && env.APPLE_TEAM_ID) ||
				((env.APPLE_API_KEY || env.APPLE_API_KEY_PATH) &&
					env.APPLE_API_KEY_ID &&
					env.APPLE_API_ISSUER),
		);
		if (hasCertificate && hasNotarization) {
			return null;
		}
		return "refusing to create a shareable macOS package without Developer ID signing and notarization credentials.";
	}

	if (platform === "windows") {
		const hasAzure = Boolean(
			env.AZURE_TENANT_ID && env.AZURE_CLIENT_ID && env.AZURE_CLIENT_SECRET,
		);
		if (hasAzure) {
			return null;
		}
		return "refusing to build a signed Windows installer without Azure Trusted Signing credentials.";
	}

	// Linux needs no signing to install.
	return null;
}

/**
 * The bundle directory Tauri writes to.
 *
 * Tauri uses `target/release/bundle`, except when a specific triple is
 * requested — then `target/<triple>/release/bundle`. A cross-arch job (macOS
 * x64 on an arm64 runner, Windows arm64 on x64) produces the second shape; a
 * packager that only looks at the first reports "no artifacts" after a
 * successful build.
 */
export function bundleRoot(appRoot: string, triple: string): string {
	const base = triple
		? ["src-tauri", "target", triple, "release", "bundle"]
		: ["src-tauri", "target", "release", "bundle"];
	return [appRoot, ...base].join("/");
}

/**
 * The `--bundles` list for Linux.
 *
 * AppImage is deliberately absent: linuxdeploy cannot process the
 * Bun-compiled CLI (ldd fails, and patchelf corrupts the binary), which aborts
 * the whole bundle step. deb and rpm cover Debian/Ubuntu and Fedora/RHEL.
 */
export function linuxBundleTargets(): string {
	return "deb,rpm";
}

/** Extensions each platform is expected to produce, for post-build checks. */
export function expectedExtensions(platform: DesktopPlatform): string[] {
	if (platform === "mac") return [".dmg"];
	if (platform === "windows") return [".exe"];
	return [".deb", ".rpm"];
}
