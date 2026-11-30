import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import path from "node:path";
import { $ } from "bun";
import {
	bundleRoot,
	type DesktopPlatform,
	expectedExtensions,
	linuxBundleTargets,
	signingBlocker,
} from "./package-plan";

const BOOLEAN_FLAGS = new Set([
	"--allow-unsigned",
	"--allow-unsigned-mac",
	"--skip-build",
]);
const VALUE_FLAGS = new Set(["--platform", "--target"]);
const VALID_FLAGS = [...BOOLEAN_FLAGS, ...VALUE_FLAGS];

const APP_NAME = "Zaino AI APP";
const APP_ROOT = path.resolve(import.meta.dir, "..");
/**
 * Where Tauri writes its bundles. A cross-arch build uses
 * `target/<triple>/release/bundle`, which is why this cannot be a constant —
 * see `scripts/package-plan.ts` and its test.
 */
const targetTriple = (): string =>
	(
		process.env.TAURI_ENV_TARGET_TRIPLE ??
		process.env.CARGO_BUILD_TARGET ??
		""
	).trim();

const BUNDLE_ROOT = bundleRoot(APP_ROOT, targetTriple());
const PACKAGE_ROOT = path.join(APP_ROOT, "dist", "desktop");

process.chdir(APP_ROOT);

const validateArgs = (): void => {
	const args = process.argv.slice(2);

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (BOOLEAN_FLAGS.has(arg)) {
			continue;
		}

		if (VALUE_FLAGS.has(arg)) {
			const value = args[index + 1];
			if (!value || value.startsWith("--")) {
				throw new Error(`missing value for ${arg}`);
			}
			index += 1;
			continue;
		}

		if (VALID_FLAGS.some((flag) => arg.startsWith(`${flag}=`))) {
			continue;
		}

		if (arg.startsWith("--")) {
			const suggestion = VALID_FLAGS.find((flag) => flag.startsWith(arg));
			throw new Error(
				suggestion
					? `unknown option ${arg}. Did you mean ${suggestion}?`
					: `unknown option ${arg}`,
			);
		}

		throw new Error(`unexpected argument ${arg}`);
	}
};

const getArgValue = (name: string): string | undefined => {
	const prefix = `${name}=`;
	const inline = process.argv.find((arg) => arg.startsWith(prefix));
	if (inline) {
		return inline.slice(prefix.length);
	}

	const index = process.argv.indexOf(name);
	if (index >= 0) {
		return process.argv[index + 1];
	}

	return undefined;
};

const hasArg = (name: string): boolean => process.argv.includes(name);

const hostPlatform = (): DesktopPlatform => {
	if (process.platform === "darwin") {
		return "mac";
	}
	if (process.platform === "win32") {
		return "windows";
	}
	if (process.platform === "linux") {
		return "linux";
	}
	throw new Error(`unsupported desktop packaging host: ${process.platform}`);
};

const resolveRequestedPlatform = (): DesktopPlatform => {
	const platform =
		getArgValue("--platform") ?? getArgValue("--target") ?? "current";
	if (platform === "current") {
		return hostPlatform();
	}
	if (platform === "mac" || platform === "windows" || platform === "linux") {
		return platform;
	}
	throw new Error(
		`unsupported platform "${platform}". Use mac, windows, linux, or current.`,
	);
};

const sanitizeName = (value: string): string =>
	value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-|-$/g, "");

const packageVersion = async (): Promise<string> => {
	const packageJson = await Bun.file(
		path.join(APP_ROOT, "package.json"),
	).json();
	return String(packageJson.version ?? "0.0.0");
};

const macDistributionCredentialsConfigured = (): boolean => {
	const hasCertificate = Boolean(
		process.env.APPLE_CERTIFICATE || process.env.APPLE_SIGNING_IDENTITY,
	);
	const hasAppleIdNotarization = Boolean(
		process.env.APPLE_ID &&
			process.env.APPLE_PASSWORD &&
			process.env.APPLE_TEAM_ID,
	);
	const hasApiKeyNotarization = Boolean(
		(process.env.APPLE_API_KEY || process.env.APPLE_API_KEY_PATH) &&
			process.env.APPLE_API_KEY_ID &&
			process.env.APPLE_API_ISSUER,
	);
	return hasCertificate && (hasAppleIdNotarization || hasApiKeyNotarization);
};

