#!/usr/bin/env bash
# Publish a release to orhanbal/wecommander-releases, the public repository the
# apps and installers download from (this repository's code is closed).
#
#   scripts/mirror-release.sh TAG TITLE NOTES_FILE FILE...
#
# Creates TAG there, or, when it exists (the fixed *-latest tags), replaces its
# files and notes. Needs GH_TOKEN with Contents read and write on that
# repository (the RELEASES_TOKEN secret).
set -euo pipefail
REPO="${RELEASES_REPO:-orhanbal/wecommander-releases}"
tag="$1"; title="$2"; notes="$3"; shift 3
[ "$#" -gt 0 ] || { echo "no files for $tag" >&2; exit 2; }
if gh release view "$tag" --repo "$REPO" >/dev/null 2>&1; then
  gh release upload "$tag" "$@" --clobber --repo "$REPO"
  gh release edit "$tag" --repo "$REPO" --title "$title" --notes-file "$notes"
else
  gh release create "$tag" "$@" --repo "$REPO" --title "$title" --prerelease --notes-file "$notes"
fi
echo "published $tag to $REPO"
