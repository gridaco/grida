/** Shared composer control for account allowances and conversation usage. */

"use client";

import { useMemo } from "react";
import type { AccountQuota } from "@/lib/agent-chat/account-quota";
import { AccountQuotaDisplay } from "@/lib/agent-chat/account-quota-display";
import { Button } from "@app/ui/components/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@app/ui/components/popover";
import {
  ComposerToolbarTooltip,
  composerToolbarButtonClassName,
} from "@/kits/composer";
import { cn } from "@app/ui/lib/utils";
import type { computeContextUsage } from "@/lib/agent-chat/context-usage";

const compact = new Intl.NumberFormat("en-US", { notation: "compact" });
const percent = new Intl.NumberFormat("en-US", {
  style: "percent",
  maximumFractionDigits: 0,
});
const rowPercent = new Intl.NumberFormat("en-US", {
  style: "percent",
  maximumFractionDigits: 1,
});
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

function formatCostUsd(value: number): string {
  if (value > 0 && value < 0.01) return "<$0.01";
  return usd.format(value);
}

const CATEGORIES = [
  { key: "user", label: "User", color: "bg-sky-500" },
  { key: "assistant", label: "Assistant", color: "bg-violet-500" },
  { key: "tools", label: "Tools", color: "bg-muted-foreground/70" },
  { key: "other", label: "Other", color: "bg-muted-foreground/40" },
] as const;

type ContextUsage = Pick<
  ReturnType<typeof computeContextUsage>,
  "usedTokens" | "maxTokens" | "percent" | "breakdown"
> &
  Partial<Pick<ReturnType<typeof computeContextUsage>, "measured">>;

export function ContextMeter({
  usage,
  costUsd,
  quota,
}: {
  usage?: ContextUsage;
  costUsd?: number;
  quota?: AccountQuota;
}) {
  const groups = useMemo(() => AccountQuotaDisplay.groups(quota), [quota]);
  const context = usage?.maxTokens && usage.usedTokens ? usage : undefined;
  if (!context && !groups.length) return null;
  const label = groups.length ? "Account usage" : "Context window";
  const pct = context && percent.format(context.percent);
  // Mirror the first allowance bar until the chat reports context usage.
  const allowance = context
    ? undefined
    : groups
        .flatMap((group) => group.rows)
        .find((row) => row.share !== undefined);
  const ratio = context?.percent ?? (allowance?.share ?? 0) / 100;
  const description = context
    ? `Context: ${pct} used`
    : allowance && `${allowance.label} · ${allowance.value}`;
  return (
    <Popover>
      <ComposerToolbarTooltip
        label={
          pct
            ? `${label} · ${pct} ${groups.length ? "context " : ""}used`
            : (description ?? label)
        }
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className={cn(
              composerToolbarButtonClassName,
              "w-7 text-muted-foreground"
            )}
            aria-label={groups.length ? label : description}
            aria-description={groups.length ? description : undefined}
          >
            <Ring ratio={ratio} />
          </Button>
        </PopoverTrigger>
      </ComposerToolbarTooltip>

      <PopoverContent
        aria-label={label}
        align="start"
        side="top"
        collisionPadding={8}
        className="max-h-[min(80vh,var(--radix-popover-content-available-height))] w-72 max-w-[calc(100vw-1rem)] divide-y overflow-y-auto overscroll-contain rounded-xl p-0"
      >
        {groups.map((group) => (
          <section
            key={group.key}
            className="space-y-2.5 p-3 text-xs wrap-anywhere"
          >
            {group.heading && <h3 className="font-medium">{group.heading}</h3>}
            <dl className="space-y-3">
              {group.rows.map((row) => (
                <div
                  key={row.key}
                  className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1"
                >
                  <dt
                    className={
                      group.heading ? "text-muted-foreground" : "font-medium"
                    }
                  >
                    {row.label}
                  </dt>
                  <dd className="font-medium tabular-nums">{row.value}</dd>
                  {row.share !== undefined && (
                    <dd
                      aria-hidden
                      className="h-1.5 w-full overflow-hidden rounded-full bg-muted-foreground/15"
                    >
                      <div
                        className="h-full rounded-full bg-foreground/75"
                        style={{ width: `${row.share}%` }}
                      />
                    </dd>
                  )}
                  {row.detail && (
                    <dd className="text-[11px] text-muted-foreground tabular-nums">
                      {row.detail}
                    </dd>
                  )}
                  {row.reset && (
                    <dd className="text-[11px] text-muted-foreground">
                      {row.reset}
                    </dd>
                  )}
                </div>
              ))}
            </dl>
          </section>
        ))}
        {context && <ContextDetails usage={context} costUsd={costUsd} />}
      </PopoverContent>
    </Popover>
  );
}

