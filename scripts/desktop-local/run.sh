#!/usr/bin/env bash
# Run Grida Desktop against local services with one command.
# Starts local Supabase and the editor dev server when they are not already
# running, then launches Desktop with its bundled renderer. The editor server
# started by this script is stopped when Desktop exits.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
editor_port=3000
editor_start_timeout=300
log_dir="${TMPDIR:-/tmp}/grida-desktop-local"
mkdir -p "$log_dir"

step() { printf '\033[1m==> %s\033[0m\n' "$*"; }
fail() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

home=0
case "${1:-}" in
  '') renderer_hot=0 ;;
  agents) exec pnpm --dir desktop dev:acp ;;
  home) renderer_hot=0; home=1 ;;
  hot) renderer_hot=1 ;;
  *) fail 'Usage: just desktop [hot|agents|home]' ;;
esac

# A configured agent worktree gets its own Next server. Without a local
# configuration the existing editor on the standard port can still be used.
if [ "$home" = 1 ] && [ -f editor/.env.local ]; then
  editor_port=3041
  log_dir="$log_dir/home"
  mkdir -p "$log_dir"
fi
editor_url="http://localhost:$editor_port"
editor_account_url="$editor_url/desktop/auth/me"

editor_account_ready() {
  curl --disable --silent --noproxy '*' --max-time "${1:-3}" \
    --header 'Accept: application/json' --write-out '\n%{http_code}' \
    "$editor_account_url" |
    node -e '
      const response = require("node:fs").readFileSync(0, "utf8");
      const separator = response.lastIndexOf("\n");
      if (separator < 0 || response.slice(separator + 1) !== "200") process.exit(1);
      try {
        const { user } = JSON.parse(response.slice(0, separator));
        if (user === null || (typeof user?.id === "string" && user.id.length > 0)) process.exit(0);
      } catch {}
      process.exit(1);
    '
}

# A sibling worktree can use the running editor without copying its secrets.
if [ ! -f editor/.env.local ]; then
  [ "$home" = 1 ] ||
    fail "editor/.env.local is missing. See CONTRIBUTING.md#authenticated-local-development."
elif ! grep -Eq "^NEXT_PUBLIC_GRIDA_USE_INSIDERS_AUTH=['\"]?1['\"]?\s*$" editor/.env.local; then
  printf 'note: NEXT_PUBLIC_GRIDA_USE_INSIDERS_AUTH=1 is not set in editor/.env.local; sign-in uses the configured project.\n'
fi

if [ ! -d node_modules ]; then
  step "Installing dependencies"
  pnpm install
fi

if [ -f editor/.env.local ] && grep -q '127.0.0.1:54321\|localhost:54321' editor/.env.local; then
  if curl -fsS -o /dev/null --max-time 2 http://127.0.0.1:54321/auth/v1/health; then
    step "Local Supabase is running"
  else
    command -v supabase >/dev/null || fail "Local Supabase is not running and the supabase CLI is not installed."
    step "Starting local Supabase"
    supabase start >"$log_dir/supabase.log" 2>&1 ||
      fail "supabase start failed. See $log_dir/supabase.log"
  fi
fi

editor_pid=""
cleanup() {
  if [ -n "$editor_pid" ] && kill -0 -- "-$editor_pid" 2>/dev/null; then
    step "Stopping the editor dev server" 2>/dev/null || true
    kill -- "-$editor_pid" 2>/dev/null || true
    wait "$editor_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if editor_account_ready; then
  step "Editor dev server is already running at $editor_url"
else
  if lsof -nP -iTCP:"$editor_port" -sTCP:LISTEN >/dev/null 2>&1; then
    step "Waiting for the existing editor dev server at $editor_url"
  else
    [ -f editor/.env.local ] ||
      fail "No local editor is running at $editor_url. Start one or configure editor/.env.local as described in CONTRIBUTING.md#authenticated-local-development."
    step "Starting the editor dev server (log: $log_dir/editor.log)"
    # Put pnpm and the Next server in their own group so cleanup reaches both.
    set -m
    PORT="$editor_port" pnpm --filter editor dev </dev/null >"$log_dir/editor.log" 2>&1 &
    editor_pid=$!
    set +m
  fi

  deadline=$((SECONDS + editor_start_timeout))
  while :; do
    if [ -n "$editor_pid" ] && ! kill -0 "$editor_pid" 2>/dev/null; then
      fail "The editor dev server exited. See $log_dir/editor.log"
    fi
    remaining=$((deadline - SECONDS))
    if [ "$remaining" -le 0 ]; then
      if [ -n "$editor_pid" ]; then
        fail "The editor account endpoint did not become ready within ${editor_start_timeout}s. See $log_dir/editor.log"
      fi
      fail "The listener at $editor_url did not serve a ready Desktop account endpoint within ${editor_start_timeout}s. Check the running editor and its Supabase setup."
    fi
    if editor_account_ready "$((remaining < 3 ? remaining : 3))"; then break; fi
    sleep 1
  done
fi

if [ "$home" = 1 ]; then
  step "Preparing Claude and Codex for Desktop"
  pnpm --dir desktop dev:acp --prepare-home
  export GRIDA_DESKTOP_LOCAL_AGENTS=1
  export GRIDA_DESKTOP_HOME_PORT="$editor_port"
fi

step "Building the Desktop renderer and native agent, then starting Grida Desktop"
# Keep stdin open for Forge's restart shortcut.
GRIDA_DESKTOP_RENDERER_HOT="$renderer_hot" pnpm --dir desktop dev
