---
format: md
---

# Contributing to Grida | Desktop release

This runbook is for Desktop release maintainers with `release` environment
approver rights. macOS and Windows use the
[Electron update feed](https://github.com/electron/update.electronjs.org).
Linux uses DEB and RPM packages.

> Triggering the workflow does **not** ship anything until an approver clicks "Approve and deploy" in the [`release` environment](https://github.com/gridaco/grida/settings/environments) gate.

---

## Cutting a release

1. **Verify the live support policy.** Confirm that `GET /desktop/support-policy`
   on the hosted app returns a valid minimum and installer version. Keep
   both values on already published stable releases while preparing a
   candidate. Coordinate the first bundled release with the web deploy
   owner so the endpoint is live before that release is published.
   [Desktop support policy](#desktop-support-policy)

2. **Bump the version and merge.** Set a new stable SemVer version in the
   Desktop manifest and merge the release commit to `main`. The installer
   bundles the renderer, preload, Main, and native services from this
   revision. A Desktop version bump does not require a matching web
   deployment.
   [Desktop manifest](https://github.com/gridaco/grida/blob/main/desktop/package.json)

3. **Trigger the workflow from `main`.**

   ```sh
   gh workflow run realease-desktop-app.yml -R gridaco/grida --ref main -f prerelease=false
   ```

   Or via **Actions → Publish Desktop App → Run workflow**. Confirm the run
   uses the reviewed Desktop release commit. If `main` advances, review
   the new release commit before running the workflow.

4. **Approve in the environment gate.** The five platform jobs pause at the
   `release` environment. Open the run in Actions and choose
   **Review deployments → Approve and deploy**.

5. **Review and publish the draft.** The workflow assembles a GitHub draft
   release. Check the notes and built artifacts, then publish it. If the
   candidate introduces or changes Film, run the [Film checks](#verify-film-packaging)
   on the draft installer before publishing.

6. **Verify the public release.** Check both macOS architectures (ZIP and
   DMG), Windows x64 (EXE and NUPKG), and both Linux architectures (DEB and
   RPM). Confirm the applicable updater feeds return the published version.
   For example, check both macOS architectures with this command.

   ```sh
   for ARCH in arm64 x64; do
     BASE="https://update.electronjs.org/gridaco/grida/darwin-$ARCH"
     echo "== darwin-$ARCH =="
     curl -s -w "\n%{http_code}\n" "$BASE/0.0.0"
     # WANT: 200 + JSON pointing at the new .zip

     curl -s -o /dev/null -w "%{http_code}\n" "$BASE/<just-released-version>"
     # WANT: 204 (no update — correct)
   done
   ```

   If the old-client request returns 204, either the release is marked prerelease or the tag isn't valid semver. See [Troubleshooting](#troubleshooting).

7. **Raise the support floor when needed.** Publish and verify the stable
   installers and applicable update feeds before changing the policy in
   production. For a routine optional update, keep the current minimum.
   [Verify the support policy](#verify-compatibility)

## Cutting a prerelease

Use `-f prerelease=true`. The prerelease is available through GitHub
Releases for manual testing. The Electron updater skips prereleases.

To make it stable, edit the GitHub release and clear **Set as a pre-release**.
Wait for the feed to recognize it, then verify the stable installers and feeds
before using that version in the support policy.

## Desktop support policy

The hosted app serves public JSON from `GET /desktop/support-policy`. The
route reads two independent release settings from its deployment environment.

| Setting                           | Response key       | Purpose                                              |
| --------------------------------- | ------------------ | ---------------------------------------------------- |
| `GRIDA_DESKTOP_MINIMUM_VERSION`   | `minimumVersion`   | Oldest installed Desktop release admitted at startup |
| `GRIDA_DESKTOP_INSTALLER_VERSION` | `installerVersion` | Verified stable release linked from manual recovery  |

Use plain stable versions with no `v` prefix. The installer release must be
at least the minimum version and have verified assets for every supported
platform and architecture. Desktop compares the full SemVer, so a minimum of
`0.12.2` requires an update from `0.12.1`. A newer installer can remain
optional while the minimum stays fixed. Renderer changes ship through the
normal Desktop updater.

Missing or invalid settings return `503`. Browser page maintenance keeps this
machine-readable endpoint available. In packaged production builds, Electron
Main checks it before opening the bundled UI. A timeout, redirect or invalid
response shows local **Retry** recovery. On macOS and Windows, Main uses the
Electron update feed and offers restart only for a validated download at or
above the support floor. On Linux, required recovery links to the policy
installer, and optional checks look up the latest stable release with
packages for the installed architecture.

### Hosted renderer compatibility

Installed builds that load the old hosted workstation need to update once
the hosted pages are retired. Keep the first bundled installers and update
feeds available during the cutover. Verify the old build's native **Check
for Updates…** action and the release-page install path before taking the
hosted pages offline.

### Verify compatibility

- Before publishing the first bundled build, confirm the live policy
  admits the candidate. Launch it against the hosted account and product
  APIs and confirm the workstation loads from the installed package.
- Verify automatic update from an older installed build on macOS and
  Windows and manual installation from the release page on Linux.
- Before activating a new floor, check a build below the floor, a build
  at the floor, and a newer build. The older build should reach local
  update recovery. Both supported builds should open the bundled UI.
- Exercise **Check for Updates…**, including available, current, and
  unavailable results. Reopen after installation and confirm that an
  open document can be saved before a user-initiated restart.
- When the Models seed or discovery bridge changes, check the packaged build
  with a fresh profile and `GRIDA_AGENT_DISABLE_MODELS_FETCH=1`. Verify that
  the bundled choices are available for configured BYOK connections. Ordinary
  compatible Models V2 publications reach installed Desktop through its
  background refresh. Adapter and bridge changes follow the Desktop release
  process. [Catalogue seed and generation](https://github.com/gridaco/grida/blob/main/data/ai/README.md)

### Roll back the support policy

Restore the last known-good minimum and installer settings. Verify
the live endpoint and open an older and already-upgraded Desktop build
against it. A web rollback must keep a valid policy endpoint available.
To fix an installed renderer regression, ship a Desktop update with the
fix and keep published installers available.

---

## Verify managed Python

Desktop stages standard CPython, the SDK wheels and a private uv on macOS and
GNU Linux for arm64 and x64. Windows must omit the runtime. The build
machine needs `python3` (3.11 or newer) to unpack verified archives.
Run from the repository root.

```sh
python3 -I desktop/python/distribution/build.py fetch
pnpm --dir desktop package
bash .github/scripts/verify-desktop-commands.sh
```

On Linux, install bubblewrap and enable unprivileged user namespaces on the
test host. Python unit tests stage and verify CPython and uv without any
media SDK. The packaged tests check skill discovery and package management
in a project with no media commands. Separate tests cover the combined workflow,
including
local FX, Plan confinement and Film on supported targets. On Apple Silicon
with Metal, check both rendered shots. The Film smoke test also opens a
generated cut in Videos and saves a marker. Repeat with a moved signed
and notarized macOS app. Record archive size, app size and first-launch
cost separately.

CI builds a local wheel to check command approval, decline, cross-workspace
reuse, ordinary write denial and uninstall without a live index. To check
real downloads and native extensions in a disposable home, run
`GRIDA_DESKTOP_TEST_PYPI=1 bash .github/scripts/verify-desktop-commands.sh`.
It approves the package command, PyPI index and artifact host in the test
session, then imports NumPy and checks a calculation from another workspace.
Repeat with the signed macOS build. Forge verifies the interpreter can load
external libraries and checks that uv has no entitlements.

When adopting a Python build or updating either the FX or Nothing pin,
regenerate the lock with the reviewed CPython version and standalone
build date and uv pin. For the current combination run
`python3 -I desktop/python/product/refresh.py 3.15.3 20261215 0.14.0`. Review the
[URLs and hashes](https://github.com/gridaco/grida/blob/main/desktop/python/distribution/lock.json)
for all four targets. The lock follows Desktop's SDK pins and FX's Pillow
requirement. The builder renders the launcher using the locked Python minor version.
Staging compares the FX wheel's native engine with the npm binary before
omitting the duplicate and retains license notices. Forge checks the
packaged inventory and imports before making installers. If verification
fails, fix the artifacts or revert the runtime and its registration together.

## Verify Film packaging

When first shipping Film or changing its runtime or supported targets, verify
the published Nothing editor SDK (`@nothing-sdk/editor`), runtime selector
(`libnothing`), and each `@nothing-sdk/runtime-*` package at the exact versions used by Desktop.
The Film extension declaration lists the supported targets. Film ships on
Apple Silicon macOS, Linux x64 with glibc 2.35 or newer and a Vulkan driver,
and Windows x64 with Direct3D 12 and the
[x64 Microsoft Visual C++ v14 Redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist).
Update the Desktop pins, lockfile, and exact-version
`minimumReleaseAgeExclude` entries together for each Nothing release.
[Film extension declaration](https://github.com/gridaco/grida/blob/main/extensions/desktop-film/extension.json)

For a local candidate, run `pnpm make --arch=arm64` on Apple Silicon or
`pnpm make --arch=x64` on native Windows or Linux x64 from `desktop/`. Forge
verifies the staged Film runtime and its native dependencies outside `app.asar`.
Check `nothing/native/` under the app’s resources for `nothing-runtime.json`,
`nothing-host`, `nothing`, `ffmpeg`, `ffprobe`, and `ffmpeg-nothing-export`.
Windows adds `.exe` to the executable names.
On Windows x64 and Apple Silicon, the package workflow checks playback,
scrubbing, and marker placement after reopening from Recents. Pressing **M**
over an empty V2 above a trimmed V1 shot should save a marker on V1 at the
source frame. A gap across both tracks should get a ruler marker.
Install the signed and notarized macOS candidate on a clean Mac and try the
Linux package on a supported distribution. Open **Videos**, play and scrub a
film with audio, and verify a saved edit after reopening from Recents.
Check that **Videos** is unavailable on targets outside the declaration.
On macOS and Linux, verify that `nothing` and `grida-fx` resolve in the agent's
workspace shell. Run `nothing inspect` and `nothing check` on a film under
the default permissions. With GPU access, run `nothing render`
from Film Chat on a frame that uses media and inspect the result. On an
Apple Silicon Mac with Metal, this should work under the default permissions.
[Packaged Film Chat checks](https://github.com/gridaco/grida/blob/main/desktop/src/main/film-command.packaged.test.ts)

Packaged builds use the published artifacts. Only source launches honor
`GRIDA_NOTHING_CHECKOUT` and `NOTHING_HOST_BIN`.
[Local video development](./desktop-video.md)

## What lives where

| Concern                       | File / location                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Workflow                      | [`.github/workflows/realease-desktop-app.yml`](https://github.com/gridaco/grida/blob/main/.github/workflows/realease-desktop-app.yml) |
| Build + signing config        | [`desktop/forge.config.ts`](https://github.com/gridaco/grida/blob/main/desktop/forge.config.ts)                                       |
| Hardened-runtime entitlements | [`desktop/build/entitlements.mac.plist`](https://github.com/gridaco/grida/blob/main/desktop/build/entitlements.mac.plist)             |
| In-app updater entry point    | [`desktop/src/main.ts`](https://github.com/gridaco/grida/blob/main/desktop/src/main.ts)                                               |
| pnpm native-module allowlist  | [`desktop/pnpm-workspace.yaml`](https://github.com/gridaco/grida/blob/main/desktop/pnpm-workspace.yaml) — `allowBuilds`               |
| Apple secrets                 | `release` environment on `gridaco/grida` — `gh secret list --env release --repo gridaco/grida`                                        |

Secrets (all 6 env-scoped, not repo-wide):

```text
APPLE_CERTIFICATE_P12         base64 of the .p12
APPLE_CERTIFICATE_PASSWORD    .p12 export password
APPLE_SIGNING_IDENTITY        "Developer ID Application: <Name> (TEAMID)" (no quotes)
APPLE_API_KEY_P8              raw .p8 PEM contents
APPLE_API_KEY_ID              10-char Key ID (also in .p8 filename)
APPLE_API_ISSUER              Issuer UUID — App Store Connect → Integrations
```

Rotating any of these is a `gh secret set <NAME> --env release --repo gridaco/grida` away. The code reads from env vars only — no code changes needed when secrets rotate.

---

## Hard constraints

These are silent footguns. Pinned, do not change without a plan:

- **`appBundleId: "co.grida.desktop"`** in `forge.config.ts`. Changing it strands every installed user (Squirrel won't apply updates across bundle-id boundaries). Insiders use `co.grida.insiders` — separate track on purpose.
- **Plain semver tags.** `update.electronjs.org` skips tags that don't pass `semver.valid()`. No `desktop-v…` or other prefixes.
- **`hardenedRuntime: true`** in `osxSign.optionsForFile`. Required for notarization; required for the entitlements plist to apply.
- **`allowBuilds` in `pnpm-workspace.yaml`** (not `package.json`). pnpm 11 replaced the old `onlyBuiltDependencies` list with the `allowBuilds` map and ignores the `pnpm` field in `package.json` entirely. The native deps (`electron`, `electron-winstaller`, `fs-xattr`, `macos-alias`) must be set to `true` so their install scripts run; pnpm otherwise silently disables native module builds. Removing them breaks the DMG maker (`Cannot find module '../build/Release/volume.node'`).
- **macOS builds one arch per runner** — `macos-apple-silicon` (`macos-26`, arm64) and `macos-intel` (`macos-15-intel`, x64) are separate matrix rows, each running a single-arch `publish --arch=…`. Do **not** collapse them into one parallel `--arch="x64,arm64"` invocation: it hits the maker-dmg race (electron/forge#3517 — `hdiutil` EAGAIN + appdmg "Target already exists"), which is why Intel was dropped in the first place (issue #947). Separate native runners also let pnpm resolve each arch's per-platform prebuilds (`@parcel/watcher-darwin-<arch>`). `macos-15-intel` is GitHub's last x86_64 image, retired **Aug 2027** (actions/runner-images#13045); revisit once Forge 8 GA (electron/forge#4082) fixes the race.

---

## Troubleshooting

**`update.electronjs.org` returns 204 for an old client → feed not serving the new release.**

1. Release marked prerelease — uncheck in the UI or re-publish with `prerelease=false`.
2. Tag not valid semver — re-tag with a valid version.
3. No asset matching `<platform>-<arch>` (e.g. `darwin-arm64`) on the release. Check artifact filenames in forge `makers` config.

**Workflow logs: `Cannot find module '../build/Release/volume.node'`**
The native dep is missing from `allowBuilds` (or set to `false`), or the config is in the wrong file. The `allowBuilds` map must be in `desktop/pnpm-workspace.yaml`, not `desktop/package.json` (pnpm 11 ignores the `pnpm` field in `package.json`). See [Hard constraints](#hard-constraints).

**Workflow logs: `Error parsing workflow file ... HTTP 422` on `workflow_dispatch`.**
A step `if:` references `${{ secrets.* }}` directly — not allowed. Map secrets to job-level `env:` booleans (`HAS_SIGNING: ${{ secrets.APPLE_CERTIFICATE_P12 != '' }}`) and gate on `env.HAS_SIGNING == 'true'`.

**Notarization rejects the upload (`The signature does not include a secure timestamp` or similar).**
Hardened runtime not enabled, or entitlements plist not applied. Check `forge.config.ts` `osxSign.optionsForFile` returns `hardenedRuntime: true` and points at [`build/entitlements.mac.plist`](https://github.com/gridaco/grida/blob/main/desktop/build/entitlements.mac.plist).

**Squirrel error in user logs: `Code signature at URL ... did not pass validation`.**
The downloaded update's signature doesn't satisfy the installed app's Designated Requirement. Most likely the Team ID changed — see [Apple credential rotation](#apple-credential-rotation). For the existing fleet, a manual reinstall is the only path forward.

---

## Local end-to-end test (when changing release config)

When editing `forge.config.ts`, `entitlements.mac.plist`, the workflow, or the pnpm allowlist — run a full local signed+notarized build before merging. Catches the same failures CI would hit without burning the notary quota or polluting the Releases tab.

Assumes you have the cert and API key under `~/.applesecrets/` (or wherever; adjust paths).

```sh
# Temp keychain — mirrors what apple-actions/import-codesign-certs does in CI
KEYCHAIN="$TMPDIR/grida-build.keychain-db"
KCPASS="$(uuidgen)"
security create-keychain -p "$KCPASS" "$KEYCHAIN"
security set-keychain-settings -lut 21600 "$KEYCHAIN"
security unlock-keychain -p "$KCPASS" "$KEYCHAIN"
security import ~/.applesecrets/certificate.p12 \
  -P "$(tr -d '\n' < ~/.applesecrets/p12password)" \
  -A -t cert -f pkcs12 -k "$KEYCHAIN" >/dev/null
security set-key-partition-list -S apple-tool:,apple: -s -k "$KCPASS" "$KEYCHAIN" >/dev/null
EXISTING="$(security list-keychains -d user | tr -d '"' | xargs)"
security list-keychains -d user -s "$KEYCHAIN" $EXISTING

# Env (forge reads these)
export APPLE_SIGNING_IDENTITY="$(tr -d '"\n' < ~/.applesecrets/codesigning-identity-string-with-quotes)"
export APPLE_API_KEY="$HOME/.applesecrets/AuthKey_XXXXXXXXXX.p8"
export APPLE_API_KEY_ID="XXXXXXXXXX"
export APPLE_API_ISSUER="<uuid>"

# Build — does NOT publish
cd desktop && pnpm make --arch=arm64

# Verify the .app
APP="out/Grida-darwin-arm64/Grida.app"
codesign --verify --deep --strict --verbose=2 "$APP"   # valid on disk + satisfies DR
spctl -a -vvv -t install "$APP"                        # accepted + source=Notarized Developer ID
xcrun stapler validate "$APP"                          # "validate action worked"

# Cleanup
security list-keychains -d user -s $EXISTING
security delete-keychain "$KEYCHAIN"
```

Notarization takes 1–5 minutes. Forge calls `notarytool` and waits.

> `pnpm make` builds locally only. `pnpm run publish:prerelease` pushes to GitHub Releases — **don't run that locally.** Releases go through the workflow.

---

## Apple credential rotation

The 6 secrets above are independent of code. Rotating a cert, switching the App Store Connect API key, or moving to a different Apple Developer account is a `gh secret set` for each value. No code changes.

> [!WARNING]
> If the new cert has a **different Team ID** from the previous one, autoupdate breaks for existing installs: Squirrel.Mac validates each update against the installed app's Designated Requirement (which includes Team ID), the check fails, the update is silently rejected. Existing users keep working on their last build with the old Team ID but stop receiving updates — they must manually re-download from grida.co to get on the new track.
>
> If a Team ID change is planned: add an in-app banner ("this version stopped receiving updates, please reinstall") _before_ you rotate, so existing users see your messaging while still on the old build. `appBundleId` is independent of Team ID and stays stable across rotations.
