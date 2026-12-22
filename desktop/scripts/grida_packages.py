"""GRIDA-SEC-004 — run the bundled uv inside the ordinary command sandbox."""

import errno
import os
import stat
import sys
from pathlib import Path

home = Path(os.environ.get("HOME", ""))
store = home / ".grida-python"

# Native wheels depend on the interpreter ABI and CPU. The private command
# path changes on restart, so a venv pointing at that path would not survive.
abi = f"{sys.implementation.cache_tag}-{sys.platform}-{os.uname().machine}"
packages = store / abi


def available():
    if not home.is_absolute():
        return False
    try:
        info = store.lstat()
        return (
            stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.geteuid()
            and stat.S_IMODE(info.st_mode) == 0o700
            and not packages.is_symlink()
        )
    except OSError:
        return False


def main():
    action, *args = sys.argv[1:]
    if not available():
        sys.exit("Grida's shared Python package directory is unavailable.")
    options = []
    if action == "install":
        options = ["--only-binary", ":all:"]
        if args[:1] == ["--upgrade"]:
            options.append(args.pop(0))
    valid = action == "list" and not args
    if action in ("install", "uninstall"):
        valid = bool(args) and all(arg and not arg.startswith("-") for arg in args)
    if not valid:
        sys.exit(
            "Usage: grida-python install [--upgrade] PACKAGE... | uninstall PACKAGE... | list"
        )

    if action != "list":
        try:
            packages.mkdir(mode=0o700, exist_ok=True)
            # Require a write to the shared directory before making requests.
            from tempfile import TemporaryFile

            with TemporaryFile(dir=store):
                pass
        except OSError as error:
            if error.errno not in (errno.EPERM, errno.EACCES, errno.EROFS):
                raise
            sys.exit(
                'Run this command with directory "python-packages" and access "read_write".'
            )
    elif not packages.exists():
        return

    # Preserve the command's HTTPS proxy and CA settings. Ignore local package
    # manager configuration and never select a different Python installation.
    env = {k: v for k, v in os.environ.items() if not k.startswith(("UV_", "PIP_"))}
    uv = str(Path(sys.executable).with_name("uv"))
    os.execve(
        uv,
        [
            uv,
            "--no-config",
            "--no-python-downloads",
            "--no-cache",
            "pip",
            action,
            "--python",
            sys.executable,
            "--target",
            str(packages),
            *options,
            *args,
        ],
        env,
    )


if __name__ == "__main__":
    main()
