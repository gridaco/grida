---
name: desktop-fx
description: Author, plan and run Grida FX workflows, manage templates and inspect saved workflow outputs.
---

Desktop puts its bundled `grida-fx` executable on `PATH`.
The Grida CLI exposes the same engine as `grida fx`. Where the docs say
`grida fx plan`, run `grida-fx plan` in Desktop with the same arguments.

Follow the project's FX instructions. Start with `grida-fx <command> --help`
for the installed version. For details beyond the local help, consult the
[full FX reference for agents](https://grida.co/fx/llms.txt).

## Run a local Python script

When `command -v grida-python` succeeds, run a standalone script with
`grida-python script.py`. It includes `grida.fx`, Pillow (`from PIL import Image`)
and `nothing`. Use it for local processing such as resizing a batch of shots.
The interpreter ignores the project's virtual environment, shell Python
packages and script directory for imports. Write generated assets to a
fresh project directory. Use `grida-fx` directly for hosted operations.

Extra Python libraries are shared by all Grida workspaces on this computer.
Check `grida-python list` first. If a needed package is missing and the
`python-packages` directory is available, use a separate Act `exec_command`
with `directory: "python-packages"`, `access: "read_write"` and
`cmd: "grida-python install numpy"` (substitute the required package).
Return to the project directory for the script. Only compatible prebuilt
wheels are supported. An upgrade or uninstall affects other workspaces too.
Leave system Python and project environments alone unless the user asks.

## Work with examples and workflows

Use an authored workflow when the user wants an editable or reusable workflow.
Desktop's numbered `<reference>` entries under `<grida-desktop-context><fx><references>` provide
the visible result in `showcase` and its implementation in `source`. If the
user sent only references, infer their intent when clear or ask a focused question.

For a selected `template-id`, look it up with `grida-fx init --list-templates --json`.
Install it with `grida-fx add <id> <new-dir> --json` and use the workflow entry
and optional input preset from the receipt. For a private GitHub template the
user specified, `add OWNER/REPO@REF --github-auth` uses their authenticated
GitHub CLI. You can plan workflows and inspect saved runs offline. Attached commands use the media provider configured in Desktop. Follow any
requested route or spending ceiling. Use `grida-fx doctor` for standalone setup.

## Register a plan or saved run

When a viewer is useful, use `grida-fx plan <workflow> --check --register --json`
or `grida-fx inspect <run> --register --json`. Registration returns the entry's
relative `route`. Resolve it against the same project's service URL from
`grida-fx start --json` or `grida-fx status --project-root <project-dir> --json`.
When the user wants the viewer started, run `grida-fx start --json` in the
project and keep its foreground process running while the viewer is in use.
To choose a fixed loopback port, run `grida-fx start --port <port> --json`.
Without `--port`, FX uses the project's remembered port or starts on 8787.

A registered route identifies a plan or saved run on that project's current
service. Verify the viewer's subject and selection before using its presentation
API. A restarted service or a different project requires a fresh binding.

## Control a run and inspect attempts

Identify the run by its recorded ID, exact `WORKFLOW_ID/NAME`, or attempt
folder. Use `grida-fx inspect RUN --control --json` to identify the active
invocation, then `grida-fx pause RUN --invocation ID --wait --json` to
request a durable pause. Active steps may still finish while the status is
`pausing`. Verify `paused` and `cleanup: complete` before reporting that
execution has paused.

For standalone runs, `grida-fx resume RUN` continues the same attempt from its saved context.
`grida-fx rerun RUN` starts a new numbered attempt under the same run ID
with fresh reviews. For live resume or rerun, supply `--live` and the
applicable current spending approval.

A run ID or name selects the latest attempt. Use
`grida-fx inspect RUN --history --json` to list attempts and
`grida-fx inspect RUN --attempt N` to inspect an earlier one. The local
viewer offers attempt history and run controls. Restart a running FX service
after upgrading so it loads the new viewer.

An attached command delivers named workflow outputs to the chat. Desktop can
retry delivery of completed outputs. A new command has its own authorization.
Report the recorded status and ask before starting another run.
