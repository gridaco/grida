import { expect, it } from "vitest";
import type { AccountQuota } from "./account-quota";
import { AccountQuotaDisplay } from "./account-quota-display";

type Meter = AccountQuota["pools"][number]["meters"][number];

function row(meter: Omit<Meter, "meterId">) {
  return AccountQuotaDisplay.groups({
    pools: [{ poolId: "private", meters: [{ meterId: "private", ...meter }] }],
  })[0]?.rows[0];
}

it("keeps unknown usage distinct from an exhausted allowance", () => {
  expect(row({})).toBeUndefined();
  expect(row({ remaining: 0, unit: "credits" })).toMatchObject({
    label: "Balance",
    value: "0 credits",
    share: undefined,
  });
  expect(row({ remaining: 0.125, unit: "credits" }).value).toBe("<1 credit");
  expect(row({ remaining: 19452.6745, unit: "credits" }).value).toBe(
    "19,453 credits"
  );
  expect(row({ limit: 10, unit: "USD" })).toMatchObject({
    value: "$10.00",
    share: undefined,
  });
  expect(row({ used: 4, unit: "requests" })).toMatchObject({
    value: "4 requests used",
    share: undefined,
  });
  expect(row({ used: 0, limit: 0 })).toMatchObject({
    value: "0 of 0",
    share: undefined,
  });
});

it("uses reported values, deriving headroom only from known quantities", () => {
  expect(row({ used: 12.4, limit: 50, unit: "USD" })).toMatchObject({
    value: "75.2% left",
    detail: "$37.60 of $50.00",
  });
  expect(row({ used: 6, limit: 5, unit: "credits" })).toMatchObject({
    value: "0% left",
    detail: "0 of 5 credits",
  });
  expect(
    row({ limit: 2, remaining: 1.5, usedPercent: 30, unit: "credits" })
  ).toMatchObject({ value: "70% left", detail: "<2 of 2 credits" });
  expect(row({ usedPercent: 99.99 }).value).toBe("<0.1% left");
  expect(row({ usedPercent: 0.01 }).value).toBe(">99.9% left");
  expect(row({ usedPercent: 0 }).value).toBe("100% left");
});

it("formats uppercase ISO currency codes without guessing the unit", () => {
  expect(row({ remaining: 12.4, unit: "EUR" }).value).toBe("€12.40");
  expect(row({ remaining: 1200, unit: "JPY" }).value).toBe("¥1,200");
  expect(row({ remaining: 0.00001, unit: "USD" }).value).toBe("<$0.0001");
  expect(row({ remaining: 1, unit: "credits" }).value).toBe("1 credit");
  expect(row({ remaining: 12.4, unit: "usd" }).value).toBe("12.4 usd");
  expect(row({ remaining: 42 }).value).toBe("42");
});

it("uses the supplied label or a readable time window and keeps IDs out of labels", () => {
  expect(row({ window: "PT5H", usedPercent: 1 }).label).toBe("5-hour limit");
  expect(row({ window: "P1M", usedPercent: 1 }).label).toBe("Monthly limit");
  expect(row({ window: "PT1M", usedPercent: 1 }).label).toBe("1-minute limit");
  expect(
    row({ window: "P7D", usedPercent: 1, label: "Team usage" }).label
  ).toBe("Team usage");
  expect(row({ window: "?", usedPercent: 1 }).label).toBe("Limit");
});
