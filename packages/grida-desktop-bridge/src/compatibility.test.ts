import { describe, expect, it } from "vitest";
import { DesktopCompatibility } from "./compatibility";

describe("Desktop support policy", () => {
  it("keeps the exact minimum and installer versions", () => {
    const policy = { minimumVersion: "0.8.2", installerVersion: "0.8.10" };
    expect(DesktopCompatibility.parseSupportPolicy(policy)).toEqual(policy);
  });

  it.each([
    null,
    {},
    { minimumVersion: "0.8.1" },
    { minimumVersion: "0.8.0-rc.1", installerVersion: "0.8.1" },
    { minimumVersion: "0.8.0", installerVersion: "0.8.1+build" },
    { minimumVersion: "0.8.0\n", installerVersion: "0.8.1" },
    { minimumVersion: "0.8.0", installerVersion: "https://example.com" },
    { minimumVersion: "0.08.0", installerVersion: "0.8.1" },
    { minimumVersion: "0.8.0", installerVersion: "9007199254740992.8.0" },
    { minimumVersion: "0.8.2", installerVersion: "0.8.1" },
  ])("rejects an invalid policy %j", (value) => {
    expect(DesktopCompatibility.parseSupportPolicy(value)).toBeNull();
  });

  it("orders versions by SemVer precedence", () => {
    const versions = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (const [i, current] of versions.entries()) {
      expect(DesktopCompatibility.compare(current, current)).toBe(0);
      for (const newer of versions.slice(i + 1)) {
        expect(DesktopCompatibility.compare(current, newer)).toBe(-1);
        expect(DesktopCompatibility.compare(newer, current)).toBe(1);
      }
    }
    expect(DesktopCompatibility.compare("1.0.0+a", "1.0.0+b")).toBe(0);
    expect(DesktopCompatibility.compare("1.0.0-alpha.01", "1.0.0")).toBeNull();
  });

  it("derives a release tag only from a stable version", () => {
    expect(DesktopCompatibility.releaseUrl("0.7.4")).toBe(
      "https://github.com/gridaco/grida/releases/tag/v0.7.4"
    );
    expect(DesktopCompatibility.releaseUrl("0.7.4-rc.1")).toBeNull();
    expect(DesktopCompatibility.releaseUrl("0.7.4+build")).toBeNull();
    expect(DesktopCompatibility.releaseUrl("0.7.4/../")).toBeNull();
  });
});
