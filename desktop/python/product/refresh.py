"""GRIDA-SEC-004 — refresh the reviewed Desktop archive lock.

python3 -I desktop/python/product/refresh.py 3.15.3 20261215 0.14.0
"""

import argparse
import hashlib
import json
import os
import re
import ssl
import sys
from pathlib import Path
from urllib.request import urlopen

# A fresh python.org installation on macOS may have no CA bundle of its own.
if sys.platform == "darwin" and not ssl.get_default_verify_paths().cafile:
    os.environ.setdefault("SSL_CERT_FILE", "/etc/ssl/cert.pem")

here = Path(__file__).resolve().parent
targets = {
    "darwin-arm64": ("aarch64-apple-darwin", "macosx_11_0_arm64"),
    "darwin-x64": ("x86_64-apple-darwin", "macosx_10_12_x86_64"),
    "linux-arm64": ("aarch64-unknown-linux-gnu", "manylinux_2_28_aarch64"),
    "linux-x64": ("x86_64-unknown-linux-gnu", "manylinux_2_28_x86_64"),
}


def fetch(url):
    with urlopen(url, timeout=120) as response:
        return response.read()


def release(name, version, dependency=None):
    data = json.loads(fetch(f"https://pypi.org/pypi/{name}/{version}/json"))
    if data["info"]["version"] != version:
        raise ValueError(f"Unexpected {name} release")
    # Review new runtime dependencies before including a wheel offline.
    required = [
        d for d in data["info"].get("requires_dist") or [] if '; extra == "' not in d
    ]
    if not re.fullmatch(dependency or "", ",".join(required)):
        raise ValueError(f"Unexpected {name} dependencies: {required}")
    return data


def wheel(data, suffix):
    matches = [
        f
        for f in data["urls"]
        if not f["yanked"] and f["filename"].endswith(suffix + ".whl")
    ]
    if len(matches) != 1:
        raise ValueError(f"Expected one {data['info']['name']} wheel for {suffix}")
    file = matches[0]
    return {"url": file["url"], "sha256": file["digests"]["sha256"]}


def refresh(python, build, uv):
    desktop = json.loads((here.parents[1] / "package.json").read_text())[
        "devDependencies"
    ]
    grida, libnothing = desktop["@grida/fx"], desktop["libnothing"]
    fx = release("grida", grida, r"pillow==\d+\.\d+\.\d+")
    pillow = next(
        d.removeprefix("pillow==")
        for d in fx["info"]["requires_dist"]
        if d.startswith("pillow==")
    )
    imaging = release("pillow", pillow)
    installer = release("uv", uv)
    nothing = release("libnothing", libnothing)
    runtime = json.loads(
        fetch(
            f"https://api.github.com/repos/astral-sh/python-build-standalone/releases/tags/{build}"
        )
    )
    assets = {item["name"]: item for item in runtime["assets"]}
    abi = "cp" + python.rsplit(".", 1)[0].replace(".", "")
    artifacts = {}
    for target, (triple, tag) in targets.items():
        filename = f"cpython-{python}+{build}-{triple}-install_only_stripped.tar.gz"
        asset = assets[filename]
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", asset["digest"]):
            raise ValueError(f"Missing SHA-256 for {filename}")
        imaging_tag = re.sub(
            r"^manylinux_2_28_(.*)$",
            r"manylinux_2_27_\1.manylinux_2_28_\1",
            tag.replace("10_12", "10_15"),
        )
        uv_tag = (
            "manylinux2014_x86_64.manylinux_2_17_x86_64"
            if target == "linux-x64"
            else tag
        )
        artifacts[target] = {
            "python": {
                "url": asset["browser_download_url"],
                "sha256": asset["digest"].removeprefix("sha256:"),
            },
            "uv": wheel(installer, f"-py3-none-{uv_tag}"),
            "grida": wheel(fx, f"-py3-none-{tag}"),
            "pillow": wheel(imaging, f"-{abi}-{abi}-{imaging_tag}"),
        }
    # install_only_stripped omits the standalone project's dependency notices.
    notices = f"https://codeload.github.com/astral-sh/python-build-standalone/tar.gz/refs/tags/{build}"
    return {
        "versions": dict(
            python=python, grida=grida, libnothing=libnothing, pillow=pillow
        ),
        "uv": uv,
        "libnothing": wheel(nothing, "-py3-none-any"),
        "notices": {
            "url": notices,
            "sha256": hashlib.sha256(fetch(notices)).hexdigest(),
        },
        "targets": artifacts,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("python", help="stable CPython version")
    parser.add_argument("build", help="python-build-standalone date (YYYYMMDD)")
    parser.add_argument("uv", help="stable uv version")
    args = parser.parse_args()
    if not (
        re.fullmatch(r"3\.\d+\.\d+", args.python)
        and re.fullmatch(r"\d{8}", args.build)
        and re.fullmatch(r"\d+\.\d+\.\d+", args.uv)
    ):
        parser.error("Expected stable Python and uv versions and a build date")
    lock = refresh(args.python, args.build, args.uv)
    (here.parent / "distribution" / "lock.json").write_text(json.dumps(lock, indent=2) + "\n")
