/**
 * Renames Tauri's bundle output to the names the public download page serves.
 *
 * `/api/downloads` classifies by extension and reads the architecture from the
 * file name (`portal/app/api/downloads/route.ts`), and `/download` links
 * straight at `/downloads/…`. A name that does not match is not a cosmetic
 * problem: the classifier returns null and the artifact disappears from the
 * page entirely. That is why the mapping lives here, pinned by a test, rather
 * than in a workflow shell step nobody can execute locally.
 *
 * Target names:
 *   zaino-desktop-mac-arm64.dmg        zaino-desktop-win-x64.exe
 *   zaino-desktop-mac-x64.dmg          zaino-desktop-win-arm64.exe
 *   zaino-desktop-linux-x86_64.AppImage  zaino-desktop-linux-amd64.deb
 *   zaino-desktop-linux-arm64.AppImage   zaino-desktop-linux-arm64.deb
 *   zaino-desktop-linux-x86_64.rpm       zaino-desktop-linux-aarch64.rpm
 */

export type DesktopTargetPlatform = "mac" | "windows" | "linux";
export type DesktopTargetArch = "arm64" | "x64";

export interface NormalizeInput {
	platform: DesktopTargetPlatform;
	arch: DesktopTargetArch;
	/** Every file Tauri wrote into the bundle directory. */
	files: readonly string[];
}

/** The four architectures the download page can label. */
export function archSuffix(
	platform: DesktopTargetPlatform,
	arch: DesktopTargetArch,
	kind: "appimage" | "deb" | "rpm" | "exe" | "dmg",
): string {
	const arm = arch === "arm64";
	switch (kind) {
		case "dmg":
		case "exe":
			return arm ? "arm64" : "x64";
		case "appimage":
			return arm ? "arm64" : "x86_64";
		// Debian and RPM use different spellings; the classifier's regex accepts
		// both, but the name should match the packaging ecosystem it installs.
		case "deb":
			return arm ? "arm64" : "amd64";
		case "rpm":
			return arm ? "aarch64" : "x86_64";
	}
}

function extensionOf(file: string): string {
	const index = file.lastIndexOf(".");
	return index === -1 ? "" : file.slice(index).toLowerCase();
}

/**
 * Maps each bundle file to its published name, or drops it.
 *
 * Only the extension carries meaning here — Tauri's own stem is
 * `Zaino AI APP_<version>_<arch>`, which is neither stable across channels nor
 * what the site expects.
 */
export function normalizeDesktopArtifactNames(
	input: NormalizeInput,
): { source: string; target: string }[] {
	const out: { source: string; target: string }[] = [];

	const push = (
		file: string | undefined,
		kind: "appimage" | "deb" | "rpm" | "exe" | "dmg",
	) => {
		if (!file) return;
		const suffix = archSuffix(input.platform, input.arch, kind);
		const ext =
			kind === "appimage" ? ".AppImage" : kind === "deb" ? ".deb" : kind === "rpm" ? ".rpm" : `.${kind}`;
		const family =
			input.platform === "mac"
				? "mac"
				: input.platform === "windows"
					? "win"
					: "linux";
		out.push({ source: file, target: `zaino-desktop-${family}-${suffix}${ext}` });
	};

	const byExt = (ext: string) =>
		input.files.filter((file) => extensionOf(file) === ext);

	if (input.platform === "mac") {
		// A .dmg is the only macOS artifact the site links.
		push(byExt(".dmg")[0], "dmg");
		return out;
	}

	if (input.platform === "windows") {
		// NSIS .exe is what the installer hooks target; a bare .msi is not
		// published because the hooks do not run for it.
		push(byExt(".exe")[0], "exe");
		return out;
	}

	// Linux: all three, because each covers a different distribution family.
	push(byExt(".appimage")[0], "appimage");
	push(byExt(".deb")[0], "deb");
	push(byExt(".rpm")[0], "rpm");
	return out;
}

async function main(): Promise<void> {
	const { readdirSync, copyFileSync, mkdirSync } = await import("node:fs");
	const { join } = await import("node:path");

	const [platform, arch, from, to] = process.argv.slice(2);
	if (!platform || !arch || !from || !to) {
		throw new Error(
			"usage: normalize-desktop-artifacts.ts <mac|windows|linux> <arm64|x64> <bundleDir> <outDir>",
		);
	}
	const plan = normalizeDesktopArtifactNames({
		platform: platform as DesktopTargetPlatform,
		arch: arch as DesktopTargetArch,
		files: readdirSync(from),
	});
	if (plan.length === 0) {
		throw new Error(`no publishable artifact found in ${from}`);
	}
	mkdirSync(to, { recursive: true });
	for (const { source, target } of plan) {
		copyFileSync(join(from, source), join(to, target));
		console.log(`${source} -> ${target}`);
	}
}

if (import.meta.main) {
	void main();
}
