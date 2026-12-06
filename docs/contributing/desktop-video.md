---
title: Desktop video development
description: Develop Grida Desktop Videos with the published N4 packages or a local checkout.
format: md
---

# Desktop video development

The `gridaco/nothing` repository contains N4, the native video editing engine. Grida Desktop uses the pinned `@nothing-sdk/n4-editor` SDK and the platform runtime supplied by `@nothing-sdk/n4`. Videos is available on Apple Silicon macOS, Linux x64 with glibc 2.35 or newer and a Vulkan driver, and Windows x64 with Direct3D 12 and the [x64 Microsoft Visual C++ v14 Redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist). Native Desktop Chat is currently unavailable on Windows.

Install Desktop dependencies with `pnpm --dir desktop install` and set up local Grida sign-in. Run `just desktop` and open **Videos** on Desktop Home. Use `just desktop hot` to reload the renderer on save. [Grida contributor setup](https://github.com/gridaco/grida/blob/main/CONTRIBUTING.md#authenticated-local-development)

## Use a local `gridaco/nothing` checkout

To develop against unreleased SDK or engine changes, install the N4 native prerequisites. On macOS or Linux, with a separate `gridaco/nothing` checkout next to Grida, run these commands from the Grida repository root. [N4 build guide](https://github.com/gridaco/nothing/blob/main/n4/README.md#run-the-first-film) · [Native build prerequisites](https://github.com/gridaco/nothing/blob/main/n4/RELEASING.md#build-a-candidate)

```sh
(cd ../nothing/n4 && just host-native)
GRIDA_N4_CHECKOUT="$(cd ../nothing/n4 && pwd -P)" just desktop hot
```

Set `GRIDA_N4_CHECKOUT` to the absolute path to the `n4` directory in your `gridaco/nothing` checkout. Grida uses that checkout's SDK and defaults to `target/debug/n4-host` (`target/debug/n4-host.exe` on Windows) for local Desktop launches. On macOS and Linux, Chat adds the `n4` executable from the same build directory when present. Packaged builds use the pinned releases.

For a release-engine run, fully quit Grida Dev. Then build the release executable and launch Desktop with its path.

```sh
n4_checkout="$(cd ../nothing/n4 && pwd -P)" &&
  n4_host="$(cd "$n4_checkout" && just host-bin release)" &&
  GRIDA_N4_CHECKOUT="$n4_checkout" N4_HOST_BIN="$n4_host" just desktop hot
```

The terminal prints the selected N4 executable. The N4 Electron harness can use the same executable via `N4_HOST_BIN`.

`hot` reloads the Desktop renderer on save. After changing Rust code, rerun the native build and relaunch Desktop. Relaunch Desktop after changes to Main or preload code.
