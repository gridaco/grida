"""GRIDA-SEC-004 — build a relocatable CPython and uv from verified archives.

The default build has no SDK dependencies. A packager can supply locked wheels,
replace a wheel member with a byte-identical external tool and add launcher
environment setup. Nothing from a wheel is executed during extraction.
"""

import argparse
import hashlib
import io
import json
import os
import platform
import re
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import zipfile
from pathlib import Path

# A fresh python.org installation on macOS may have no CA bundle of its own.
if sys.platform == "darwin" and not ssl.get_default_verify_paths().cafile:
    os.environ.setdefault("SSL_CERT_FILE", "/etc/ssl/cert.pem")

here = Path(__file__).resolve().parent
runtime = here.parent / "runtime"
cache = here.parents[1] / "node_modules/.cache/grida-python"
lock = json.loads((here / "lock.json").read_text())
version = lock["versions"]["python"]
minor = version.rsplit(".", 1)[0]
stdlib = f"lib/python{minor}/"
interpreter = f"bin/python{minor}"
host_arch = {"aarch64": "arm64", "x86_64": "x64"}.get(
    platform.machine(), platform.machine()
)
host = f"{sys.platform}-{host_arch}"


def verified(asset):
    # Verify the exact bytes we will unpack, even after a CI cache restore.
    expected = asset["sha256"]
    if not re.fullmatch(r"[a-f0-9]{64}", expected):
        raise ValueError("Invalid Python checksum")
    file = cache / expected
    if not file.exists():
        with urllib.request.urlopen(asset["url"], timeout=120) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != expected:
            raise ValueError(f"Checksum mismatch for {asset['url']}")
        cache.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=cache, delete=False) as tmp:
            tmp.write(data)
        Path(tmp.name).replace(file)
    else:
        if not stat.S_ISREG(file.lstat().st_mode):
            raise ValueError(f"Invalid Python cache entry {file}")
        data = file.read_bytes()
        if hashlib.sha256(data).hexdigest() != expected:
            raise ValueError(f"Invalid Python cache entry, remove {file}")
    return io.BytesIO(data)


def validate(path):
    for part in path.split("/"):
        if not re.fullmatch(r"[A-Za-z0-9_+.-]+", part) or part in (".", ".."):
            raise ValueError(f"Unsafe Python distribution member {path}")


def write(root, path, data):
    validate(path)
    file = root / path
    file.parent.mkdir(parents=True, exist_ok=True)
    with file.open("xb") as stream:
        stream.write(data)
    file.chmod(0o755 if path in (interpreter, "bin/uv") else 0o644)


def stage_runtime(root, artifacts):
    # An uncompressed stdlib zip works before zlib loads. CPython discovers
    # this adjacent zip. Keep modules resolving files via __file__ on disk.
    # Profiling reads its data via importlib.resources, so zip it together.
    archive = io.BytesIO()
    with (
        tarfile.open(fileobj=verified(artifacts["python"]), mode="r:gz") as source,
        zipfile.ZipFile(archive, "w") as modules,
    ):
        for entry in source:
            if not entry.isfile() or not entry.name.startswith("python/"):
                continue
            path = entry.name.removeprefix("python/")
            if path.startswith(stdlib):
                name = path.removeprefix(stdlib)
                if (
                    name.startswith(
                        (
                            "config-",
                            "site-packages/",
                            "ensurepip/",
                            "idlelib/",
                            "tkinter/",
                            "lib-dynload/_tkinter.",
                            "lib-dynload/.empty",
                            "test/",
                            "turtledemo/",
                        )
                    )
                    or "__pycache__" in name
                ):
                    continue
                if name.startswith("profiling/") or (
                    name.endswith(".py")
                    and not name.startswith(
                        ("venv/", "pydoc.py", "pydoc_data/", "xmlrpc/")
                    )
                ):
                    validate(name)
                    modules.writestr(
                        zipfile.ZipInfo(name), source.extractfile(entry).read()
                    )
                    continue
            # Both standalone executables link CPython statically. The Linux
            # readline and curses extensions depend on the bundled ncurses.
            elif path != interpreter and not path.startswith("lib/libncursesw.so."):
                continue
            write(root, path, source.extractfile(entry).read())
    write(root, f"lib/python{minor.replace('.', '')}.zip", archive.getvalue())


