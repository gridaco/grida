export type DesktopAccountProfile = {
  email: string | null;
  name: string | null;
};

// GRIDA-EE: billing — Desktop display contract.
export type DesktopBillingCredits = {
  /** Null means unprovisioned or unobserved. Render an em dash. */
  balance_cents: number | null;
  /** Display eligibility. Each paid execution needs fresh admission. */
  entitled: boolean;
  blocked_reason:
    | "no_balance"
    | "below_floor"
    | "not_provisioned"
    | "shared_credit_restricted"
    | null;
  /** Timestamp of the displayed balance. */
  as_of: string | null;
};

/** Custom agreements overlay the commercial plan. Team covers historical subscriptions. */
export type DesktopPlanId = "free" | "pro" | "team" | "custom";

export type DesktopBillingSummary =
  | { state: "no_organization" }
  | {
      state: "ready";
      organization: { id: number; name: string; display_name: string };
      plan: DesktopPlanId;
      credits: DesktopBillingCredits;
      manage_path: string;
    };

export type DesktopBillingSummaryResponse =
  | { state: "signed_out" }
  | DesktopBillingSummary;

export type DesktopGatewayMediaState =
  | { kind: "signed_out" }
  | { kind: "no_organization" }
  | {
      kind: "active";
      expires_at: number;
      organization: { id: number; name: string };
    }
  | { kind: "error" };
