"""GRIDA-SEC-004 — unpack pinned archives without running wheel code or pip."""

import hashlib
import io
import json
import re
import stat
import sys
import tarfile
import zipfile
from pathlib import Path

root, cache, target, engine_sha256 = sys.argv[1:]
root = Path(root)
lock = json.loads(Path(__file__).with_name("python.lock.json").read_text())
artifacts = lock["targets"][target]
version = lock["versions"]["python"]
minor = version.rsplit(".", 1)[0]
stdlib = f"lib/python{minor}/"
interpreter = f"bin/python{minor}"


def verified(asset):
    # Read the exact bytes we unpack, including when the CI cache was restored.
    data = (Path(cache) / asset["sha256"]).read_bytes()
    if hashlib.sha256(data).hexdigest() != asset["sha256"]:
        raise ValueError(f"Invalid Python artifact {asset['url']}")
    return io.BytesIO(data)


def validate(path):
    for part in path.split("/"):
        if not re.fullmatch(r"[A-Za-z0-9_+.-]+", part) or part in (".", ".."):
            raise ValueError(f"Unsafe Python distribution member {path}")


def write(path, data):
    validate(path)
    file = root / path
    file.parent.mkdir(parents=True, exist_ok=True)
    with file.open("xb") as stream:
        stream.write(data)
    file.chmod(0o755 if path in (interpreter, "bin/uv") else 0o644)


def stage_runtime():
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
            write(path, source.extractfile(entry).read())
    write(f"lib/python{minor.replace('.', '')}.zip", archive.getvalue())


def stage_wheel(asset, engine=False):
    with zipfile.ZipFile(verified(asset)) as wheel:
        if engine:
            # The launcher supplies GRIDA_FX_BIN. Reuse the identical npm engine.
            bundled = wheel.read("grida/fx/_bin/grida-fx")
            if hashlib.sha256(bundled).hexdigest() != engine_sha256:
                raise ValueError("Python FX engine differs from the pinned npm engine")
        for member in wheel.infolist():
            name = member.filename
            if member.is_dir() or (engine and name == "grida/fx/_bin/grida-fx"):
                continue
            if (
                stat.S_ISLNK(member.external_attr >> 16)
                or name.endswith((".pth", ".pyc"))
                or ".data/" in name
                or name in ("sitecustomize.py", "usercustomize.py")
            ):
                raise ValueError(f"Unexpected Python wheel member {name}")
            data = wheel.read(member)
            if engine and name.endswith(".dist-info/RECORD"):
                data = b"".join(
                    line
                    for line in data.splitlines(keepends=True)
                    if not line.startswith(b"grida/fx/_bin/grida-fx,")
                )
            write(stdlib + "site-packages/" + name, data)


def stage_uv():
    # Only the native installer is needed. Omit uvx and the Python shim.
    prefix = "uv-" + lock["uv"]
    with zipfile.ZipFile(verified(artifacts["uv"])) as wheel:
        write("bin/uv", wheel.read(prefix + ".data/scripts/uv"))
        licenses = prefix + ".dist-info/licenses/"
        return [
            prefix.encode(),
            wheel.read(licenses + "LICENSE-APACHE"),
            wheel.read(licenses + "LICENSE-MIT"),
        ]


def stage_notices(uv_licenses):
    notices = [b"python-build-standalone licenses, including optional components"]
    with tarfile.open(fileobj=verified(lock["notices"]), mode="r:gz") as source:
        for entry in source:
            name = entry.name.partition("/")[2]
            if entry.isfile() and re.fullmatch(r"LICENSE(?:\.[\w-]+\.txt)?", name):
                notices.extend([name.encode(), source.extractfile(entry).read()])
    if b"LICENSE.openssl-3.txt" not in notices:
        raise ValueError("Missing Python build dependency notices")
    notices.extend(uv_licenses)
    write(stdlib + "THIRD_PARTY_NOTICES.txt", b"\n\n".join(notices))


stage_runtime()
stage_notices(stage_uv())
stage_wheel(artifacts["grida"], engine=True)
stage_wheel(artifacts["pillow"])
stage_wheel(lock["libnothing"])
# Only Desktop supplies the startup hook and package-management entry point.
for module in ("sitecustomize.py", "grida_packages.py"):
    source = Path(__file__).with_name(module)
    write(stdlib + "site-packages/" + module, source.read_bytes())
