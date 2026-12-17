// GRIDA-EE: billing — lazy, fixed consumer boundary to Platform billing.
// GRIDA-SEC-010 / GRIDA-SEC-012 — user authority and workload credentials stay distinct.
import "server-only";
import { validOrganizationSlug } from "./console-destination";
import type { credits } from "../billing/credits";

export class BillingConsumerError extends Error {
  constructor(
    readonly code: "unavailable" | "unauthorized" | "forbidden" = "unavailable"
  ) {
    super("Billing is unavailable.");
    this.name = "BillingConsumerError";
  }
}

type Environment = Readonly<Record<string, string | undefined>>;
export function configuredOrigin(
  value: string | undefined,
  env: Environment
): string {
  try {
    const url = new URL(value ?? "");
    if (
      url.origin !== value ||
      url.username ||
      url.password ||
      !(
        url.protocol === "https:" ||
        (env.GRIDA_PLATFORM_ALLOW_LOCAL === "1" &&
          env.NODE_ENV !== "production" &&
          url.protocol === "http:" &&
          url.hostname === "127.0.0.1")
      )
    )
      throw new BillingConsumerError();
    return url.origin;
  } catch {
    throw new BillingConsumerError();
  }
}
export type BillingDestination =
  | { section: "billing" | "upgrade" }
  | { section: "purchase"; purchaseId: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function billingDestination(
  organizationSlug: string,
  destination: BillingDestination
): string {
  if (!validOrganizationSlug(organizationSlug))
    throw new BillingConsumerError();
  const base = `/organizations/${organizationSlug}/billing`;
  if (destination.section === "billing") return base;
  if (destination.section === "upgrade") return `${base}/upgrade`;
  if (destination.section === "purchase" && uuid.test(destination.purchaseId))
    return `${base}/purchases/${destination.purchaseId}`;
  throw new BillingConsumerError();
}
export function consoleBillingUrl(
  organizationSlug: string,
  destination: BillingDestination,
  env: Environment = process.env
): string {
  return (
    configuredOrigin(env.GRIDA_PLATFORM_CONSOLE_ORIGIN, env) +
    billingDestination(organizationSlug, destination)
  );
}
export type CachedCredits = Omit<credits.Summary, "organization"> & {
  organization_id: string;
};
type SharedCredits = {
  organization_id: string;
  account_present: true;
  state: "current";
  source: "shared_credit";
  currency: "USD";
  balance_cents: number;
  cache_updated_at: string;
  billing_gate:
    | { allowed: true; reason: null }
    | { allowed: false; reason: "shared_credit_restricted" };
};
export type BillingSummary = {
  organization_id: string;
  plan: "free" | "pro" | "team" | "custom";
  managed_contract: boolean;
  account_present: boolean;
};
export type BillingConsumerConfig = Readonly<{
  origin: string;
  keyId: string;
  token: string;
}>;
export function platformBilling(
  env: Environment = process.env,
  fetcher: typeof fetch = globalThis.fetch
): BillingConsumer {
  const origin = configuredOrigin(env.GRIDA_PLATFORM_BILLING_ORIGIN, env);
  const keyId = env.GRIDA_PLATFORM_SSR_KEY_ID ?? "",
    token = env.GRIDA_PLATFORM_SSR_TOKEN ?? "";
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(keyId) ||
    !/^[A-Za-z0-9_-]{43,256}$/.test(token)
  )
    throw new BillingConsumerError();
  return new BillingConsumer({ origin, keyId, token }, fetcher);
}
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
function timestamp(v: unknown): v is string {
  if (
    typeof v !== "string" ||
    v.length > 64 ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      v
    ) ||
    !Number.isFinite(Date.parse(v))
  )
    return false;
  // Date.parse accepts normalized dates such as February 30.
  const day = v.slice(0, 10);
  return new Date(`${day}T00:00:00Z`).getUTCDate() === Number(day.slice(8));
}
export function cachedCredits(
  value: unknown,
  organizationId: number
): CachedCredits {
  if (
    !record(value) ||
    value.organization_id !== String(organizationId) ||
    typeof value.account_present !== "boolean" ||
    value.source !== "cache" ||
    value.currency !== "USD" ||
    (value.state !== "not_provisioned" &&
      value.state !== "uncached" &&
      value.state !== "cached") ||
    !record(value.billing_gate)
  )
    throw new BillingConsumerError();
  const gate = value.billing_gate;
  if (
    typeof gate.allowed !== "boolean" ||
    (value.state === "not_provisioned"
      ? gate.allowed || gate.reason !== "not_provisioned"
      : gate.allowed
        ? gate.reason !== null
        : gate.reason !== "below_floor" && gate.reason !== "no_balance")
  )
    throw new BillingConsumerError();
  if (value.state === "cached") {
    if (
      !value.account_present ||
      !Number.isSafeInteger(value.balance_cents) ||
      !timestamp(value.cache_updated_at)
    )
      throw new BillingConsumerError();
  } else if (
    value.balance_cents !== null ||
    value.cache_updated_at !== null ||
    (value.state === "uncached" && !value.account_present)
  )
    throw new BillingConsumerError();
  return {
    organization_id: String(organizationId),
    account_present: value.account_present,
    state: value.state,
    source: "cache",
    currency: "USD",
    balance_cents: value.balance_cents as number | null,
    cache_updated_at: value.cache_updated_at as string | null,
    billing_gate: {
      allowed: gate.allowed,
      reason: gate.reason as CachedCredits["billing_gate"]["reason"],
    },
  };
}

