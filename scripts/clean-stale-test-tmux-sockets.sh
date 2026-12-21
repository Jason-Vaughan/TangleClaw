#!/usr/bin/env bash
#
# Safely remove orphaned test-fixture tmux sockets (#3443): a `__tc_test_*`
# or `tc-test-panes-*` named socket a crashed/killed test left behind in a
# tmux socket directory (`/tmp/tmux-<uid>/`, `/private/tmp/tmux-<uid>/` on
# macOS via the `/tmp` symlink) because its own teardown never ran.
#
# A socket is removed only when BOTH hold: its basename matches
# `lib/tmux-guard.js`'s `ISOLATED_NAME_PREFIXES` (the same allowlist that
# gates `tmux kill-server`, #2946 — read from that module, never
# hand-duplicated here, so the two can't drift) and probing it finds no live
# server answering. A live, in-use test socket is never touched, regardless
# of age. This never runs `tmux kill-server` against anything: a dead
# socket with nothing listening is just an inode, safe to `rm` directly, and
# `kill-server` targeting the real default/TCC socket is the exact
# documented #2929/#2945 incident `lib/tmux-guard.js` exists to prevent.
#
# Usage: scripts/clean-stale-test-tmux-sockets.sh [--apply] [--dir <glob>]
#   Default is a dry run: lists what would be removed. --apply removes it.
#   --dir overrides the socket-directory glob (default: /tmp/tmux-*).

set -euo pipefail

usage() {
  echo "Usage: $0 [--apply] [--dir <socket-dir-glob>]" >&2
  echo "  Default is a dry run (lists candidates). --apply removes confirmed-stale sockets." >&2
}

APPLY=0
DIR_GLOB='/tmp/tmux-*'
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1; shift ;;
    --dir) DIR_GLOB="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Single source of truth for which socket names are test fixtures --
# lib/tmux-guard.js#ISOLATED_NAME_PREFIXES, the same allowlist that gates
# `tmux kill-server` (#2946). Passed via env, never interpolated into the
# JS source string, so a path containing a quote or backslash can't break it.
PATTERN="$(REPO_ROOT="$REPO_ROOT" node -e '
const path = require("path");
const guard = require(path.join(process.env.REPO_ROOT, "lib", "tmux-guard.js"));
process.stdout.write(guard.ISOLATED_NAME_PREFIXES.map((re) => re.source).join("|"));
')"

if [ -z "$PATTERN" ]; then
  echo "clean-stale-test-tmux-sockets: could not load isolated-socket patterns from lib/tmux-guard.js; refusing to scan" >&2
  exit 1
fi

# Even a liveness probe opens a tmux client/PTY briefly. On macOS, fail closed
# before scanning when the finite PTY pool is already close to exhaustion;
# this cleanup helper must never worsen the incident it is meant to repair.
if ! REPO_ROOT="$REPO_ROOT" node -e '
const path = require("path");
const guard = require(path.join(process.env.REPO_ROOT, "lib", "tmux-guard.js"));
const result = guard.evaluatePtyHeadroom();
if (!result.ok) {
  const detail = result.headroom == null
    ? "headroom could not be measured"
    : `${result.headroom} PTYs free (minimum ${result.minimum})`;
  process.stderr.write(`clean-stale-test-tmux-sockets: refusing scan: ${detail}\n`);
  process.exit(1);
}
'; then
  exit 1
fi

# Bounds the liveness probe below. Neither `timeout` nor `gtimeout` ships on
# a stock macOS box, so this is a portable background-and-reap wrapper
# rather than a dependency on either. A probe that neither answers nor
# refuses within this window (a wedged peer accepting the connection but
# never speaking the tmux protocol) is inconclusive, not confirmed dead --
# fails closed to "skip", never to "remove": the cost of leaving a socket
# behind for the next run is nothing, the cost of deleting one still backing
# a live, just-slow server is not.
PROBE_TIMEOUT_TICKS=15  # ~3s at 0.2s/tick
_probe_live() {
  local sock="$1"
  tmux -S "$sock" list-sessions >/dev/null 2>&1 &
  local probe_pid=$!
  local waited=0
  while kill -0 "$probe_pid" 2>/dev/null; do
    if [ "$waited" -ge "$PROBE_TIMEOUT_TICKS" ]; then
      kill -9 "$probe_pid" 2>/dev/null || true
      wait "$probe_pid" 2>/dev/null || true
      return 2
    fi
    sleep 0.2
    waited=$((waited + 1))
  done
  wait "$probe_pid"
}

scanned=0
removed=0
inconclusive=0
shopt -s nullglob
for dir in $DIR_GLOB; do
  [ -d "$dir" ] || continue
  for sock in "$dir"/*; do
    [ -e "$sock" ] || continue
    # Only ever a real socket file whose basename matches the isolated
    # test-fixture allowlist -- never a directory, never `default` or
    # `tangleclaw-tcc-authorized`, never anything else sharing the directory.
    [ -S "$sock" ] || continue
    base="$(basename "$sock")"
    if ! printf '%s' "$base" | grep -Eq "^($PATTERN)"; then
      continue
    fi
    scanned=$((scanned + 1))
    set +e
    _probe_live "$sock"
    probe_status=$?
    set -e
    if [ "$probe_status" -eq 0 ]; then
      # A live server answered -- in use by a running test, never touched.
      continue
    fi
    if [ "$probe_status" -eq 2 ]; then
      echo "skipping (probe inconclusive, did not answer within $((PROBE_TIMEOUT_TICKS * 200))ms): $sock" >&2
      inconclusive=$((inconclusive + 1))
      continue
    fi
    if [ "$APPLY" -eq 1 ]; then
      rm -f "$sock"
      echo "removed stale test socket: $sock"
      removed=$((removed + 1))
    else
      echo "would remove stale test socket: $sock"
    fi
  done
done

if [ "$APPLY" -eq 1 ]; then
  echo "clean-stale-test-tmux-sockets: removed $removed of $scanned matching socket(s) ($inconclusive skipped as inconclusive)"
else
  echo "clean-stale-test-tmux-sockets: $scanned matching socket(s) found, dry run (use --apply to remove; $inconclusive inconclusive)"
fi
