"use client";

import type { ClineAccountUser } from "@cline/core";
import {
	ArrowUpRight,
	ExternalLink,
	KeyRound,
	Loader2,
	LogIn,
	LogOut,
	RefreshCw,
	ShieldCheck,
	TriangleAlert,
	UserCircleIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "@/contexts/account-context";
import { useClineSignIn } from "@/hooks/use-cline-sign-in";
import { useOAuthUserCode } from "@/hooks/use-oauth-user-code";
import { isClineAccountNotAuthenticatedResult } from "@/lib/zaino-account-state";
import { desktopClient, openExternalUrl } from "@/lib/desktop-client";
import { invalidateProviderCatalogCache } from "@/lib/provider-model-catalog";
import { PageFrame, PageHeader } from "../page-layout";
import { InUseBadge } from "./in-use-badge";

/**
 * Account page for a Zaino AI device key.
 *
 * A `zn-…` credential is minted by the portal device grant and can only read
 * `GET /api/device/usage` — plan code, entitled aliases, the single shared
 * token pool, the period end and the key's own expiry. That is the whole
 * surface, so this page shows exactly it and sends everything else (credits,
 * invoices, plan changes) to the dashboard rather than pretending to have it.
 */

const DASHBOARD_URL = "https://zaino.soon.it/dashboard";
const DASHBOARD_USAGE_URL = "https://zaino.soon.it/dashboard/usage";
const DASHBOARD_PLAN_URL = "https://zaino.soon.it/dashboard/subscription";
const DASHBOARD_KEYS_URL = "https://zaino.soon.it/dashboard/keys";

/** The shape `fetchZainoUsage` returns from the sidecar. */
interface ZainoUsage {
	planCode: string | null;
	models: string[];
	tokenLimits: Record<string, unknown>;
	poolTokens: number | null;
	poolUsedTokens: number;
	remainingTokens: number | null;
	tokenExhausted: string[];
	periodStart: string | null;
	periodEnd: string | null;
	cadence: string | null;
	keyExpiresAt: string | null;
}

function formatTokens(value: number | null | undefined): string {
	if (value === null) {
		return "Unlimited";
	}
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return "—";
	}
	if (value >= 1_000_000) {
		const millions = value / 1_000_000;
		return `${millions.toLocaleString("en-US", { maximumFractionDigits: 2 })}M`;
	}
	if (value >= 1_000) {
		return `${(value / 1_000).toLocaleString("en-US", { maximumFractionDigits: 1 })}K`;
	}
	return value.toLocaleString("en-US");
}

function formatDate(value: string | null): string | null {
	if (!value) {
		return null;
	}
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		return null;
	}
	return date.toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
}

function planLabel(code: string | null): string {
	if (!code) {
		return "No active plan";
	}
	const normalized = code.toLowerCase();
	if (normalized === "starter") return "Zaino Starter";
	if (normalized === "pro") return "Zaino Pro";
	if (normalized === "trial") return "Zaino Trial";
	return code;
}

function normalizeAccountViewError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (message.includes("unsupported desktop command: cline_account")) {
		return "The desktop sidecar is running an older build. Restart the app, then try again.";
	}
	return message;
}

