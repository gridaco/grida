"""Exercise a full stand-alone build with the verified CI archive cache."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

distribution = Path(__file__).resolve().parents[1] / "distribution"
build = [sys.executable, "-I", distribution / "build.py"]


@unittest.skipIf(sys.platform == "win32", "Desktop Python targets macOS and Linux")
class StandaloneDistribution(unittest.TestCase):
    def test_stage_without_sdk_or_external_engine(self):
        with tempfile.TemporaryDirectory(prefix="Python resources ") as folder:
            root = Path(folder) / "managed-python"
            subprocess.run([*build, "stage", folder], check=True, umask=0o002)
            for directory in (root, *root.rglob("*/")):
                self.assertEqual(directory.stat().st_mode & 0o777, 0o755, directory)
            subprocess.run([*build, "verify", folder], check=True)
            launcher = root / "grida-python"
            self.assertNotIn("GRIDA_FX_", launcher.read_text())
            script = """
from importlib.util import find_spec
import csv, json, os, sys
assert sys.flags.isolated and sys.executable == os.environ['GRIDA_PYTHON']
assert find_spec("nothing") is None and find_spec("grida") is None
assert find_spec("PIL") is None
print(json.dumps(next(csv.reader(["title,amount"]))))
"""
            output = subprocess.check_output(
                [launcher, "-c", script],
                env={"HOME": folder, "PATH": "", "PYTHONHOME": os.devnull},
                text=True,
            )
            self.assertEqual(json.loads(output), ["title", "amount"])
            self.assertIn(
                "Package", subprocess.check_output([launcher, "list"], text=True, env={})
            )
            (root / "lib").chmod(0o775)
            result = subprocess.run(
                [*build, "verify", folder], capture_output=True, text=True
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Unsafe Python resource", result.stderr)


if __name__ == "__main__":
    unittest.main()
