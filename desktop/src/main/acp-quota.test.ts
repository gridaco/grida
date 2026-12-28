import { describe, it, expect } from "vitest";
import { AcpQuota } from "./acp-quota";

describe("Account usage snapshots", () => {
  it("keeps explicit zeroes and fractional values but drops malformed and unrelated fields", () => {
    const result = AcpQuota.snapshot({
      pools: [
        {
          poolId: "p",
          label: "Plan",
          url: "https://example.org",
          description: "private",
          _meta: { secret: true },
          meters: [
            {
              meterId: "zero",
              remaining: 0,
              unit: "credits",
              _meta: { secret: true },
            },
            {
              meterId: "fraction",
              used: 2.5,
              limit: 10,
              unit: "USD",
              usedPercent: 25.5,
              resetsAt: "n/a",
            },
            { meterId: "over", usedPercent: 105 },
            { meterId: "zero", remaining: 999 },
            { meterId: "bad", used: -1, limit: NaN, remaining: Infinity },
            { meterId: "\n", remaining: 10 },
            { meterId: "unmeasured", label: "nothing" },
          ],
        },
        { poolId: "p", meters: [{ meterId: "bad", used: 7 }] },
        {
          poolId: "unknown",
          state: "not-understood",
          meters: [{ meterId: "bad", used: 9 }],
        },
      ],
    });
    expect(result.pools).toEqual([
      {
        poolId: "p",
        label: "Plan",
        meters: [
          { meterId: "zero", remaining: 0, unit: "credits" },
          {
            meterId: "fraction",
            used: 2.5,
            limit: 10,
            unit: "USD",
            usedPercent: 25.5,
          },
          { meterId: "over", usedPercent: 105 },
        ],
      },
    ]);
  });

  it("ignores elapsed reset windows without inferring a fresh allowance", () => {
    const snapshot = AcpQuota.snapshot({
      pools: [
        {
          poolId: "plan",
          meters: [
            { meterId: "a", usedPercent: 12, resetsAt: "2030-03-01T12:00:00Z" },
            { meterId: "b", resetsAt: "2030-03-08T12:00:00Z" },
          ],
        },
      ],
    });
    expect(
      AcpQuota.current(snapshot, Date.parse("2030-03-01T12:00:00Z"))?.pools[0]
        .meters
    ).toEqual([{ meterId: "b", resetsAt: Date.parse("2030-03-08T12:00:00Z") }]);
    expect(
      AcpQuota.current(snapshot, Date.parse("2030-03-08T12:00:00Z"))
    ).toBeUndefined();
  });
});