const assertCanBuildPlatform = (platform: DesktopPlatform): void => {
	const host = hostPlatform();
	if (platform !== host) {
		throw new Error(
			[
				`cannot build ${platform} desktop bundles from ${host}.`,
				"Tauri desktop bundles are produced on the target OS because the native bundle tools and bundled Zaino AI CLI binary are platform-specific.",
				"Run this same package script on macOS, Windows, and Linux runners to produce all three artifact sets.",
			].join("\n"),
		);
	}
};

const assertSigningReady = (
	platform: DesktopPlatform,
	allowUnsigned: boolean,
): void => {
	const blocker = signingBlocker({
		platform,
		allowUnsigned,
		env: process.env,
	});
	if (!blocker) {
		return;
	}
	throw new Error(
		[
			blocker,
			"Set the platform's signing credentials,",
			"or pass --allow-unsigned (ALLOW_UNSIGNED=1) to produce a test build.",
		].join("\n"),
	);
};

const walkFiles = (root: string): string[] => {
	if (!existsSync(root)) {
		return [];
	}

	const paths: string[] = [];
	for (const entry of readdirSync(root)) {
		const fullPath = path.join(root, entry);
		const stats = statSync(fullPath);
		if (stats.isDirectory()) {
			paths.push(...walkFiles(fullPath));
			continue;
		}
		paths.push(fullPath);
	}
	return paths;
};

const copyArtifact = (source: string, outputName: string): string => {
	const destination = path.join(PACKAGE_ROOT, outputName);
	rmSync(destination, { force: true, recursive: true });
	cpSync(source, destination, { recursive: true });
	return destination;
};

/**
 * Ad-hoc sign an unsigned app bundle.
 *
 * WHY THIS MUST RUN BEFORE THE DMG EXISTS. Tauri bundles the `.app` into the
 * `.dmg` during `tauri build`, and the binary arrives with only a linker
 * signature that the bundling step invalidates. Re-signing the *extracted*
 * copy (what this script used to do) leaves the DMG untouched, so every
 * download carried an invalid signature. macOS refuses to launch that with
 * "is damaged and can't be opened" — and unlike an untrusted app, a broken
 * signature offers no Open Anyway button, only Move to Trash. Re-signing
 * first turns the dialog into the ordinary "cannot verify" one, which the
 * user can allow from System Settings.
 */
const signUnsignedMacApp = async (appPath: string): Promise<void> => {
	await $`codesign --force --deep --sign - ${appPath}`;
	await $`codesign --verify --deep --strict --verbose=2 ${appPath}`;
	await $`xattr -cr ${appPath}`;
};

/**
 * Rebuild the `.dmg` from an already re-signed `.app`.
 *
 * Tauri's DMG was created from the broken-signature bundle, so it cannot be
 * repaired in place — the mounted app is read-only and the image is the
 * signature's subject. Recreating the image from the signed bundle is the
 * only way the bytes the visitor downloads match the bytes that verify.
 */
const rebuildSignedDmg = async (
	appPath: string,
	dmgPath: string,
	volumeName: string,
): Promise<void> => {
	const staging = path.join(APP_ROOT, "dist", ".dmg-staging");
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true });
	cpSync(appPath, path.join(staging, `${APP_NAME}.app`), { recursive: true });

	// The Applications shortcut is what makes the window drag-to-install.
	await $`ln -s /Applications ${path.join(staging, "Applications")}`;

	// `-ov` overwrites, so the stale Tauri image needs no separate delete.
	await $`hdiutil create -volname ${volumeName} -srcfolder ${staging} -ov -format UDZO ${dmgPath}`;
	rmSync(staging, { recursive: true, force: true });
};

const verifySignedMacApp = async (appPath: string): Promise<void> => {
	await $`codesign --verify --deep --strict --verbose=2 ${appPath}`;
	await $`spctl --assess --type execute --verbose ${appPath}`;
	await $`xattr -cr ${appPath}`;
};

