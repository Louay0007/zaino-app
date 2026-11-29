import { describe, expect, it } from "vitest";
import {
	humanizeCloudHandoffError,
	humanizeCloudSessionError,
	parseCloudSessionError,
} from "./cloud-session-error";

describe("parseCloudSessionError", () => {
	it("parses environment-aware GitHub connection guidance", () => {
		expect(
			parseCloudSessionError(
				'CLOUD_SESSION_ERROR:{"code":"github_not_connected","message":"Connect GitHub","connectUrl":"https://zaino.soon.it/dashboard/integrations"}',
			),
		).toEqual({
			code: "github_not_connected",
			message: "Connect GitHub",
			connectUrl: "https://zaino.soon.it/dashboard/integrations",
		});
	});

	it("accepts connect URLs from every known Zaino AI app environment", () => {
		expect(
			parseCloudSessionError(
				'CLOUD_SESSION_ERROR:{"code":"github_not_connected","message":"Connect GitHub","connectUrl":"https://zaino.soon.it/dashboard/organization/integrations"}',
			)?.connectUrl,
		).toBe("https://zaino.soon.it/dashboard/organization/integrations");
	});

	it("drops connect URLs outside the Zaino AI app origins", () => {
		for (const hostile of [
			"https://attacker.example/github-oauth",
			"https://zaino.soon.it.evil.example/dashboard",
			"javascript:alert(1)",
			"not a url",
		]) {
			const parsed = parseCloudSessionError(
				`CLOUD_SESSION_ERROR:${JSON.stringify({
					code: "github_not_connected",
					message: "Reconnect GitHub to continue",
					connectUrl: hostile,
				})}`,
			);
			expect(parsed?.code).toBe("github_not_connected");
			expect(parsed?.connectUrl).toBeUndefined();
		}
	});

	it("ignores ordinary and malformed errors", () => {
		expect(parseCloudSessionError("fetch failed")).toBeNull();
		expect(parseCloudSessionError("CLOUD_SESSION_ERROR:not-json")).toBeNull();
	});

	it.each([
		["request_failed", "Switch to Personal and try again."],
		["session_failed", "Repository clone failed."],
	])("shows %s without exposing the transport envelope", (code, message) => {
		expect(
			humanizeCloudSessionError(
				`CLOUD_SESSION_ERROR:${JSON.stringify({ code, message })}`,
			),
		).toBe(message);
	});

	it("reassures handoff users when Zaino Cloud is unreachable", () => {
		for (const message of [
			"fetch failed",
			"Failed to fetch",
			"network request failed",
			"Load failed",
		]) {
			expect(humanizeCloudHandoffError(message)).toBe(
				"A network request failed during cloud handoff. Your local conversation is still available.",
			);
		}
		expect(humanizeCloudHandoffError("Cloud session expired")).toBe(
			"Cloud session expired",
		);
	});
});
