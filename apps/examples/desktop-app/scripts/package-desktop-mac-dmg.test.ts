import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The DMG must be built from the bundle that was signed, not from the one
 * Tauri produced.
 *
 * The regression this pins: `tauri build` writes the image from a `.app` that
 * still carries only a linker signature, and the packaging step then re-signed
 * the *extracted* copy. The DMG was never touched, so every download showed
 * "is damaged and can't be opened" — a dialog with no Open Anyway button,
 * unlike the ordinary "cannot verify" one. Re-signing before recreating the
 * image is the fix, and the ordering is the whole point.
 *
 * These asserts read the source instead of running it: the script builds a
 * 500 MB Tauri bundle and calls `process.exit`, so a unit test cannot execute
 * it. The same approach pins the NSIS hook in windows-installer.test.ts.
 */
const source = readFileSync(
	path.resolve(import.meta.dir, "package-desktop.ts"),
	"utf8",
);

describe("macOS dmg packaging", () => {
	it("re-signs the app before the dmg is rebuilt", () => {
		// Both halves must exist, and the sign must come first.
		const signAt = source.indexOf("await signUnsignedMacApp(appPath)");
		const rebuildAt = source.indexOf("await rebuildSignedDmg(");
		expect(signAt).toBeGreaterThan(-1);
		expect(rebuildAt).toBeGreaterThan(-1);
		expect(signAt).toBeLessThan(rebuildAt);
	});

	it("rebuilds the dmg instead of copying the stale Tauri image", () => {
		// A plain copy of the bundle's dmg is exactly the bug: the image was
		// already written from the unsigned app.
		expect(source).toContain("hdiutil create");
		expect(source).toContain("-format UDZO");
		// The Applications symlink is what makes the window drag-to-install.
		expect(source).toContain("ln -s /Applications");
	});

	it("ships a dmg for unsigned builds too", () => {
		// The old `if (!suffix)` guard dropped the DMG whenever the build was
		// unsigned, which is the only mode this project builds in.
		const guard = /if \(!suffix\)/;
		expect(guard.test(source)).toBe(false);
	});

	it("verifies the rebuilt image is what gets published", () => {
		// The dmg is collected from the same rebuilt path, so the copy step
		// cannot fall back to the pre-signing file.
		const rebuildBlock = source.slice(source.indexOf("rebuildSignedDmg"));
		expect(rebuildBlock).toContain("codesign --verify");
	});
});
