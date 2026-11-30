import { afterEach, describe, expect, it, vi } from "vitest";
import { GET, HEAD } from "./route";

afterEach(() => vi.unstubAllEnvs());

function stubPolicy(
  minimum: string | undefined,
  installer: string | undefined
) {
  vi.stubEnv("GRIDA_DESKTOP_MINIMUM_VERSION", minimum);
  vi.stubEnv("GRIDA_DESKTOP_INSTALLER_VERSION", installer);
}

describe("Desktop support policy", () => {
  it("returns the configured patch-aware minimum and separate recovery installer", async () => {
    stubPolicy("0.12.2", "0.12.10");

    const response = GET();
    const head = HEAD();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      minimumVersion: "0.12.2",
      installerVersion: "0.12.10",
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("cache-control")).toBe("no-store");
    expect(head.body).toBeNull();
  });

  it.each([
    [undefined, undefined],
    ["0.12.2", undefined],
    ["0.12.2", "0.12.1"],
    ["0.12.1-rc.0", "0.12.2"],
    ["0.12.1", "0.12.2+build"],
    ["0.12.01", "0.12.2"],
  ])(
    "reports unavailable for invalid policy %s / %s",
    async (minimum, installer) => {
      stubPolicy(minimum, installer);

      const response = GET();
      expect(response.status).toBe(503);
      expect(HEAD().status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({
        error: "desktop_support_policy_unavailable",
      });
    }
  );
});
