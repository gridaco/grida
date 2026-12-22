#!/usr/bin/env bash
set -euo pipefail

# Both workflows make a native package per runner. Exercise that exact
# package through the confined workspace command path before accepting it.
cd "$(dirname "$0")/../../desktop"
target=$(node -p 'process.platform + "-" + process.arch')
case "$target" in
  linux-*)
    # Match rust.yml on ephemeral runners. Local Linux runs need bwrap
    # and unprivileged namespaces already available.
    if [[ "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]; then
      sudo apt-get -o Acquire::Retries=3 update
      sudo apt-get install -y --no-install-recommends bubblewrap
      sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 || true
    fi
    resources="$PWD/out/Grida-$target/resources"
    ;;
  darwin-*)
    resources="$PWD/out/Grida-$target/Grida.app/Contents/Resources"
    ;;
  *)
    echo "Unsupported workspace command target $target" >&2
    exit 1
    ;;
esac

test -d "$resources/managed-python"
du -sh "$resources/managed-python" "$PWD/out/Grida-$target"
unset APPLE_API_KEY
export GRIDA_DESKTOP_TEST_NATIVE_RESOURCES="$resources"
python3 -B -m unittest discover -s python/tests
# The host's build interpreter may need its own shared libraries on Linux.
# The managed interpreter must run without them.
unset LD_LIBRARY_PATH
pnpm exec vitest run --maxWorkers 1 \
  python/tests/command.packaged.test.ts \
  src/main/desktop-commands.packaged.test.ts \
  src/main/film-command.packaged.test.ts
