"""GRIDA-SEC-004 — expose shared libraries only to the managed launcher."""

import os
import sys

if os.environ.get("GRIDA_FX_PYTHON") == sys.executable:
    from grida_packages import available, packages

    # Preserve the bundled SDKs and skip executable .pth hooks from downloads.
    if available() and packages.is_dir():
        sys.path.append(str(packages))