function ContextDetails({
  usage,
  costUsd,
}: {
  usage: ContextUsage;
  costUsd?: number;
}) {
  const { usedTokens, maxTokens, percent: ratio, breakdown } = usage;
  // Experience contract: an estimate is labeled as one.
  const source = usage.measured ? "Reported by provider" : "Estimated";

  const pct = percent.format(ratio);
  const rows = [
    ...CATEGORIES.map((c) => ({
      key: c.key as string,
      label: c.label,
      color: c.color,
      tokens: breakdown[c.key],
    })),
    {
      key: "free",
      label: "Free space",
      color: "bg-muted-foreground/15",
      tokens: Math.max(0, maxTokens - usedTokens),
    },
  ];

  return (
    <section>
      <div className="space-y-2 p-3">
        <div className="flex flex-wrap items-center justify-between gap-x-1 text-xs">
          <span className="font-medium">
            Context · {pct}{" "}
            <span className="font-normal text-muted-foreground">
              · {source}
            </span>
          </span>
          <span className="font-mono text-muted-foreground">
            {compact.format(usedTokens)} / {compact.format(maxTokens)}
          </span>
        </div>
        <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted-foreground/15">
          {CATEGORIES.map((c) =>
            breakdown[c.key] > 0 ? (
              <div
                key={c.key}
                className={c.color}
                style={{ width: `${(breakdown[c.key] / maxTokens) * 100}%` }}
              />
            ) : null
          )}
        </div>
      </div>

      <div className="space-y-1 border-t p-3">
        <div className="text-[11px] font-medium text-muted-foreground">
          Estimated breakdown
        </div>
        {rows.map((r) => (
          <div key={r.key} className="flex items-center gap-2 text-[11px]">
            <span
              className={cn("size-2 shrink-0 rounded-[2px]", r.color)}
              aria-hidden
            />
            <span className="flex-1 text-muted-foreground">{r.label}</span>
            <span className="w-12 text-right font-mono tabular-nums text-muted-foreground">
              {compact.format(r.tokens)}
            </span>
            <span className="w-12 text-right font-mono tabular-nums">
              {rowPercent.format(r.tokens / maxTokens)}
            </span>
          </div>
        ))}
      </div>
      {typeof costUsd === "number" && costUsd > 0 ? (
        <div className="flex items-center justify-between border-t px-3 py-2 text-xs">
          <span className="text-muted-foreground">Estimated base cost</span>
          <span className="font-mono tabular-nums">
            {formatCostUsd(costUsd)}
          </span>
        </div>
      ) : null}
    </section>
  );
}

function Ring({ ratio }: { ratio: number }) {
  const clamped = Math.min(1, Math.max(0, ratio));
  const r = 9;
  const circumference = 2 * Math.PI * r;
  return (
    <svg
      aria-hidden
      width="16"
      height="16"
      viewBox="0 0 24 24"
      style={{ color: "currentColor" }}
    >
      <circle
        cx="12"
        cy="12"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        opacity={0.2}
      />
      <circle
        cx="12"
        cy="12"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeDasharray={`${circumference} ${circumference}`}
        strokeDashoffset={circumference * (1 - clamped)}
        strokeLinecap={clamped > 0 ? "round" : "butt"}
        style={{ transformOrigin: "center", transform: "rotate(-90deg)" }}
      />
    </svg>
  );
}