def stage_wheel(root, asset, reuse):
    with zipfile.ZipFile(verified(asset)) as wheel:
        omitted = set()
        for name in list(reuse):
            if name in wheel.namelist():
                if hashlib.sha256(wheel.read(name)).hexdigest() != reuse[name]:
                    raise ValueError(
                        f"Wheel member differs from external executable: {name}"
                    )
                omitted.add(name.encode())
                del reuse[name]
        for member in wheel.infolist():
            name = member.filename
            if member.is_dir() or name.encode() in omitted:
                continue
            if (
                stat.S_ISLNK(member.external_attr >> 16)
                or name.endswith((".pth", ".pyc"))
                or ".data/" in name
                or name in ("sitecustomize.py", "usercustomize.py")
            ):
                raise ValueError(f"Unexpected Python wheel member {name}")
            data = wheel.read(member)
            if omitted and name.endswith(".dist-info/RECORD"):
                data = b"".join(
                    line
                    for line in data.splitlines(keepends=True)
                    if line.partition(b",")[0] not in omitted
                )
            write(root, stdlib + "site-packages/" + name, data)


def stage_uv(root, artifacts):
    # Only the native installer is needed. Omit uvx and the Python shim.
    prefix = "uv-" + lock["uv"]
    with zipfile.ZipFile(verified(artifacts["uv"])) as wheel:
        write(root, "bin/uv", wheel.read(prefix + ".data/scripts/uv"))
        licenses = prefix + ".dist-info/licenses/"
        return [
            prefix.encode(),
            wheel.read(licenses + "LICENSE-APACHE"),
            wheel.read(licenses + "LICENSE-MIT"),
        ]


def stage_notices(root, uv_licenses):
    notices = [b"python-build-standalone licenses, including optional components"]
    with tarfile.open(fileobj=verified(lock["notices"]), mode="r:gz") as source:
        for entry in source:
            name = entry.name.partition("/")[2]
            if entry.isfile() and re.fullmatch(r"LICENSE(?:\.[\w-]+\.txt)?", name):
                notices.extend([name.encode(), source.extractfile(entry).read()])
    if b"LICENSE.openssl-3.txt" not in notices:
        raise ValueError("Missing Python build dependency notices")
    notices.extend(uv_licenses)
    write(root, stdlib + "THIRD_PARTY_NOTICES.txt", b"\n\n".join(notices))


def launcher(setup):
    template = (runtime / "grida-python").read_text()
    return template.replace("__PYTHON_MINOR__", minor).replace(
        "__PRODUCT_SETUP__", setup.read_text().rstrip() if setup else ""
    )


def inventory(root, target):
    files = []
    for name in ("bin", "lib"):
        folder = root / name
        if not stat.S_ISDIR(folder.lstat().st_mode):
            raise ValueError(f"Unsafe Python resource {name}")
        for file in [folder, *sorted(folder.rglob("*"))]:
            info = file.lstat()
            if info.st_mode & 0o022 or stat.S_ISLNK(info.st_mode):
                raise ValueError(f"Unsafe Python resource {file}")
            if stat.S_ISDIR(info.st_mode):
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError(f"Unexpected Python resource {file}")
            files.append(
                {
                    "path": file.relative_to(root).as_posix(),
                    "sha256": hashlib.sha256(file.read_bytes()).hexdigest(),
                }
            )
    os_name, arch = target.split("-")
    return {"version": version, "platform": os_name, "arch": arch, "files": files}


def stage(resources, args, artifacts):
    destination = resources / "managed-python"
    if destination.exists():
        raise ValueError("Bundled Python destination already exists")
    resources.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=resources, prefix=".managed-python-") as temp:
        root = Path(temp)
        stage_runtime(root, artifacts)
        stage_notices(root, stage_uv(root, artifacts))
        reuse = dict(args.reuse)
        for name in args.wheel:
            stage_wheel(root, artifacts.get(name) or lock[name], reuse)
        if reuse:
            raise ValueError(f"Missing wheel members {list(reuse)}")
        for name in ("sitecustomize.py", "grida_packages.py"):
            write(root, stdlib + "site-packages/" + name, (runtime / name).read_bytes())
        command = root / "grida-python"
        command.write_text(launcher(args.setup))
        command.chmod(0o755)
        # Only normalize staged directories. Verification must still reject unsafe modes.
        for directory in root.rglob("*/"):
            if not directory.is_symlink():
                directory.chmod(0o755)
        manifest = json.dumps(inventory(root, args.target), separators=(",", ":"))
        (root / "inventory.json").write_text(manifest + "\n")
        (root / "inventory.json").chmod(0o644)
        root.chmod(0o755)
        size = sum(f.stat().st_size for f in root.rglob("*") if f.is_file())
        print(f"Staged Python {args.target}, {size} bytes")
        root.rename(destination)


