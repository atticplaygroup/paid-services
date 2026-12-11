#!/usr/bin/env sh
set -eu
# Install the caller's selected engine; all keeps the complete browser set.
case "${1:-all}" in
  chromium) set -- chromium ;;
  chrome) set -- chromium chrome ;;
  firefox) set -- firefox ;;
  edge) set -- msedge ;;
  webkit) set -- webkit ;;
  all) set -- chromium chrome msedge firefox webkit ;;
  *) echo "Unsupported pApp browser: $1" >&2; exit 2 ;;
esac
bun x playwright install --with-deps "$@"
