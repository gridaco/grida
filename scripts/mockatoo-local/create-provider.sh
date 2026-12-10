#!/bin/sh
# Register Mockatoo's hosted mock Google as a custom OIDC provider on the local
# Supabase stack. Local development and tests only. `supabase db reset` deletes
# the provider, so run this again after a reset. The client id/secret are
# Mockatoo's public shared test client, not secrets.
set -eu

eval "$(supabase status -o env)"

body="$(mktemp)"
trap 'rm -f "$body"' EXIT

status="$(
  curl -sS -o "$body" -w '%{http_code}' \
    -X POST "$API_URL/auth/v1/admin/custom-providers" \
    -H "apikey: $SECRET_KEY" \
    -H "Authorization: Bearer $SECRET_KEY" \
    -H "Content-Type: application/json" \
    -d '{"identifier":"custom:mockatoo-google","name":"Mockatoo (Google)","provider_type":"oidc","client_id":"mockatoo","client_secret":"mockatoo-secret","issuer":"https://app.mockatoo.globalunderdog.com/google","scopes":["openid","email","profile"]}'
)"

case "$status" in
  200 | 201)
    echo "created custom:mockatoo-google"
    ;;
  400)
    if grep -q '"error_code":"conflict"' "$body"; then
      echo "custom:mockatoo-google already exists"
    else
      cat "$body" >&2
      exit 1
    fi
    ;;
  *)
    cat "$body" >&2
    exit 1
    ;;
esac
