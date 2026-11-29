import { afterEach, describe, expect, it, vi } from "vitest";
import {
	completeZainoDeviceAuth,
	pickZainoModel,
	startZainoDeviceAuth,
	ZainoDeviceAuthError,
} from "./zaino-device-auth";

const PORTAL = "https://portal.test";

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function mockFetchSequence(responses: Response[]) {
	const queue = [...responses];
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => {
			const next = queue.shift();
			if (!next) throw new Error("unexpected request");
			return next;
		}),
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("startZainoDeviceAuth", () => {
	it("reads the portal's issuance response", async () => {
		process.env.ZAINO_PORTAL_ORIGIN = PORTAL;
		mockFetchSequence([
			jsonResponse(200, {
				device_code: "device-code",
				user_code: "ABCD1234",
				verification_url: `${PORTAL}/device?user_code=ABCD1234`,
				expires_in: 900,
				interval: 5,
			}),
		]);

		const started = await startZainoDeviceAuth();
		expect(started).toEqual({
			deviceCode: "device-code",
			userCode: "ABCD1234",
			verificationUrl: `${PORTAL}/device?user_code=ABCD1234`,
			expiresInSeconds: 900,
			intervalSeconds: 5,
		});
	});

	it("surfaces an incomplete response rather than minting a half session", async () => {
		process.env.ZAINO_PORTAL_ORIGIN = PORTAL;
		mockFetchSequence([jsonResponse(200, { device_code: "only" })]);

		await expect(startZainoDeviceAuth()).rejects.toThrow(
			/incomplete sign-in response/,
		);
	});
});

describe("completeZainoDeviceAuth", () => {
	it("polls through authorization_pending and returns the minted key", async () => {
		process.env.ZAINO_PORTAL_ORIGIN = PORTAL;
		vi.useFakeTimers();
		mockFetchSequence([
			jsonResponse(400, {
				error: { code: "authorization_pending", message: "pending" },
			}),
			jsonResponse(200, {
				token: "zn-test-key",
				models: ["fast", "smart"],
				expires_at: "2026-12-28T00:00:00.000Z",
				user: { id: "user-1", email: "a@b.test", name: "A" },
				organization: { id: "org-1", slug: "org", name: "Org" },
			}),
		]);

		const opened: string[] = [];
		const codes: string[] = [];
		const grant = completeZainoDeviceAuth(
			{
				deviceCode: "device-code",
				userCode: "ABCD1234",
				verificationUrl: `${PORTAL}/device?user_code=ABCD1234`,
				expiresInSeconds: 900,
				intervalSeconds: 1,
			},
			{ openUrl: (url) => opened.push(url), onUserCode: (code) => codes.push(code) },
		);
		await vi.advanceTimersByTimeAsync(1500);
		const result = await grant;

		expect(opened).toEqual([`${PORTAL}/device?user_code=ABCD1234`]);
		expect(codes).toEqual(["ABCD1234"]);
		expect(result.token).toBe("zn-test-key");
		expect(result.models).toEqual(["fast", "smart"]);
		expect(result.user.email).toBe("a@b.test");
	});

	it("maps payment_required to actionable copy", async () => {
		process.env.ZAINO_PORTAL_ORIGIN = PORTAL;
		mockFetchSequence([
			jsonResponse(402, {
				error: { code: "payment_required", message: "no plan" },
			}),
		]);

		await expect(
			completeZainoDeviceAuth(
				{
					deviceCode: "d",
					userCode: "U",
					verificationUrl: "u",
					expiresInSeconds: 900,
					intervalSeconds: 1,
				},
				{ openUrl: () => {} },
			),
		).rejects.toThrow(/no active subscription/);
	});

	it("reports cancellation instead of waiting out the code", async () => {
		process.env.ZAINO_PORTAL_ORIGIN = PORTAL;
		const controller = new AbortController();
		controller.abort();

		await expect(
			completeZainoDeviceAuth(
				{
					deviceCode: "d",
					userCode: "U",
					verificationUrl: "u",
					expiresInSeconds: 900,
					intervalSeconds: 1,
				},
				{ openUrl: () => {}, signal: controller.signal },
			),
		).rejects.toBeInstanceOf(ZainoDeviceAuthError);
	});
});

describe("pickZainoModel", () => {
	it("prefers smart, then the first entitled alias", () => {
		expect(pickZainoModel(["fast", "smart"])).toBe("smart");
		expect(pickZainoModel(["frontier", "fable"])).toBe("frontier");
		expect(pickZainoModel([])).toBe("smart");
	});
});
