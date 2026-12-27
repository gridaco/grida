import manifest from "./assets.json";

/**
 * The site's large files, by a name that stays the same when the file changes.
 *
 * `assets.json` says which file each name means today, and is written by
 * `scripts/assets/cli.mjs`. See `scripts/assets/README.md`.
 */
export namespace SiteAssets {
  export type Name = keyof typeof manifest;

  export function url(name: Name): string {
    return manifest[name].url;
  }
}
