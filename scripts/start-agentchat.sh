#!/usr/bin/env bash
# Provider-neutral room launcher. Agents run their own wake workers.
set -euo pipefail
umask 077
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd -- "$root"
exec node launch.ts "$@"
