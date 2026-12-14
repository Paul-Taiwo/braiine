#!/usr/bin/env bash
set -euo pipefail
# Delegate to the root-level migration script
cd "$(dirname "$0")/../../.."
exec bash scripts/migrate_up.sh "$@"