export function AccountView() {
	const { refreshAccount } = useAccount();
	const [user, setUser] = useState<ClineAccountUser | null>(null);
	const [usage, setUsage] = useState<ZainoUsage | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [signedOut, setSignedOut] = useState(false);
	const [signingOut, setSigningOut] = useState(false);

	const loadAccount = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const me = await desktopClient.invoke<ClineAccountUser>(
				"cline_account",
				{ action: "clineAccount", operation: "fetchMe" },
			);
			if (isClineAccountNotAuthenticatedResult(me)) {
				setUser(null);
				setUsage(null);
				setSignedOut(true);
				return;
			}
			setUser(me ?? null);
			setSignedOut(false);
			try {
				const bundle = await desktopClient.invoke<ZainoUsage>(
					"cline_account",
					{ action: "clineAccount", operation: "fetchZainoUsage" },
				);
				setUsage(bundle);
			} catch (usageError) {
				// Identity resolved, so the account is usable; the plan read can
				// fail (offline, throttled) without turning the page into an error.
				setUsage(null);
				setError(normalizeAccountViewError(usageError));
			}
		} catch (loadError) {
			setUser(null);
			setUsage(null);
			const message = normalizeAccountViewError(loadError);
			if (/no zaino ai account auth token|401|403/i.test(message)) {
				setSignedOut(true);
			} else {
				setError(message);
			}
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadAccount();
	}, [loadAccount]);

	const {
		signIn,
		cancelSignIn,
		signingIn,
		cancelling,
		error: signInError,
	} = useClineSignIn({
		onSuccess: async () => {
			await loadAccount();
			void refreshAccount();
		},
		onSettled: () => {
			invalidateProviderCatalogCache();
			void refreshAccount();
		},
	});
	const deviceUserCode = useOAuthUserCode(signingIn);

	async function signOut() {
		setSigningOut(true);
		try {
			await desktopClient.invoke("save_provider_settings", {
				provider: "zaino",
				api_key: "",
				settings: {
					auth: {
						accessToken: "",
						refreshToken: "",
						accountId: "",
					},
				},
			});
			setUser(null);
			setUsage(null);
			setSignedOut(true);
		} catch (signOutError) {
			setError(normalizeAccountViewError(signOutError));
		} finally {
			invalidateProviderCatalogCache();
			setSigningOut(false);
			void refreshAccount();
		}
	}

	const periodEnd = formatDate(usage?.periodEnd ?? null);
	const keyExpiresAt = formatDate(usage?.keyExpiresAt ?? null);
	const usedPercent =
		usage?.poolTokens && usage.poolTokens > 0
			? Math.min(100, Math.round((usage.poolUsedTokens / usage.poolTokens) * 100))
			: null;

	const renderSignedOut = () => (
		<div className="rounded-lg border border-border p-6">
			<div className="mx-auto flex max-w-xl flex-col items-center gap-4 py-8 text-center">
				<div className="flex size-12 items-center justify-center rounded-lg bg-primary/10 text-primary">
					<UserCircleIcon className="h-6 w-6" />
				</div>
				<div>
					<h3 className="text-lg font-semibold text-foreground">
						Sign in to Zaino AI
					</h3>
					<p className="mt-2 text-sm text-muted-foreground">
						Sign in to see the plan, the token pool and the models your key
						unlocks. Your browser opens to confirm a short code — no key to
						copy.
					</p>
				</div>
				<div className="flex flex-wrap items-center justify-center gap-2">
					<button
						type="button"
						disabled={signingIn || signingOut}
						onClick={() => {
							setError(null);
							void signIn();
						}}
						className="flex items-center gap-2 rounded-lg bg-primary px-3.5 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-60"
					>
						{signingIn ? (
							<Loader2 className="h-4 w-4 animate-spin" />
						) : (
							<LogIn className="h-4 w-4" />
						)}
						{signingIn ? "Waiting for browser" : "Sign in"}
					</button>
					<button
						type="button"
						disabled={cancelling}
						onClick={() =>
							void (signingIn ? cancelSignIn() : openExternalUrl(DASHBOARD_URL))
						}
						className="flex items-center gap-2 rounded-lg border border-border px-3.5 py-2 text-sm font-medium text-muted-foreground hover:bg-surface-hover hover:text-foreground disabled:opacity-60"
					>
						{signingIn ? "Cancel" : "Create account"}
						{!signingIn && <ExternalLink className="h-4 w-4" />}
					</button>
				</div>
				{signingIn && deviceUserCode ? (
					<p className="text-sm text-muted-foreground">
						Confirm this code in your browser:{" "}
						<span className="font-mono font-medium text-foreground">
							{deviceUserCode}
						</span>
					</p>
				) : null}
				{signInError ? (
					<p role="alert" className="text-sm text-destructive">
						Sign in failed: {signInError}
					</p>
				) : null}
			</div>
		</div>
	);

	return (
		<PageFrame contentClassName="max-w-3xl">
			<PageHeader
				description="Your Zaino AI plan, the shared token pool, and the models this device unlocks."
				icon={UserCircleIcon}
				meta={signedOut ? null : <InUseBadge section="Account" />}
				title="Zaino AI Account"
				actions={
					signedOut ? null : (
						<button
							type="button"
							disabled={signingOut}
							onClick={() => void signOut()}
							className="flex items-center gap-2 rounded-lg border border-border px-3.5 py-2 text-sm font-medium text-muted-foreground hover:bg-surface-hover hover:text-foreground disabled:opacity-60"
						>
							{signingOut ? (
								<Loader2 className="h-4 w-4 animate-spin" />
							) : (
								<LogOut className="h-4 w-4" />
							)}
							Sign out
						</button>
					)
				}
			/>

			{signedOut ? (
				renderSignedOut()
			) : loading ? (
				<div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
					<Loader2 className="h-4 w-4 animate-spin" />
					Loading your account
				</div>
			) : error && !user ? (
				<div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
					<TriangleAlert className="h-8 w-8 text-destructive" />
					<p className="max-w-md text-sm text-muted-foreground">{error}</p>
					<button
						type="button"
						onClick={() => void loadAccount()}
						className="flex items-center gap-2 rounded-lg border border-border px-3.5 py-2 text-sm font-medium text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-colors"
					>
						<RefreshCw className="h-4 w-4" />
						Retry
					</button>
				</div>
			) : (
				<div className="flex flex-col gap-6">
					<section className="rounded-lg border border-border p-6">
						<div className="flex items-start gap-4">
							<div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
								<UserCircleIcon className="h-5 w-5" />
							</div>
							<div className="min-w-0 flex-1">
								<p className="truncate text-base font-semibold text-foreground">
									{user?.displayName || user?.email || "Zaino AI user"}
								</p>
								{user?.email ? (
									<p className="truncate text-sm text-muted-foreground">
										{user.email}
									</p>
								) : null}
								{user?.organizations?.[0]?.name ? (
									<p className="mt-1 text-sm text-muted-foreground">
										{user.organizations[0].name}
									</p>
								) : null}
							</div>
							<button
								type="button"
								onClick={() => void openExternalUrl(DASHBOARD_URL)}
								className="flex shrink-0 items-center gap-1.5 text-sm font-medium text-primary hover:underline"
							>
								Dashboard
								<ArrowUpRight className="h-3.5 w-3.5" />
							</button>
						</div>
					</section>

					<section className="rounded-lg border border-border p-6">
						<div className="flex items-start justify-between gap-4">
							<div>
								<h2 className="text-base font-semibold text-foreground">
									Plan
								</h2>
								<p className="mt-1 text-sm text-muted-foreground">
									{planLabel(usage?.planCode ?? null)}
									{periodEnd ? ` · resets ${periodEnd}` : ""}
								</p>
							</div>
							<button
								type="button"
								onClick={() => void openExternalUrl(DASHBOARD_PLAN_URL)}
								className="flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
							>
								Change plan
								<ArrowUpRight className="h-3.5 w-3.5" />
							</button>
						</div>

						<div className="mt-5">
							<div className="flex items-baseline justify-between gap-3">
								<p className="text-sm font-medium text-foreground">
									Tokens this period
								</p>
								<p className="text-sm text-muted-foreground">
									{usage
										? `${formatTokens(usage.poolUsedTokens)} used of ${formatTokens(usage.poolTokens)}`
										: "Not available"}
								</p>
							</div>
							<div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-muted">
								<div
									className="h-full rounded-full bg-primary transition-[width]"
									style={{ width: `${usedPercent ?? 0}%` }}
								/>
							</div>
							<p className="mt-2 text-xs text-muted-foreground">
								One shared pool for every model your plan unlocks — spend it in
								any proportion, with no per-model ceiling.
							</p>
						</div>

						{usage?.tokenExhausted.length ? (
							<p className="mt-4 flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-400">
								<TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
								Out of tokens for this period
								{periodEnd ? ` — resets ${periodEnd}` : ""}. Failed requests
								are never billed.
							</p>
						) : null}
					</section>

					<section className="rounded-lg border border-border p-6">
						<div className="flex items-start justify-between gap-4">
							<div>
								<h2 className="text-base font-semibold text-foreground">
									Models unlocked
								</h2>
								<p className="mt-1 text-sm text-muted-foreground">
									Served through one gateway endpoint, priced in one currency.
								</p>
							</div>
						</div>
						<div className="mt-4 flex flex-wrap gap-2">
							{(usage?.models?.length ? usage.models : ["fast", "smart"]).map(
								(model) => (
									<span
										key={model}
										className="inline-flex items-center gap-1.5 rounded-full border border-border px-3 py-1 text-sm font-medium text-foreground"
									>
										{model}
									</span>
								),
							)}
						</div>
						<button
							type="button"
							onClick={() => void openExternalUrl(DASHBOARD_USAGE_URL)}
							className="mt-4 flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
						>
							Usage history
							<ArrowUpRight className="h-3.5 w-3.5" />
						</button>
					</section>

					<section className="rounded-lg border border-border p-6">
						<div className="flex items-start gap-3">
							<KeyRound className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
							<div className="min-w-0 flex-1">
								<h2 className="text-base font-semibold text-foreground">
									This device
								</h2>
								<p className="mt-1 text-sm text-muted-foreground">
									Signed in with a device key
									{keyExpiresAt ? ` · expires ${keyExpiresAt}` : ""}. One device
									key per organization: signing in elsewhere signs this one out.
								</p>
							</div>
							<button
								type="button"
								onClick={() => void openExternalUrl(DASHBOARD_KEYS_URL)}
								className="flex shrink-0 items-center gap-1.5 text-sm font-medium text-primary hover:underline"
							>
								Keys
								<ArrowUpRight className="h-3.5 w-3.5" />
							</button>
						</div>
					</section>

					<section className="rounded-lg border border-border p-6">
						<div className="flex items-start gap-3">
							<ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
							<div>
								<h2 className="text-base font-semibold text-foreground">
									Privacy and billing
								</h2>
								<p className="mt-1 text-sm text-muted-foreground">
									Invoices, credits and data preferences live in the Zaino
									portal, which holds your browser session.
								</p>
								<button
									type="button"
									onClick={() => void openExternalUrl(DASHBOARD_URL)}
									className="mt-3 flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
								>
									Open the portal
									<ArrowUpRight className="h-3.5 w-3.5" />
								</button>
							</div>
						</div>
					</section>

					{error ? (
						<p role="alert" className="text-sm text-destructive">
							{error}
						</p>
					) : null}
				</div>
			)}
		</PageFrame>
	);
}
