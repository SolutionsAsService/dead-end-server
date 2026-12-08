#!/bin/sh
# Copy the browser build of DEAD END into public/play/ and record which game build it is.
#   scripts/sync-game.sh [path-to-dead-end]     (default ../dead-end)
# The game builds its web files with scripts/build_web.sh into build/web/. The server serves them at /play/ and reads them per request,
# so a new build needs no restart.
set -e
SRC="${1:-../dead-end}"; HERE="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$SRC/build/web/index.html" ] || { echo "no web build at $SRC/build/web (run scripts/build_web.sh in the game first)" >&2; exit 1; }
rm -rf "$HERE/public/play"; mkdir -p "$HERE/public/play"; cp -r "$SRC/build/web/." "$HERE/public/play/"
( cd "$HERE/public/play" && find . -type f | sort | xargs sha256sum > "$HERE/vendor/PLAY.sha256" )
{ echo "game commit: $(git -C "$SRC" rev-parse HEAD 2>/dev/null || echo unknown)"; echo "files: $(find "$HERE/public/play" -type f | wc -l)"; } > "$HERE/vendor/SOURCE"
cat "$HERE/vendor/SOURCE"
