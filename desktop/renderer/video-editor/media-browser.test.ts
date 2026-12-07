import { describe, expect, it } from "vitest";
import type { MediaItem } from "@nothing-sdk/n4-editor/types";
import { MediaBrowser } from "./media-browser";

function media(
  source: string,
  kind: MediaItem["kind"],
  name = source.split("/").at(-1)!
) {
  return { source, name, kind, sound: false };
}

const composition = media("sequence", "composition", "Sequence.1");
const movie = media("take.final.mp4", "movie", "take.final.MP4");
const inventory = [
  media("assets/wave.wav", "sound"),
  media("assets/plates/sky.png", "image"),
  media("assets-extra/a.mp4", "movie"),
  composition,
  media("sequence/shot.nothing", "artwork"),
  media("main.nothing", "artwork"),
  movie,
];

function openMedia() {
  const browser = new MediaBrowser();
  browser.update(inventory);
  return browser;
}

describe("Media browser navigation", () => {
  it("projects real folders and a single browsable composition card", () => {
    const browser = openMedia();
    expect(
      browser.view.folders.map(({ source, count }) => [source, count])
    ).toEqual([
      ["assets", 2],
      ["assets-extra", 1],
    ]);
    expect(
      browser.view.groups.map(({ label, assets }) => [
        label,
        assets.map((asset) => asset.label),
      ])
    ).toEqual([
      ["Compositions", ["Sequence.1"]],
      ["Artwork", ["main"]],
      ["Movies", ["take.final"]],
    ]);
    expect(browser.view.groups[0].assets[0].browsable).toBe(true);
    expect(browser.context("take.final.mp4")?.targets[0].item.source).toBe(
      "take.final.mp4"
    );
    expect(browser.context("assets/plates/sky.png")).toBeUndefined();
  });

  it("navigates by directory and reselects the card when returning", () => {
    const browser = openMedia();
    browser.select(movie.source);
    expect(browser.enter("assets/plates")).toBe(false);
    expect(browser.enter("assets")).toBe(true);
    expect(browser.selection.paths.size).toBe(0);
    expect(browser.view.path).toBe("assets");
    expect(browser.view.folders.map(({ source }) => source)).toEqual([
      "assets/plates",
    ]);
    expect(browser.enter("assets/plates")).toBe(true);
    expect(browser.up()).toBe("assets/plates");
    expect([...browser.selection.paths]).toEqual(["assets/plates"]);
    expect(browser.up()).toBe("assets");
    expect([...browser.selection.paths]).toEqual(["assets"]);
    expect(browser.up()).toBeUndefined();
  });

  it("recovers to the nearest existing folder when its contents disappear", () => {
    const browser = openMedia();
    browser.enter("assets");
    browser.enter("assets/plates");
    browser.select("assets/plates/sky.png");
    browser.update(
      inventory.filter(({ source }) => source !== "assets/plates/sky.png")
    );

    expect(browser.view.path).toBe("assets");
    expect(browser.selection.paths.size).toBe(0);
    expect(browser.context("assets/plates/sky.png")).toBeUndefined();
  });

  it("keeps visible selections through refreshes and supports poster invalidation", () => {
    const browser = openMedia();
    browser.select("assets");
    browser.select(movie.source, { metaKey: true });
    expect(browser.update(inventory.map((item) => ({ ...item })))).toBe(false);
    expect(browser.update(inventory, true)).toBe(true);
    expect([...browser.selection.paths]).toEqual(["assets", movie.source]);
    browser.update(inventory.filter((item) => item !== movie));
    expect([...browser.selection.paths]).toEqual(["assets"]);
  });
});

describe("Media browser action targets", () => {
  it("targets the current folder from the background and preserves card selection", () => {
    const browser = openMedia();
    expect(browser.context(undefined)?.targets).toEqual([
      { item: { kind: "folder", source: "", name: "Project folder" } },
    ]);
    browser.enter("assets");
    browser.select("assets/wave.wav");
    expect(
      browser.context(undefined, { source: "assets/wave.wav", frame: 12 })
    ).toEqual({
      selectionChanged: false,
      targets: [{ item: { kind: "folder", source: "assets", name: "assets" } }],
    });
    expect([...browser.selection.paths]).toEqual(["assets/wave.wav"]);
  });

  it("extends ranges in card order across folder and asset groups", () => {
    const browser = openMedia();
    browser.select("assets-extra");
    browser.select("main.nothing", { shiftKey: true });

    expect([...browser.selection.paths]).toEqual([
      "assets-extra",
      "sequence",
      "main.nothing",
    ]);
  });

  it("targets the visible selection in display order with only the shown skim frame", () => {
    const browser = openMedia();
    browser.select(movie.source);
    browser.select("assets", { metaKey: true });
    const action = browser.context("assets", {
      source: movie.source,
      frame: 0,
    });

    expect(action?.selectionChanged).toBe(false);
    expect(
      action?.targets.map(({ item, sourceFrame }) => [item.source, sourceFrame])
    ).toEqual([
      ["assets", undefined],
      [movie.source, 0],
    ]);
    const other = browser.context(composition.source);
    expect(other?.selectionChanged).toBe(true);
    expect(other?.targets.map(({ item }) => item.source)).toEqual([
      composition.source,
    ]);
  });

  it("uses all selected workspace references and places only the dragged asset on the timeline", () => {
    const browser = openMedia();
    browser.select(movie.source);
    browser.select("assets", { metaKey: true });
    browser.select(composition.source, { metaKey: true });

    const payload = browser.drag(composition.source);
    expect(payload?.references).toEqual([
      { path: "assets", kind: "folder" },
      { path: composition.source, kind: "folder" },
      { path: movie.source, kind: "file" },
    ]);
    expect(payload?.placement).toBe(composition);
    expect(browser.drag("assets")?.placement).toBeUndefined();
    expect(browser.drag("assets/plates/sky.png")).toBeUndefined();

    expect(browser.drag("assets-extra")?.references).toEqual([
      { path: "assets-extra", kind: "folder" },
    ]);
    expect(payload?.references).toHaveLength(3);
  });
});
