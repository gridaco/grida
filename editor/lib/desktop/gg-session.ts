// GRIDA-SEC-006 — see /SECURITY.md
// GRIDA-GG: desktop — see docs/wg/platform/hosted-ai.md
/**
 * Grida Cloud session — the renderer-side token lifecycle owner.
 *
 * The Electron cookie session is the only durable credential
 * (GRIDA-SEC-005). This module turns it into hosted-AI access: it mints
 * the short-lived scoped token from the same-origin
 * `POST /desktop/auth/token` route and PUSHES it to the sidecar daemon
 * (`bridge.gg.set_session`), keeping only `{expires_at, organization}`
 * renderer-side — the token itself is never retained here after the push.
 * The bundled renderer delegates both mint and delivery to Main.
 *
 * Contract for callers: `ensureFresh()` before anything that may use the
 * hosted provider (the agent transport pre-send hook, the playgrounds'
 * generate). It is SINGLE-FLIGHT and, while the renderer cache is fresh,
 * confirms the daemon still holds its memory-only session before returning.
 * It **never throws** — hosted AI degrading must never break a BYOK run.
 * Sign-out paths call `clear()`.
 */
import { getDesktopBridge } from "@/lib/desktop/bridge";
import type { DesktopGatewayMediaState } from "@grida/desktop-bridge";

export type GridaGatewaySessionState =
  | { kind: "unsupported" } // no bridge.gg (web, or an older binary)
  | DesktopGatewayMediaState;

/** Re-mint when less than this remains — well inside the 15-min token. */
const REFRESH_SLACK_MS = 5 * 60_000;

let cached: GridaGatewaySessionState | null = null;
let inflight: Promise<GridaGatewaySessionState> | null = null;
/**
 * Bumped by every `clear()` (sign-out). An in-flight `mintAndPush` captures
 * the value at start and refuses to push / go `active` if it changed — so a
 * mint that resolves AFTER sign-out can't resurrect the session.
 */
let epoch = 0;

function ggBridge() {
  return getDesktopBridge()?.gg ?? null;
}

export function isSupported(): boolean {
  return ggBridge() !== null;
}

/** Synchronous cached state for UI affordances (never triggers IO). */
export function peek(): GridaGatewaySessionState {
  if (cached) return cached;
  return isSupported() ? { kind: "signed_out" } : { kind: "unsupported" };
}

export async function ensureFresh(): Promise<GridaGatewaySessionState> {
  const bridge = ggBridge();
  if (!bridge) return setCached({ kind: "unsupported" });
  inflight ??= ensureFreshWithBridge(bridge).finally(() => {
    inflight = null;
  });
  return inflight;
}

async function ensureFreshWithBridge(
  bridge: NonNullable<ReturnType<typeof ggBridge>>
): Promise<GridaGatewaySessionState> {
  const rendererSession = cached;
  if (
    rendererSession?.kind === "active" &&
    rendererSession.expires_at - Date.now() > REFRESH_SLACK_MS
  ) {
    let daemonActive = false;
    try {
      daemonActive = (await bridge.status()).active;
    } catch {
      // A failed liveness check cannot prove that the memory-only token
      // survived. Re-seeding is safe and preserves ensureFresh's never-throws
      // contract.
    }

    // `clear()` may win while the status request is in flight. Never re-mint
    // across that sign-out boundary. A null cache means forceRefresh() won and
    // deliberately requested a fresh mint through this same single-flight.
    if (cached !== rendererSession) {
      if (cached !== null) return cached;
    } else if (daemonActive) {
      return rendererSession;
    }
    cached = null;
  }

  return mintAndPush(bridge);
}

/** Drop the cache and re-mint (e.g. after a `gg_token_expired` error). */
export async function forceRefresh(): Promise<GridaGatewaySessionState> {
  cached = null;
  return ensureFresh();
}

/** Best-effort daemon clear + cache drop. Called on sign-out; never throws. */
export async function clear(): Promise<void> {
  epoch++; // invalidate any in-flight mint — sign-out wins the race
  cached = isSupported() ? { kind: "signed_out" } : { kind: "unsupported" };
  try {
    await ggBridge()?.clear_session();
  } catch {
    // The daemon may be restarting — its in-memory store is gone anyway.
  }
}

async function mintAndPush(
  bridge: NonNullable<ReturnType<typeof ggBridge>>
): Promise<GridaGatewaySessionState> {
  const startedAt = epoch;
  try {
    if (bridge.ensure_session) {
      const result = await bridge.ensure_session();
      return epoch === startedAt
        ? setCached(result)
        : (cached ?? { kind: "signed_out" });
    }
    if (!bridge.set_session) return setCached({ kind: "unsupported" });
    const res = await fetch("/desktop/auth/token", { method: "POST" });
    if (res.status === 401) {
      await clear();
      return setCached({ kind: "signed_out" });
    }
    if (res.status === 409) {
      await clear();
      return setCached({ kind: "no_organization" });
    }
    if (!res.ok) return setCached({ kind: "error" });
    const data = (await res.json()) as {
      token: string;
      expires_at: string;
      organization: { id: number; name: string };
    };
    // A sign-out landed while we were minting: drop this token rather than
    // pushing it and flipping the session back to `active` after logout.
    if (epoch !== startedAt) return cached ?? { kind: "signed_out" };
    const expires_at = Date.parse(data.expires_at);
    await bridge.set_session({
      access_token: data.token,
      expires_at,
      organization: data.organization,
    });
    return setCached({
      kind: "active",
      expires_at,
      organization: data.organization,
    });
  } catch {
    return setCached({ kind: "error" });
  }
}

function setCached(state: GridaGatewaySessionState): GridaGatewaySessionState {
  cached = state;
  return state;
}

/**
 * GRIDA-GG: error detection. Typed errors cross Electron's contextBridge,
 * which strips custom props; the literal code leads the message, so
 * detection is by substring.
 */
export function isGgTokenExpired(err: unknown): boolean {
  const text =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : JSON.stringify(err ?? "");
  return text.includes("gg_token_expired");
}

/** Test-only: reset module singletons between cases. */
export function __unsafe_reset_for_tests(): void {
  cached = null;
  inflight = null;
}
