"""Exercise release choice and activation without network or a real checkout cache."""

import hashlib
import io
import json
import subprocess
import tempfile
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from unittest.mock import patch

import setup


def release(tag, *, draft=False, prerelease=False):
    return {
        "tag_name": tag,
        "draft": draft,
        "prerelease": prerelease,
        "assets": [{"name": f"grida-models-{tag}.zip", "digest": "sha256:" + "a" * 64}],
    }


def bundle(tag, corrupt=None, *, schema=2, missing=False):
    models = {"$schema": setup.SCHEMAS["models.json"]}
    if not missing:
        for family, ids in setup.installed_ids():
            models[family] = {key: {"id": key} for key in ids}
    files = {
        "models.json": json.dumps(models).encode(),
        "agents.json": b'{"$schema":"https://grida.co/schemas/ai-agents-v2.json","agents":{}}',
    }
    manifest = {"name": "grida-models", "schema_version": schema, "version": tag, "files": {}}
    archive = io.BytesIO()
    root = f"grida-models-{tag}"
    with zipfile.ZipFile(archive, "w") as output:
        for name, data in files.items():
            manifest["files"][name] = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
            if name == corrupt:
                data = data.replace(b"v2", b"v3")
            output.writestr(f"{root}/catalogue/{name}", data)
        output.writestr(f"{root}/manifest.json", json.dumps(manifest))
        output.writestr(f"{root}/LICENSE", "MIT")
    data = archive.getvalue()
    return {"tag": tag, "sha256": hashlib.sha256(data).hexdigest()}, data


class ModelsSetup(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cache = self.root / "cache"
        self.current = self.cache / "release.json"
        self.enterContext(patch.object(setup, "CACHE", self.cache))
        self.download = self.enterContext(patch.object(setup, "download"))

    def test_highest_stable_v2_across_pages(self):
        first = [
            release("v2.20261220.9"),
            release("v2.20261221.0", draft=True),
            release("v2.20261222.0", prerelease=True),
            release("v2.20261223.0-rc.1"),
        ] + [release("v3.20261224.0")] * 96
        second = [release("v2.20261220.10"), release("v2.20261219.99")]
        self.download.side_effect = [json.dumps(page) for page in (first, second)]
        self.assertEqual(setup.resolve(), {"tag": "v2.20261220.10", "sha256": "a" * 64})
        self.assertEqual(
            [call.args[0] for call in self.download.call_args_list],
            [f"{setup.RELEASES}?per_page=100&page={page}" for page in (1, 2)],
        )

    def test_exact_tag_must_be_published_and_have_a_digest(self):
        tag = "v2.20261220.9"
        row = release(tag)
        self.download.return_value = json.dumps(row)
        self.assertEqual(setup.resolve(tag), {"tag": tag, "sha256": "a" * 64})
        self.assertEqual(self.download.call_args.args[0], f"{setup.RELEASES}/tags/{tag}")
        row["assets"][0]["digest"] = None
        for invalid in (row, release(tag, draft=True), release("v2.20261220.10")):
            self.download.return_value = json.dumps(invalid)
            with self.assertRaises(ValueError):
                setup.resolve(tag)

    def install(self, tag):
        record, self.download.return_value = bundle(tag)
        setup.prepare(record)
        return record

    def test_bad_archive_or_member_cannot_replace_current_release(self):
        previous = self.install("v2.20261219.0")
        for member in (None, "models.json", "agents.json"):
            with self.subTest(member=member):
                record, self.download.return_value = bundle("v2.20261220.0", corrupt=member)
                if member is None:
                    record["sha256"] = "0" * 64
                with self.assertRaises(ValueError):
                    setup.prepare(record)
                self.assertFalse((self.cache / record["sha256"]).exists())
                self.assertEqual(json.loads(self.current.read_bytes()), previous)

    def test_incompatible_or_interrupted_activation_keeps_previous_release(self):
        previous = self.install("v2.20261219.0")
        record, self.download.return_value = bundle("v2.20261220.0")
        failure = subprocess.CalledProcessError(1, "node")
        with patch.object(subprocess, "run", side_effect=failure):
            with self.assertRaises(subprocess.CalledProcessError):
                setup.prepare(record, validate_sdk=True)
        self.assertFalse((self.cache / record["sha256"]).exists())
        with patch.object(Path, "replace", side_effect=InterruptedError):
            with self.assertRaises(InterruptedError):
                setup.prepare(record)
        self.assertEqual(json.loads(self.current.read_bytes()), previous)
        setup.prepare(previous, offline=True)

    def test_native_check_rejects_incompatible_schema_and_missing_models(self):
        previous = self.install("v2.20261219.0")
        for options in ({"schema": "2"}, {"missing": True}):
            record, self.download.return_value = bundle("v2.20261220.0", **options)
            with self.assertRaises((ValueError, KeyError)):
                setup.prepare(record)
            self.assertEqual(json.loads(self.current.read_bytes()), previous)

    def test_refresh_repairs_corruption_but_never_silently_downgrades(self):
        older = self.install("v2.20261219.0")
        newer = self.install("v2.20261220.0")
        with self.assertRaisesRegex(ValueError, "downgrade"):
            setup.prepare(older, refresh=True)
        self.assertEqual(json.loads(self.current.read_bytes()), newer)
        (self.cache / newer["sha256"] / "models.json").write_bytes(b"{}")
        self.current.write_bytes(b"malformed")
        setup.prepare(newer, refresh=True)
        self.assertEqual(json.loads(self.current.read_bytes()), newer)
        setup.prepare(newer, offline=True)

    def test_concurrent_installs_share_one_complete_snapshot(self):
        record, data = bundle("v2.20261220.0")
        both_downloading = Barrier(2, timeout=5)

        def download(url, limit):
            both_downloading.wait()
            return data

        self.download.side_effect = download
        with ThreadPoolExecutor(max_workers=2) as workers:
            list(workers.map(setup.prepare, [record, record]))
        self.assertEqual(json.loads(self.current.read_bytes()), record)
        self.assertEqual(set(self.cache.iterdir()), {self.current, self.cache / record["sha256"]})
        setup.prepare(record, offline=True)

    def test_exact_replay_and_offline_check_never_resolve_a_newer_version(self):
        original = self.install("v2.20261219.0")
        saved = self.root / "saved.json"
        saved.write_bytes(self.current.read_bytes())
        self.install("v2.20261220.0")
        self.download.reset_mock()
        for args in (["--release-file", str(saved)], [], ["--check"]):
            with patch("sys.argv", ["setup.py", *args]), patch("builtins.print"):
                setup.main()
            self.assertEqual(json.loads(self.current.read_bytes()), original)
        (self.cache / original["sha256"] / "models.json").write_bytes(b"{}")
        with self.assertRaises(ValueError):
            setup.prepare(original, offline=True)
        self.download.assert_not_called()