smoke = """
import platform, ssl, sys
from importlib.resources import files
assert sys.flags.isolated and sys.dont_write_bytecode
assert files("profiling.sampling").joinpath("_shared_assets", "base.css").is_file()
if sys.platform == "linux":
    import curses, readline
print(platform.python_version())
"""


def verify(resources, args):
    root = resources / "managed-python"
    if not stat.S_ISDIR(root.lstat().st_mode) or sorted(
        p.name for p in root.iterdir()
    ) != ["bin", "grida-python", "inventory.json", "lib"]:
        raise ValueError("Unexpected Python distribution layout")
    command = root / "grida-python"
    if (
        command.lstat().st_mode != stat.S_IFREG | 0o755
        or command.read_bytes() != launcher(args.setup).encode()
    ):
        raise ValueError("Invalid Python launcher")
    record = root / "inventory.json"
    if not stat.S_ISREG(record.lstat().st_mode) or record.lstat().st_mode & 0o022:
        raise ValueError("Invalid Python manifest")
    expected = json.loads(record.read_text())
    actual = inventory(root, args.target)
    if any(expected[key] != actual[key] for key in ("version", "platform", "arch")):
        raise ValueError("Unexpected Python target")
    files = {item["path"]: item["sha256"] for item in expected["files"]}
    if len(actual["files"]) != len(files) or len(expected["files"]) != len(files):
        raise ValueError("Unexpected Python inventory size")
    for item in actual["files"]:
        name = item["path"]
        if files[name] == item["sha256"]:
            continue
        # Mach-O signing can change bytes only after staging, on the signing host.
        if (
            sys.platform != "darwin"
            or not args.target.startswith("darwin-")
            or not (name in (interpreter, "bin/uv") or name.endswith((".so", ".dylib")))
        ):
            raise ValueError(f"Python resource changed: {name}")
        subprocess.run(
            ["/usr/bin/codesign", "--verify", "--strict", root / name], check=True
        )
    if args.target == host:
        uv = subprocess.check_output(
            [root / "bin/uv", "--no-config", "--version"], text=True, timeout=15, env={}
        )
        if uv.split()[:2] != ["uv", lock["uv"]]:
            raise ValueError("Unexpected uv version")
        # Run the public entry point so broken template substitutions fail the build.
        actual = subprocess.check_output(
            [command, "-c", smoke], text=True, timeout=15, env={}
        )
        if actual.strip() != version:
            raise ValueError("Unexpected Python version")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("fetch", "stage", "verify", "launcher"))
    parser.add_argument("resources", type=Path, nargs="?")
    parser.add_argument("--target", default=host, choices=lock["targets"])
    parser.add_argument("--wheel", action="append", default=[])
    parser.add_argument(
        "--reuse", nargs=2, action="append", default=[], metavar=("PATH", "SHA256")
    )
    parser.add_argument("--setup", type=Path)
    args = parser.parse_args()
    artifacts = lock["targets"][args.target]
    if args.action == "launcher":
        sys.stdout.write(launcher(args.setup))
    elif args.action == "fetch":
        # Warm the complete lock for this target, including optional wheels.
        for asset in [
            *artifacts.values(),
            *(v for v in lock.values() if isinstance(v, dict) and "url" in v),
        ]:
            verified(asset)
        print(f"Verified locked Python archives for {args.target}")
    elif not args.resources:
        parser.error("Provide a resources directory")
    elif args.action == "stage":
        stage(args.resources.resolve(), args, artifacts)
    else:
        verify(args.resources.resolve(), args)


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        sys.exit(str(error))
