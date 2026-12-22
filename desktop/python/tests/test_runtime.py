"""Exercise the packaged interpreter and installer offline, without any SDKs."""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

RESOURCES = os.environ.get("GRIDA_DESKTOP_TEST_NATIVE_RESOURCES")


def wheel(path: Path, name: str, requires: str = "") -> Path:
    """Create a local, pure-Python wheel without a build tool or package index."""
    dist = f"{name}-1.0.0.dist-info"
    file = path / f"{name}-1.0.0-py3-none-any.whl"
    with ZipFile(file, "x") as archive:
        archive.writestr(f"{name}.py", "value = 1\n")
        archive.writestr(
            f"{dist}/METADATA",
            f"Metadata-Version: 2.1\nName: {name}\nVersion: 1.0.0\n"
            + (f"Requires-Dist: {requires}\n" if requires else ""),
        )
        archive.writestr(
            f"{dist}/WHEEL",
            "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        )
        archive.writestr(
            f"{dist}/RECORD",
            "".join(f"{item},,\n" for item in archive.namelist())
            + f"{dist}/RECORD,,\n",
        )
    return file


@unittest.skipUnless(RESOURCES, "Requires a native Desktop package")
class RuntimeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.store = self.root / "shared packages"
        self.store.mkdir(mode=0o700)
        self.runtime = self.root / "managed-python"
        self.binding = self.runtime / "package-store"

        def omit_libraries(directory, names):
            if Path(directory).name == "site-packages":
                return set(names) - {"sitecustomize.py", "grida_packages.py"}
            return set()

        shutil.copytree(
            Path(RESOURCES) / "managed-python", self.runtime, ignore=omit_libraries
        )

    def invoke(self, *args, success=True):
        result = subprocess.run(
            [self.runtime / "grida-python", *args],
            cwd=self.root,
            env={"HOME": str(self.root), "PATH": "/usr/bin:/bin"},
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(result.returncode == 0, success, result.stderr)
        return result.stdout if success else result.stderr

    def test_only_the_projected_store_is_used(self):
        package = wheel(self.root, "local_probe")
        self.assertIn("unavailable", self.invoke("install", package, success=False))
        self.invoke("-c", "import json, ssl")
        self.binding.write_text(str(self.store), encoding="utf-8")
        self.invoke("install", package)
        self.assertIn("local-probe\t1.0.0\tshared", self.invoke("list"))
        self.invoke("-c", "import local_probe; assert local_probe.value == 1")
        self.binding.unlink()
        absent = 'import importlib.util; assert importlib.util.find_spec("local_probe") is None'
        self.invoke("-c", absent)
        self.binding.write_text(str(self.store), encoding="utf-8")
        self.invoke("uninstall", "local-probe")
        self.invoke("-c", absent)

    def test_bundled_versions_constrain_direct_and_transitive_installs(self):
        self.binding.write_text(str(self.store), encoding="utf-8")
        # Simulate Desktop starting to bundle a library after it was installed.
        direct = wheel(self.root, "local_probe")
        self.invoke("install", direct)
        site = next(self.runtime.glob("lib/python*/site-packages"))
        info = site / "local_probe-2.0.0.dist-info"
        info.mkdir()
        (info / "METADATA").write_text(
            "Metadata-Version: 2.1\nName: Local-Probe\nVersion: 2.0.0\n"
        )
        (site / "local_probe.py").write_text("value = 2\n")
        indirect = wheel(self.root, "consumer", f"local-probe @ {direct.as_uri()}")
        for package in (direct, indirect):
            with self.subTest(package=package.name):
                error = self.invoke("install", "--upgrade", package, success=False)
                self.assertIn("local-probe==2.0.0", error)
        listing = self.invoke("list")
        self.assertIn("local-probe\t2.0.0\tbundled", listing)
        self.assertNotIn("1.0.0", listing)
        self.assertFalse(list(self.store.rglob("consumer.py")))
        self.invoke("-c", "import local_probe; assert local_probe.value == 2")
