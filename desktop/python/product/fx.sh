# GRIDA-SEC-004 — Desktop projects the SDK only with a matching FX command.
unset GRIDA_FX_BIN GRIDA_FX_PYTHON
if [ -f "$site_packages/grida/fx/__init__.py" ]; then
  case "$root" in
    */runtime/grida-python) GRIDA_FX_BIN="${root%/runtime/grida-python}/bin/grida-fx" ;;
    *) GRIDA_FX_BIN="${root%/*}/bundled-programs/bin/grida-fx" ;;
  esac
  export GRIDA_FX_BIN GRIDA_FX_PYTHON="$GRIDA_PYTHON"
fi
