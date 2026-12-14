#!/usr/bin/env bash
set -euo pipefail

exec node "$(dirname "${BASH_SOURCE[0]}")/build-libghostty-wasm.mjs" --rebuild "$@"