function sharedCredits(
  value: Record<string, unknown>,
  organizationId: number
): SharedCredits {
  const { shared_credit, billing_gate, balance_cents, cache_updated_at } =
    value;
  if (
    value.organization_id !== String(organizationId) ||
    value.account_present !== true ||
    value.state !== "current" ||
    value.currency !== "USD" ||
    typeof balance_cents !== "number" ||
    !Number.isSafeInteger(balance_cents) ||
    !timestamp(cache_updated_at) ||
    !record(shared_credit) ||
    !record(billing_gate)
  )
    throw new BillingConsumerError();

  const { restricted, available_mills } = shared_credit;
  const mills =
    typeof available_mills === "string"
      ? /^(0|[1-9]\d{0,19})(?:\.\d{0,29}[1-9])?$/.exec(available_mills)
      : null;
  if (
    !mills ||
    typeof restricted !== "boolean" ||
    // The display projection truncates mills to whole cents.
    BigInt(mills[1]!) / BigInt(10) !== BigInt(balance_cents)
  )
    throw new BillingConsumerError();

  // Exact zero differs from a positive amount that truncates to zero cents.
  const gate: SharedCredits["billing_gate"] =
    !restricted && available_mills !== "0"
      ? { allowed: true, reason: null }
      : { allowed: false, reason: "shared_credit_restricted" };
  if (
    billing_gate.allowed !== gate.allowed ||
    billing_gate.reason !== gate.reason
  )
    throw new BillingConsumerError();

  return {
    organization_id: String(organizationId),
    account_present: true,
    state: "current",
    source: "shared_credit",
    currency: "USD",
    balance_cents,
    cache_updated_at,
    billing_gate: gate,
  };
}

/** Fixed methods only: callers cannot select a host, path, user, or provider. */
export class BillingConsumer {
  constructor(
    private readonly config: BillingConsumerConfig,
    private readonly fetcher: typeof fetch = globalThis.fetch
  ) {}
  private async request(
    organizationId: number,
    bearer: string,
    family: "browser" | "native",
    operation: "credits" | "summary" | "refresh",
    timeoutMs = 5_000
  ): Promise<unknown> {
    if (
      !Number.isSafeInteger(organizationId) ||
      organizationId <= 0 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(bearer) ||
      bearer.length > 16_384 ||
      (family === "native" && operation !== "credits")
    )
      throw new BillingConsumerError();
    return this.workloadJSON(
      `/platform/v1/billing/organizations/${organizationId}/${operation === "refresh" ? "credits/refresh" : operation}`,
      {
        [family === "native"
          ? "X-Grida-Native-Token"
          : "X-Grida-Account-Token"]: bearer,
      },
      operation === "refresh" ? "POST" : "GET",
      operation === "refresh" ? "{}" : undefined,
      timeoutMs
    );
  }
  /** Resolve only the browser-bound opaque switch request; it carries no user authority. */
  async resolveContinuation(continuation: string): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(continuation))
      throw new BillingConsumerError();
    return this.workloadJSON(
      "/platform/v1/continuations/resolve",
      {},
      "POST",
      JSON.stringify({ continuation })
    );
  }
  private async workloadJSON(
    path: string,
    authority: Record<string, string>,
    method: "GET" | "POST",
    body?: string,
    timeoutMs = 5_000
  ): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response | undefined;
    try {
      response = await this.fetcher(`${this.config.origin}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.config.token}`,
          "X-Grida-Workload-Key-ID": this.config.keyId,
          accept: "application/json",
          ...authority,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body }),
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.redirected || response.status !== 200) {
        if (response.status === 401)
          throw new BillingConsumerError("unauthorized");
        if (response.status === 403 || response.status === 404)
          throw new BillingConsumerError("forbidden");
        throw new BillingConsumerError();
      }
      if (
        !/^application\/json(?:;|$)/i.test(
          response.headers.get("content-type") ?? ""
        ) ||
        !response.body
      )
        throw new BillingConsumerError();
      const reader = response.body.getReader();
      let bytes = 0,
        text = "";
      const decoder = new TextDecoder("utf-8", { fatal: true });
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 64 * 1024 || controller.signal.aborted)
            throw new BillingConsumerError();
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
        if (controller.signal.aborted) throw new BillingConsumerError();
        return JSON.parse(text) as unknown;
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    } catch (error) {
      await response?.body?.cancel().catch(() => undefined);
      if (error instanceof BillingConsumerError) throw error;
      throw new BillingConsumerError();
    } finally {
      clearTimeout(timer);
    }
  }
  async credits(
    organizationId: number,
    bearer: string,
    family: "browser" | "native" = "browser"
  ): Promise<CachedCredits | SharedCredits> {
    const value = await this.request(organizationId, bearer, family, "credits");
    return record(value) && value.source === "shared_credit"
      ? sharedCredits(value, organizationId)
      : cachedCredits(value, organizationId);
  }
  async summary(
    organizationId: number,
    bearer: string
  ): Promise<BillingSummary> {
    const value = await this.request(
      organizationId,
      bearer,
      "browser",
      "summary"
    );
    if (
      !record(value) ||
      value.organization_id !== String(organizationId) ||
      !["free", "pro", "team", "custom"].includes(String(value.plan)) ||
      typeof value.managed_contract !== "boolean" ||
      typeof value.account_present !== "boolean" ||
      (value.plan === "custom") !== value.managed_contract
    )
      throw new BillingConsumerError();
    return {
      organization_id: String(organizationId),
      plan: value.plan as BillingSummary["plan"],
      managed_contract: value.managed_contract,
      account_present: value.account_present,
    };
  }
  async refresh(
    organizationId: number,
    bearer: string,
    timeoutMs = 2_000
  ): Promise<void> {
    await this.request(organizationId, bearer, "browser", "refresh", timeoutMs);
  }
}
