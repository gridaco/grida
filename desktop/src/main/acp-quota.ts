import type { QuotaStatusResponse } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AccountQuota } from "../acp-contract";

/** The renderer only needs labels and measurements. Account metadata,
 * descriptions and provider URLs stay out of chat state and history. */
export namespace AcpQuota {
  function text(value: unknown, length = 128) {
    if (
      typeof value === "string" &&
      value.length <= length &&
      !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)
    )
      return value.trim() || undefined;
  }

  function amount(value: unknown) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : undefined;
  }

  function reset(value: unknown) {
    if (
      typeof value !== "string" ||
      value.length > 48 ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(
        value
      )
    )
      return;
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }

  export function snapshot(result: QuotaStatusResponse): AccountQuota {
    const pools: AccountQuota["pools"] = [];
    if (!Array.isArray(result?.pools)) return { pools };
    for (const pool of result.pools.slice(0, 32)) {
      const poolId = text(pool?.poolId, 256);
      if (
        !poolId ||
        pools.some((p) => p.poolId === poolId) ||
        !Array.isArray(pool.meters) ||
        (pool.state != null &&
          pool.state !== "available" &&
          pool.state !== "exhausted")
      )
        continue;
      const meters: AccountQuota["pools"][number]["meters"] = [];
      for (const meter of pool.meters.slice(0, 16)) {
        const meterId = text(meter?.meterId, 256);
        if (!meterId || meters.some((m) => m.meterId === meterId)) continue;
        const usedPercent = amount(meter.usedPercent);
        const remaining = amount(meter.remaining);
        const used = amount(meter.used);
        const limit = amount(meter.limit);
        const resetsAt = reset(meter.resetsAt);
        if (
          usedPercent === undefined &&
          remaining === undefined &&
          used === undefined &&
          limit === undefined &&
          resetsAt === undefined
        )
          continue;
        meters.push({
          meterId,
          label: text(meter.label),
          window: text(meter.window, 32),
          unit: text(meter.unit, 32),
          remaining,
          usedPercent,
          used,
          limit,
          resetsAt,
        });
      }
      if (meters.length)
        pools.push({ poolId, label: text(pool.label), meters });
    }
    return { pools };
  }

  /** An elapsed window says nothing about what is left in its successor. */
  export function current(
    snapshot: AccountQuota,
    now: number
  ): AccountQuota | undefined {
    const pools = snapshot.pools
      .map((pool) => ({
        ...pool,
        meters: pool.meters.filter(
          (m) => m.resetsAt === undefined || m.resetsAt > now
        ),
      }))
      .filter((pool) => pool.meters.length);
    if (pools.length) return { pools };
  }
}
