---
name: desktop-python
description: Run local Python scripts with grida-python, automate batch edits and data processing, or install and manage Python packages from PyPI in Grida Desktop.
---

## Run a script

Use `exec_command` in the project directory. Run `grida-python script.py`
for a saved script or `grida-python -c 'print(2 + 2)'` for a quick check.
Use Act mode with `read_write` access when the script creates files.
Keep reusable scripts and their inputs in the project. Check the generated
output before reporting success.

Grida's interpreter ignores shell Python settings, virtual environments
and system user packages. The script directory is absent from the default
import path. For a multi-file script, add the required project directory
explicitly. Leave system Python and project environments alone unless the
user asks to use them.

## Manage packages

Run `grida-python list` to see bundled libraries and packages installed
for this user. Bundled versions take precedence and stay fixed until a
Desktop update. Changes to extra packages affect all Grida workspaces
for this user on this computer.

When a library is missing and the `python-packages` directory is available,
use a separate Act `exec_command` with that directory and `read_write`
access. For example, install NumPy with

```json
{
  "directory": "python-packages",
  "access": "read_write",
  "cmd": "grida-python install numpy"
}
```

Only compatible prebuilt wheels are supported. Grida reviews the package
command and network destinations. Use the same directory and access for
`grida-python install --upgrade numpy` or `grida-python uninstall numpy`.
Return to the project directory and verify the import with
`grida-python -c 'import numpy; print(numpy.__version__)'`.
