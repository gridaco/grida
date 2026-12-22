"""GRIDA-SEC-004 — expose shared libraries only to the managed launcher."""

import os
import sys

if os.environ.get("GRIDA_PYTHON") == sys.executable:
    from grida_packages import shared_packages

    # Preserve bundled modules and skip executable .pth hooks from downloads.
    packages = shared_packages()
    if packages and packages.is_dir():
        sys.path.append(str(packages))
