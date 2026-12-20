---
title: Desktop video development
description: Develop Grida Desktop Videos with the published Nothing packages or a local runtime checkout.
format: md
---

# Desktop video development

Nothing powers film editing and playback in Grida Desktop. Desktop pins `@nothing-sdk/editor@0.9.10` and uses the platform runtime selected by `libnothing@0.9.10`. Videos is available on Apple Silicon macOS, Linux x64 with glibc 2.35 or newer and a Vulkan driver, and Windows x64 with Direct3D 12 and the [x64 Microsoft Visual C++ v14 Redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist). Native Desktop Chat is currently unavailable on Windows.

Install Desktop dependencies with `pnpm --dir desktop install` and [set up local Grida sign-in](https://github.com/gridaco/grida/blob/main/CONTRIBUTING.md#authenticated-local-development). Run `just desktop` and open **Videos** on Desktop Home. Use `just desktop hot` to reload the renderer on save.

## Use a local Nothing checkout

For a matching source build, use a separate [Nothing v0.9.10 checkout](https://github.com/gridaco/nothing/releases/tag/v0.9.10) next to Grida. The examples assume the checkout is named `nothing`. Install the [native build prerequisites](https://github.com/gridaco/nothing/blob/main/runtime/RELEASING.md#build-a-candidate), then run these commands from the Grida root on macOS or Linux.

```sh
nothing_workspace="$(cd ../nothing/runtime && pwd -P)" &&
  (cd "$nothing_workspace" && just host-native) &&
  GRIDA_NOTHING_CHECKOUT="$nothing_workspace" just desktop hot
```

Set `GRIDA_NOTHING_CHECKOUT` to the absolute path of the checkout’s `runtime/` directory. Desktop loads the SDK from `web/editor-kit/` there and starts `target/debug/nothing-host` (`target/debug/nothing-host.exe` on Windows). On macOS and Linux, Chat uses the `nothing` CLI beside the selected host when available. Packaged builds always use the published pins.

To check Desktop against the local SDK after building the host, run `GRIDA_NOTHING_CHECKOUT="$nothing_workspace" pnpm --dir desktop typecheck` in the same shell.

## Use a release build of the host

Fully quit Grida Dev first. `just host-bin release` builds the host and CLI together and prints the absolute host path. Pass that path in `NOTHING_HOST_BIN` along with the checkout.

```sh
nothing_workspace="$(cd ../nothing/runtime && pwd -P)" &&
  nothing_host="$(cd "$nothing_workspace" && just host-bin release)" &&
  GRIDA_NOTHING_CHECKOUT="$nothing_workspace" NOTHING_HOST_BIN="$nothing_host" just desktop hot
```

The terminal prints the selected host when you specify `NOTHING_HOST_BIN`. The [Nothing Electron reference app](https://github.com/gridaco/nothing/blob/main/runtime/hosts/electron/README.md) accepts the same override.

After changing Rust code, rebuild the native tools and relaunch Desktop. Relaunch Desktop after changes to Main or preload code.
