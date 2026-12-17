#!/bin/sh
set -eu

if ! command -v node >/dev/null 2>&1; then
  echo "One Brain needs Node 22 or newer. Install it from https://nodejs.org and run this again." >&2
  exit 1
fi

version=$(node --version)
version=${version#v}
major=${version%%.*}
if ! [ "$major" -ge 22 ] 2>/dev/null; then
  echo "One Brain needs Node 22 or newer, and this computer has Node $version. Get Node 22 from https://nodejs.org and run this again." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "One Brain installs with npm, and npm was not found. Install Node 22 from https://nodejs.org, which includes npm, and run this again." >&2
  exit 1
fi

if ! npm install -g one-brain; then
  echo "The install failed. A permissions error usually means npm's global folder needs fixing: see https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally." >&2
  exit 1
fi

echo "One Brain is installed. Run this next:"
echo "one-brain"
