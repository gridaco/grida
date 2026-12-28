import type { AccountQuota } from "./account-quota";

/** Account balances and spending caps are independent, even in the same pool. */
export namespace AccountQuotaDisplay {
  type Meter = AccountQuota["pools"][number]["meters"][number];

  const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
  const percent = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
  const currencies = new Set(Intl.supportedValuesOf("currency"));
  const reset = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  function amount(value: number, unit?: string, limit?: number) {
    if (unit?.toLowerCase() === "credits") {
      // Keep a small positive balance distinct from an exhausted one.
      const whole = Math.round(value);
      const belowOne = value > 0 && value < 1;
      const text = belowOne ? "<1" : number.format(whole);
      if (limit !== undefined) {
        // Rounding up must not make a partially used allowance look full.
        return !belowOne && value < limit && whole >= limit ? "<" + text : text;
      }
      return text + (belowOne || whole === 1 ? " credit" : " credits");
    }
    const money = unit && currencies.has(unit);
    const format = money
      ? new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: unit,
          maximumFractionDigits: 4,
        })
      : number;
    const text =
      value > 0 && value < 0.0001
        ? "<" + format.format(0.0001)
        : format.format(value);
    if (limit !== undefined || !unit || money) return text;
    return text + " " + unit;
  }

  // Calendar months and minutes use the same ISO designator.
  function windowLabel(window?: string) {
    if (!window) return;
    if (window === "P7D" || window === "P1W") return "Weekly limit";
    if (window === "P1M") return "Monthly limit";
    const parts = /^P(T?)(\d+)([WDHMS])$/.exec(window);
    if (!parts) return;
    const [, time, count, unit] = parts;
    const label = time
      ? { H: "hour", M: "minute", S: "second" }[unit]
      : { W: "week", D: "day", M: "month" }[unit];
    return label && count + "-" + label + " limit";
  }

  function percentLeft(value: number) {
    if (value > 0 && value < 0.1) return "<0.1% left";
    if (value > 99.9 && value < 100) return ">99.9% left";
    return percent.format(value) + "% left";
  }

  function row(meter: Meter) {
    const { used, remaining, limit, usedPercent, unit, resetsAt } = meter;
    const left =
      remaining ??
      (limit !== undefined && used !== undefined
        ? Math.max(0, limit - used)
        : undefined);
    const ratio =
      usedPercent !== undefined
        ? 100 - usedPercent
        : left !== undefined && limit !== undefined && limit > 0
          ? (left / limit) * 100
          : undefined;
    const share =
      ratio === undefined ? undefined : Math.max(0, Math.min(100, ratio));
    const balance =
      remaining !== undefined && limit === undefined && share === undefined;
    const label =
      meter.label ||
      windowLabel(meter.window) ||
      (balance
        ? "Balance"
        : used !== undefined && limit === undefined
          ? "Usage"
          : "Limit");
    let detail: string | undefined;
    if (left !== undefined) {
      if (limit !== undefined) {
        detail = amount(left, unit, limit) + " of " + amount(limit, unit);
      } else detail = amount(left, unit) + (balance ? "" : " remaining");
    } else if (used !== undefined) detail = amount(used, unit) + " used";
    else if (limit !== undefined)
      detail = amount(limit, unit) + (share !== undefined ? " limit" : "");
    const date =
      resetsAt === undefined ? undefined : "Resets " + reset.format(resetsAt);
    const value = share === undefined ? detail : percentLeft(share);
    if (!value && !date) return;
    return {
      key: meter.meterId,
      label,
      share,
      value: value ?? date,
      detail: share !== undefined ? detail : undefined,
      reset: value ? date : undefined,
    };
  }

  export function groups(quota?: AccountQuota) {
    return (quota?.pools ?? []).flatMap((pool) => {
      const rows = pool.meters.map(row).filter((r) => r !== undefined);
      if (!rows.length) return [];
      let heading = pool.label;
      const only = rows[0];
      if (heading && rows.length === 1) {
        // "Opus weekly" already identifies its single "Weekly limit" row.
        const period = only.label.toLowerCase().replace(/ limit$/, "");
        const name = heading.toLowerCase();
        if (name === only.label.toLowerCase() || name.endsWith(" " + period)) {
          only.label = heading;
          heading = undefined;
        }
      }
      return [{ key: pool.poolId, heading, rows }];
    });
  }
}