const collectMacArtifacts = async (
	version: string,
	allowUnsignedMac: boolean,
): Promise<string[]> => {
	const appPath = path.join(BUNDLE_ROOT, "macos", `${APP_NAME}.app`);
	if (!existsSync(appPath)) {
		throw new Error(`macOS app bundle was not created at ${appPath}`);
	}

	const adHocOnly = allowUnsignedMac && !macDistributionCredentialsConfigured();
	if (adHocOnly) {
		console.warn(
			"ad-hoc signing the macOS package; it installs without a Developer ID, but macOS still asks the user to confirm first launch.",
		);
		await signUnsignedMacApp(appPath);
	} else {
		await verifySignedMacApp(appPath);
	}

	// Rebuild the DMG from the bundle that was JUST signed or verified. Tauri
	// wrote its image earlier in `tauri build`, from the pre-signing copy, so
	// keeping it would ship the invalid signature this step exists to fix.
	for (const dmgPath of walkFiles(path.join(BUNDLE_ROOT, "dmg")).filter(
		(file) => file.endsWith(".dmg"),
	)) {
		await rebuildSignedDmg(appPath, dmgPath, APP_NAME);
	}

	const arch = process.arch === "arm64" ? "arm64" : "x64";
	const suffix = adHocOnly ? "-local-unsigned" : "";
	const zipName = `${sanitizeName(APP_NAME)}-${version}-macos-${arch}${suffix}.zip`;
	const zipPath = path.join(PACKAGE_ROOT, zipName);
	rmSync(zipPath, { force: true });
	await $`ditto -c -k --keepParent ${appPath} ${zipPath}`;

	const artifacts = [zipPath];
	for (const dmgPath of walkFiles(path.join(BUNDLE_ROOT, "dmg")).filter(
		(file) => file.endsWith(".dmg"),
	)) {
		artifacts.push(copyArtifact(dmgPath, path.basename(dmgPath)));
	}

	return artifacts;
};

const collectWindowsArtifacts = (): string[] =>
	walkFiles(BUNDLE_ROOT)
		.filter((file) => file.endsWith(".msi") || file.endsWith(".exe"))
		.map((file) => copyArtifact(file, path.basename(file)));

const collectLinuxArtifacts = (): string[] =>
	walkFiles(BUNDLE_ROOT)
		.filter((file) => file.endsWith(".deb") || file.endsWith(".rpm"))
		.map((file) => copyArtifact(file, path.basename(file)));

const collectArtifacts = async (
	platform: DesktopPlatform,
	allowUnsignedMac: boolean,
): Promise<string[]> => {
	const version = await packageVersion();
	rmSync(PACKAGE_ROOT, { force: true, recursive: true });
	mkdirSync(PACKAGE_ROOT, { recursive: true });

	if (platform === "mac") {
		return collectMacArtifacts(version, allowUnsignedMac);
	}
	if (platform === "windows") {
		return collectWindowsArtifacts();
	}
	return collectLinuxArtifacts();
};

const main = async () => {
	validateArgs();

	const platform = resolveRequestedPlatform();
	// `--allow-unsigned-mac` is kept as the historical spelling. Signing is not
	// configured for this product yet, so one flag covers every platform: an
	// unsigned Windows NSIS installer and an ad-hoc macOS build are the same
	// decision — "this artifact is for testing, not the public page".
	const allowUnsigned =
		hasArg("--allow-unsigned") ||
		hasArg("--allow-unsigned-mac") ||
		process.env.ALLOW_UNSIGNED === "1" ||
		process.env.ALLOW_UNSIGNED_MAC === "1";
	const allowUnsignedMac = allowUnsigned;
	const skipBuild = hasArg("--skip-build");

	assertCanBuildPlatform(platform);
	assertSigningReady(platform, allowUnsigned);
	if (!skipBuild) {
		// Linux ships deb and rpm only. The AppImage target is skipped because
		// linuxdeploy cannot process the Bun-compiled Zaino CLI (ldd fails on it
		// and patchelf corrupts it), which aborts the whole bundle step.
		//
		// The target triple is passed explicitly: on a cross-arch job (macOS x64
		// on an arm64 runner, Windows arm64 on x64) Tauri needs it to compile
		// for the right architecture, and it also decides the output directory
		// BUNDLE_ROOT resolves above.
		const triple = targetTriple();
		const targetArg = triple ? ` --target ${triple}` : "";
		if (platform === "linux") {
			await $`sh -c "bun run build:binary --bundles ${linuxBundleTargets()}${targetArg}"`;
		} else {
			await $`sh -c "bun run build:binary${targetArg}"`;
		}
	}

	const artifacts = await collectArtifacts(platform, allowUnsignedMac);
	if (artifacts.length === 0) {
		throw new Error(
			`no ${platform} desktop artifacts were found under ${BUNDLE_ROOT}`,
		);
	}

	console.log(`Packaged ${platform} desktop artifacts:`);
	for (const artifact of artifacts) {
		console.log(`- ${path.relative(APP_ROOT, artifact)}`);
	}
};

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
});
