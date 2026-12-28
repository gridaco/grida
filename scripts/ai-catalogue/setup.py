"""Prepare one published Models snapshot for all native and SDK builds."""

import argparse
import hashlib
import io
import json
import os
import re
import ssl
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / ".cache/grida-models"
MAJOR = (ROOT / "data/ai/models.version").read_text().strip()
TAG = re.compile(re.escape(MAJOR) + r"\.([1-9][0-9]{7})\.(0|[1-9][0-9]{0,5})")
RELEASES = "https://api.github.com/repos/gridaco/models/releases"
LIMITS = {"manifest.json": 128 << 10, "models.json": 4 << 20, "agents.json": 256 << 10, "LICENSE": 64 << 10}
SCHEMAS = {
    "models.json": "https://grida.co/schemas/ai-model-facts-v2.json",
    "agents.json": "https://grida.co/schemas/ai-agents-v2.json",
}


def download(url, limit):
    request = urllib.request.Request(url)
    if url.startswith(RELEASES) and os.environ.get("GITHUB_TOKEN"):
        request.add_unredirected_header("Authorization", "Bearer " + os.environ["GITHUB_TOKEN"])
    context = ssl.create_default_context()
    # The python.org macOS installer can ship without a configured CA bundle.
    if sys.platform == "darwin" and not ssl.get_default_verify_paths().cafile:
        context.load_verify_locations("/etc/ssl/cert.pem")
    with urllib.request.urlopen(request, timeout=30, context=context) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"Oversize response from {url}")
    return data


def releases():
    page = 1
    while True:
        rows = json.loads(download(f"{RELEASES}?per_page=100&page={page}", 8 << 20))
        if not isinstance(rows, list):
            raise ValueError("Invalid GitHub release list")
        yield from rows
        if len(rows) < 100:
            return
        page += 1


def version(tag):
    match = TAG.fullmatch(tag)
    if not match:
        raise ValueError(f"Expected a stable {MAJOR} tag, got {tag}")
    return tuple(map(int, match.groups()))


def checked(record):
    if not isinstance(record, dict) or set(record) != {"tag", "sha256"}:
        raise ValueError("Expected a Models release record with tag and sha256")
    version(record["tag"])
    if not re.fullmatch(r"[0-9a-f]{64}", record["sha256"]):
        raise ValueError("Invalid Models ZIP digest")
    return record


def resolve(tag=None):
    if tag:
        version(tag)
        release = json.loads(download(f"{RELEASES}/tags/{tag}", 1 << 20))
        if release["tag_name"] != tag or release["draft"] or release["prerelease"]:
            raise ValueError(f"No stable release for {tag}")
    else:
        stable = (row for row in releases() if not row["draft"] and not row["prerelease"]
                  and TAG.fullmatch(row["tag_name"]))
        release = max(stable, key=lambda row: version(row["tag_name"]), default=None)
        if not release:
            raise ValueError(f"No published Models {MAJOR} release")
        tag = release["tag_name"]
    for asset in release["assets"]:
        if asset["name"] == f"grida-models-{tag}.zip":
            algorithm, _, digest = (asset["digest"] or "").partition(":")
            if algorithm == "sha256":
                return checked({"tag": tag, "sha256": digest})
    raise ValueError(f"Missing Models ZIP or SHA-256 for {tag}")


def unpack(record, directory):
    tag = record["tag"]
    name = f"grida-models-{tag}"
    url = f"https://github.com/gridaco/models/releases/download/{tag}/{name}.zip"
    data = download(url, 8 << 20)
    if hashlib.sha256(data).hexdigest() != record["sha256"]:
        raise ValueError(f"Models archive digest mismatch for {tag}")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for file, maximum in LIMITS.items():
            prefix = "catalogue/" if file in ("models.json", "agents.json") else ""
            entry = archive.getinfo(f"{name}/{prefix}{file}")
            if not 0 < entry.file_size <= maximum:
                raise ValueError(f"Invalid size for {file}")
            (directory / file).write_bytes(archive.read(entry))


def installed_ids():
    """Native-only builds must also retain the installed operation inventory."""
    installed = json.loads((ROOT / "data/ai/compat/installed-v1.json").read_bytes())
    presets = json.loads((ROOT / "data/ai/presets.json").read_bytes())
    yield "text.catalog", installed["text"]
    for family in ("image", "video"):
        yield family + ".models", installed[family]
    for family, feature in presets["features"].items():
        yield family + ".models", feature["ids"]


