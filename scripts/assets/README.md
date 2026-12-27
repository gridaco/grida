# Site assets

Large files for the website (films, mostly) live in a public Tigris bucket and
load from `https://assets.grida.co`. Git keeps the list of them, not the bytes.

For whoever replaces a film on the site. Everyone else can ignore this: the
addresses are public, so a fresh checkout shows the same films with nothing to
download and no key.

- [`editor/www/assets.json`](../../editor/www/assets.json) says which file each
  name means, with its hash and size. Reverting a commit brings the old file
  back, because hosted files are never replaced.
- [`editor/www/assets.ts`](../../editor/www/assets.ts) is how a page asks for
  one: `SiteAssets.url("home/reel")`. An unknown name fails the type check.
- [`setup.sh`](./setup.sh) is the bucket's whole configuration. Change it here
  and run it again; do not change the bucket in the dashboard.

## Add or replace a file

Uploads happen on the machine where the film was made, never in CI. It needs the
[Tigris CLI](https://www.tigrisdata.com/docs/cli/), signed in with `tigris login`.

```sh
node scripts/assets/cli.mjs push home/reel path/to/reel.mp4
```

The file is uploaded, downloaded again from its public address and compared. Only
then is `assets.json` changed. Commit that change.

An address holds the month the file was added, the name, and the start of the
file's hash: `www/2026-12/home/reel.a1b2c3d4e5f6.mp4`. The month never changes,
even when the page is redone. Everything for the website sits under `www/`, so
other uses of the bucket can have a folder of their own.

What stays in Git, in `editor/public`: data that code and tests read (JSON),
icons and logos, and what the first screen needs at once. Pictures and films that
are made again as a whole belong here. Files already in `editor/public` before
2026-12 stay where they are.

Everything uploaded is public at once, before the commit that uses it.

## Before a file is hosted

A name can also point at a file in `editor/public`, as `/www/...`. The site then
serves it itself, and a test fails if the file is missing from the commit.
`push` without arguments uploads all of these, updates the list, and moves the
local copies to `.artifacts/assets` so that they are not committed.

## Check

```sh
node scripts/assets/cli.mjs check   # downloads every hosted file and compares it
node --test scripts/assets/site-assets.test.mjs
```

## First-time setup

1. `tigris login`, then `tigris organizations select grida`
2. Add the DNS record named at the top of `setup.sh`.
3. `scripts/assets/setup.sh`
4. `node scripts/assets/cli.mjs push`, then commit `assets.json`.

## Not decided yet

Who removes files that no page uses any more, and when. Until then nothing is
deleted: storage costs about $0.02 per GB a month, and old commits keep working.

A deleted file can be restored for 90 days. After that only the copy on the
machine that made it is left, so keep the film projects themselves elsewhere.
