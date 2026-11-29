/**
 * Release notes for the About page. The source of truth is the app's
 * CHANGELOG.md; the static `/api/changelog` route bakes it into the build so
 * the notes always match the installed version and work offline.
 */

export type ChangelogRelease = {
	version: string;
	/** Markdown, one entry per top-level bullet under the version heading. */
	notes: string[];
};

export type ChangelogResponse = {
	releases: ChangelogRelease[];
};

const CHANGELOG_PATH = "/api/changelog";
const SITE_URL = "https://zaino.soon.it";
const REPO_URL = "https://github.com/Louay0007/gateway";

/**
 * The site's changelog lists product releases, not desktop builds: a desktop
 * version has no page of its own to deep-link into, so every version links to
 * the same listing.
 */
export const CHANGELOG_PAGE_URL = `${SITE_URL}/changelog`;
export const ISSUES_URL = `${REPO_URL}/issues/new`;

/**
 * Parses CHANGELOG.md: `## X.Y.Z` headings with `- ` bullets below. Wrapped or
 * indented continuation lines are folded into the preceding bullet.
 */
export function parseChangelog(markdown: string): ChangelogRelease[] {
	const releases: ChangelogRelease[] = [];
	let current: ChangelogRelease | null = null;
	for (const line of markdown.split(/\r?\n/)) {
		const heading = /^##\s+(\S+)\s*$/.exec(line);
		if (heading) {
			current = { version: heading[1], notes: [] };
			releases.push(current);
			continue;
		}
		if (!current) continue;
		if (/^-\s+/.test(line)) {
			current.notes.push(line.replace(/^-\s+/, "").trim());
		} else if (line.trim() && current.notes.length > 0) {
			current.notes[current.notes.length - 1] += `\n${line.trim()}`;
		}
	}
	return releases.filter((release) => release.notes.length > 0);
}

export async function fetchChangelog(): Promise<ChangelogRelease[]> {
	const response = await fetch(CHANGELOG_PATH, {
		headers: { Accept: "application/json" },
	});
	if (!response.ok) {
		throw new Error(`Failed to load changelog: ${response.status}`);
	}
	const payload = (await response.json()) as Partial<ChangelogResponse>;
	return Array.isArray(payload.releases) ? payload.releases : [];
}