def verify(record, directory, validate_sdk=False):
    for name, limit in LIMITS.items():
        if not 0 < (directory / name).stat().st_size <= limit:
            raise ValueError(f"Invalid size for {name}")
    manifest = json.loads((directory / "manifest.json").read_bytes())
    if (manifest["name"] != "grida-models" or manifest["version"] != record["tag"]
            or manifest["schema_version"] != 2 or MAJOR != "v2"):
        raise ValueError("Models manifest does not match the requested release")
    for name, schema in SCHEMAS.items():
        data = (directory / name).read_bytes()
        expected = manifest["files"][name]
        if len(data) != expected["bytes"] or hashlib.sha256(data).hexdigest() != expected["sha256"]:
            raise ValueError(f"Models manifest mismatch for {name}")
        payload = json.loads(data)
        if not isinstance(payload, dict) or payload.get("$schema") != schema:
            raise ValueError(f"Incompatible Models schema in {name}")
        if name == "models.json":
            for family, ids in installed_ids():
                for model in ids:
                    if payload[family][model]["id"] != model:
                        raise ValueError(f"Invalid installed model {family}/{model}")
    if validate_sdk:
        subprocess.run(["node", "scripts/ai-catalogue/generate.mjs", "--validate", str(directory)],
                       cwd=ROOT, check=True)


def prepare(record, *, offline=False, validate_sdk=False, refresh=False):
    """Publish the small selector only after validating an immutable directory."""
    checked(record)
    snapshot = CACHE / record["sha256"]
    current = CACHE / "release.json"
    repair = False
    cached = snapshot.exists()
    if cached or offline:
        try:
            verify(record, snapshot, validate_sdk)
        except (OSError, ValueError, TypeError, KeyError) as error:
            if not refresh:
                raise ValueError(f"{error}. Run setup with --refresh to repair the cache") from error
            repair = True
    if not cached or repair:
        CACHE.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=CACHE) as temporary:
            stage = Path(temporary) / "snapshot"
            stage.mkdir()
            unpack(record, stage)
            verify(record, stage, validate_sdk)
            if repair:
                for name in LIMITS:
                    (stage / name).replace(snapshot / name)
                verify(record, snapshot, validate_sdk)
            else:
                try:
                    stage.rename(snapshot)
                except OSError:
                    if not snapshot.is_dir():
                        raise
                    # A concurrent setup installed this exact digest first.
                    verify(record, snapshot, validate_sdk)
    if refresh and current.exists():
        try:
            previous = checked(json.loads(current.read_bytes()))
        except (ValueError, TypeError):
            previous = None
        if previous and version(record["tag"]) < version(previous["tag"]):
            raise ValueError("Refusing to downgrade Models. Use --tag for an exact release")
    encoded = json.dumps(record, separators=(",", ":")) + "\n"
    if offline or (current.exists() and current.read_bytes() == encoded.encode()):
        return
    with tempfile.TemporaryDirectory(dir=CACHE) as temporary:
        candidate = Path(temporary) / "release.json"
        candidate.write_bytes(encoded.encode())
        candidate.replace(current)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--refresh", action="store_true", help="resolve the newest stable release")
    mode.add_argument("--check", action="store_true", help="verify the local snapshot offline")
    mode.add_argument("--tag", help="prepare an exact GitHub tag")
    mode.add_argument("--release-file", type=Path, help="replay a build's tag and archive digest")
    parser.add_argument("--validate-sdk", action="store_true", help="check installed SDK compatibility before activation")
    args = parser.parse_args()
    current = CACHE / "release.json"
    if args.release_file:
        record = json.loads(args.release_file.read_bytes())
    elif args.check or (current.exists() and not args.refresh and not args.tag):
        record = json.loads(current.read_bytes())
    else:
        record = resolve(args.tag)
    prepare(record, offline=args.check, validate_sdk=args.validate_sdk, refresh=args.refresh)
    print(f"Models {record['tag']} ({record['sha256']})")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, zipfile.BadZipFile, subprocess.CalledProcessError) as error:
        sys.exit(f"Models setup failed: {error}")
