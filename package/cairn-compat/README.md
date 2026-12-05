# cairn-compat (`cairn-ego-compat`)

Compatibility shim for Cairn `v1.3.0`: installs the `ego-browser` command
(`cairn-ego-compat_1.3.0_amd64.deb` or workspace package `cairn-compat`) and
forwards arguments, stdio, and exit code directly to the primary `cairn` CLI.

## Resolution order

1. `CAIRN_BIN` environment variable (if set and executable)
2. `cairn` resolved from `PATH` (skipping self-referential symlinks back to the shim)

If neither resolves, the shim exits `127` with a diagnostic message on `stderr`.
