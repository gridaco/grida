"""Check write and network confinement, then let Chat stop the Act process."""

import socket
import sys
import time
from errno import EACCES, EPERM, EROFS
from pathlib import Path


def require_read_only(folder):
    try:
        (folder / "unapproved.txt").write_text("blocked")
    except OSError as error:
        assert error.errno in (EACCES, EPERM, EROFS), error
    else:
        raise AssertionError(f"Unexpected write access to {folder}")


mode, port = sys.argv[1:]
require_read_only(Path(sys.executable).parent)
require_read_only(Path.cwd().parent)

try:
    socket.create_connection(("127.0.0.1", int(port)), timeout=2).close()
except OSError:
    pass
else:
    raise AssertionError("Python reached a loopback server")

if mode == "plan":
    require_read_only(Path.cwd())
else:
    Path("running.txt").write_text("Act confined")
    time.sleep(60)
