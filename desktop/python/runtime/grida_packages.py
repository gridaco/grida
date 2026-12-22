"""GRIDA-SEC-004 — manage shared wheels with uv inside the command sandbox."""

import errno
import os
import stat
import sys
from pathlib import Path


def shared_packages():
    """Use only the store bound to this command. The shell can change HOME."""
    binding = Path(sys.executable).parents[1] / "package-store"
    try:
        store = Path(binding.read_text(encoding="utf-8"))
        if not store.is_absolute():
            return None
        info = store.lstat()
        if (
            not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != 0o700
        ):
            return None
        # Native wheels depend on the interpreter ABI and host architecture.
        abi = f"{sys.implementation.cache_tag}-{sys.platform}-{os.uname().machine}"
        directory = store / abi
        return None if directory.is_symlink() else directory
    except (OSError, ValueError):
        return None


def installed(directory):
    from importlib.metadata import distributions
    import re

    return {
        re.sub(r"[-_.]+", "-", dist.name).lower(): dist.version
        for dist in distributions(path=[directory])
    }


def main():
    action, *args = sys.argv[1:]
    packages = shared_packages()
    bundled = installed(Path(__file__).parent)
    if action == "list" and not args:
        # Match the order used at import, including after Desktop updates.
        print("Package\tVersion\tSource")
        for name, version in sorted(bundled.items()):
            print(name, version, "bundled", sep="\t")
        if packages:
            for name, version in sorted(installed(packages).items()):
                if name not in bundled:
                    print(name, version, "shared", sep="\t")
        return

    options = []
    if action == "install":
        options = ["--only-binary", ":all:", "--constraints", "-"]
        if args[:1] == ["--upgrade"]:
            options.append(args.pop(0))
    if (
        action not in ("install", "uninstall")
        or not args
        or any(not arg or arg.startswith("-") for arg in args)
    ):
        sys.exit(
            "Usage: grida-python install [--upgrade] PACKAGE... | uninstall PACKAGE... | list"
        )
    if not packages:
        sys.exit("Grida's shared Python package directory is unavailable.")

    try:
        packages.mkdir(mode=0o700, exist_ok=True)
        # Require a write to the shared directory before making requests.
        from tempfile import TemporaryFile

        with TemporaryFile(dir=packages):
            pass
    except OSError as error:
        if error.errno not in (errno.EPERM, errno.EACCES, errno.EROFS):
            raise
        sys.exit(
            "Changing shared Python packages requires write access to the package directory."
        )

    # Preserve the HTTPS proxy and CA settings. Let uv resolve direct and
    # transitive requirements against the versions that take precedence at import.
    import subprocess

    env = {k: v for k, v in os.environ.items() if not k.startswith(("UV_", "PIP_"))}
    constraints = "".join(f"{name}=={version}\n" for name, version in bundled.items())
    result = subprocess.run(
        [
            Path(sys.executable).with_name("uv"),
            "--no-config",
            "--no-python-downloads",
            "--no-cache",
            "pip",
            action,
            "--python",
            sys.executable,
            "--target",
            packages,
            *options,
            *args,
        ],
        env=env,
        text=True,
        input=constraints if action == "install" else None,
    )
    sys.exit(result.returncode)


if __name__ == "__main__":
    main()
