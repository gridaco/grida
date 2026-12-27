#!/bin/sh
# The bucket behind https://assets.grida.co, as commands. Safe to run again.
# Sign in with `tigris login` and `tigris organizations select grida` first, and add this DNS record (DNS only, no proxy):
#   assets.grida.co  CNAME  grida-assets.t3.tigrisbucket.io
set -eu
BUCKET="${GRIDA_ASSETS_BUCKET:-grida-assets}"

tigris credentials test
tigris buckets get "$BUCKET" >/dev/null 2>&1 ||
  tigris buckets create "$BUCKET" --public --locations global

tigris buckets set "$BUCKET" --access public --disable-directory-listing true
# Every address holds one file forever, and a deleted file can be brought back for 90 days.
tigris buckets set "$BUCKET" --cache-control "public, max-age=31536000, immutable"
tigris buckets set "$BUCKET" --soft-delete enable --retention-days 90
tigris buckets set-cors "$BUCKET" --override --origins '*' --methods GET,HEAD \
  --expose-headers ETag,Content-Length,Content-Range,Accept-Ranges
tigris buckets set "$BUCKET" --custom-domain assets.grida.co
tigris buckets get "$BUCKET"
