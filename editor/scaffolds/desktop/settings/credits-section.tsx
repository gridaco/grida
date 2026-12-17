"use client";

// GRIDA-EE: billing — see platform-consumers
/**
 * Thin, read-only AI-credits card for desktop settings.
 *
 * Shows the balance for the user's session organization and delegates every
 * billing CONTROL to the web billing page, opened in the OS browser (the
 * iOS "manage your account on the web" pattern). Reads go through the
 * same-origin `/desktop/billing/summary` route — the desktop CSP blocks
 * everything else, and `@/lib/billing/**` is lint-barred from this tree
 * (GRIDA-SEC-004); only TYPES cross, via `@/lib/desktop/billing`.
 *
 * Behavior spec: test/desktop-settings-billing-credits.md
 */
import { useCallback, useEffect, useState } from "react";
import { Badge } from "@app/ui/components/badge";
import { Button } from "@app/ui/components/button";
import { Skeleton } from "@app/ui/components/skeleton";
import { getDesktopBridge } from "@/lib/desktop/bridge";
import { DesktopAccountClient } from "@/lib/desktop/account-client";
import type { DesktopBillingSummaryResponse } from "@grida/desktop-bridge";
import { SettingsGroup, SettingsSection } from "./settings-layout";

type ReadySummary = Extract<DesktopBillingSummaryResponse, { state: "ready" }>;

type CreditsState =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "no-organization" }
  | { kind: "ready"; summary: ReadySummary }
  | { kind: "error"; message: string };

const PLAN_LABELS: Record<ReadySummary["plan"], string> = {
  free: "Free",
  pro: "Pro",
  team: "Team (legacy)",
  custom: "Custom",
};

const BLOCKED_HINTS: Record<
  NonNullable<ReadySummary["credits"]["blocked_reason"]>,
  string
> = {
  not_provisioned:
    "AI credits aren't set up yet — manage billing to get started.",
  below_floor:
    "Balance too low for AI runs — add credit from the billing page.",
  no_balance: "Balance too low for AI runs — add credit from the billing page.",
  shared_credit_restricted: "AI spending is unavailable for this organization.",
};

export function CreditsSection() {
  const [state, setState] = useState<CreditsState>({ kind: "loading" });

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    try {
      const summary = await DesktopAccountClient.billingSummary();
      switch (summary.state) {
        case "signed_out":
          setState({ kind: "signed-out" });
          return;
        case "no_organization":
          setState({ kind: "no-organization" });
          return;
        case "ready":
          setState({ kind: "ready", summary });
          return;
      }
    } catch {
      setState({
        kind: "error",
        message: "Couldn't load your credit balance.",
      });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // `load` only touches state after awaits; guard against unmount.
      if (!cancelled) await load();
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  const openBilling = async (manage_path: string) => {
    try {
      const bridge = getDesktopBridge();
      if (!bridge) throw new Error("bridge_missing");
      // Main supplies an absolute hosted URL to the bundled renderer.
      const url = bridge.account?.billing_summary
        ? manage_path
        : new URL(manage_path, window.location.origin).href;
      await bridge.shell.open_external(url);
    } catch {
      setState({
        kind: "error",
        message: "Couldn't open the billing page in your browser.",
      });
    }
  };

  return (
    <SettingsSection
      title="Credits"
      description="AI credit balance for your organization. Top-ups and plan changes are managed on the web."
    >
      <SettingsGroup className="px-4 py-3">
        {state.kind === "loading" ? (
          <Skeleton className="h-9 w-full" />
        ) : state.kind === "signed-out" ? (
          <span className="text-sm text-muted-foreground">
            Sign in to see your AI credits.
          </span>
        ) : state.kind === "no-organization" ? (
          <span className="text-sm text-muted-foreground">
            No organization yet — set one up on grida.co.
          </span>
        ) : state.kind === "error" ? (
          <button
            type="button"
            role="alert"
            aria-live="polite"
            onClick={() => void load()}
            className="self-start text-left text-sm text-destructive underline-offset-4 hover:underline"
          >
            {state.message} (click to retry)
          </button>
        ) : (
          <CreditsRow
            summary={state.summary}
            onManage={() => void openBilling(state.summary.manage_path)}
          />
        )}
      </SettingsGroup>
    </SettingsSection>
  );
}

function CreditsRow({
  summary,
  onManage,
}: {
  summary: ReadySummary;
  onManage: () => void;
}) {
  const { organization, plan, credits } = summary;
  const balance =
    credits.balance_cents === null
      ? "—"
      : `$${(credits.balance_cents / 100).toFixed(2)}`;
  const hint = credits.blocked_reason
    ? BLOCKED_HINTS[credits.blocked_reason]
    : null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-2 wrap-anywhere text-sm">
          {organization.display_name}
          <Badge variant="secondary">{PLAN_LABELS[plan]}</Badge>
        </span>
        <span className="text-2xl font-semibold tabular-nums">{balance}</span>
        {hint ? (
          <span className="text-xs text-muted-foreground">{hint}</span>
        ) : null}
      </div>
      <Button size="sm" variant="outline" onClick={onManage}>
        Manage billing
      </Button>
    </div>
  );
}
