# Desktop Python

The standalone distribution contains CPython, its standard library, uv and
the `grida-python` launcher. A clean build needs Python 3.11 or newer on the
build machine. The installed app supplies its own interpreter.

## Build and test

Run these commands from `desktop/` on macOS or GNU Linux. The first build
downloads locked archives. Use a new output directory for each build.

```sh
python3 -I python/distribution/build.py stage /tmp/grida-runtime
python3 -I python/distribution/build.py verify /tmp/grida-runtime
/tmp/grida-runtime/managed-python/grida-python -c 'import csv, sys; print(sys.version)'
GRIDA_DESKTOP_TEST_NATIVE_RESOURCES=/tmp/grida-runtime python3 -B -m unittest discover -s python/tests
```

The standalone command runs scripts and lists bundled packages without a
workspace or a writable package store. In Chat, Main binds a private store
and asks for approval for each command that changes it. See the
[agent instructions](../../extensions/desktop-python/skills/desktop-python/SKILL.md)
and [packaged checks](../../docs/contributing/desktop-release.md#verify-managed-python).

## Ownership

- [Distribution](distribution/build.py) verifies and extracts locked inputs,
  renders the launcher and tests the installed command. The
  [lock](distribution/lock.json) pins the interpreter version for every
  target. [Forge and Main](layout.mjs) share inventory validation.
  [Signing](distribution/signing.mjs) selects entitlements for macOS.
- [Runtime](runtime/grida-python) starts the isolated interpreter.
  [Package management](runtime/grida_packages.py) invokes uv with the
  bundled versions as constraints. [Imports](runtime/sitecustomize.py)
  append the shared directory for this ABI and CPU after bundled modules.
- [Command admission](command.ts) pins the runtime and contributes a
  command, skill and optional review directory. Its read-only
  `package-store` file carries the same absolute directory used for reviews.
  Changing the shell's `HOME` cannot redirect the store.
- The [Desktop lock refresh](product/refresh.py) resolves the selected SDKs and interpreter.
  [Desktop packaging](product/bundle.mjs) checks
  that the npm engine can replace the embedded FX binary. The
  [FX adapter](product/fx.ts) includes the SDK only with a matching engine.
  [Desktop](../src/main/desktop-commands.ts) registers the resulting command
  alongside the available media commands. Film and FX use the same launcher
  as other workspace scripts.
