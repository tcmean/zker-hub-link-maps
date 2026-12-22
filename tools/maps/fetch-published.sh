#!/usr/bin/env bash
# Downloads the published packs and manifest.json (maps-v1) into tools/maps/reference: the "last good" packs a build is
# compared with and keeps. The folder is there only when the whole download worked. Read only.
# Usage: bash tools/maps/fetch-published.sh [region-id ...]   (the ids only name the restart in a failure message)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ref="$here/reference"
part="$here/reference.part"
repo="${GITHUB_REPOSITORY:-tcmean/zker-hub-link-maps}"
read -ra waits <<< "${MAPS_RETRY_WAITS-10 30}"
command -v gh >/dev/null 2>&1 || { echo "gh is required" >&2; exit 1; }
rm -rf "$ref" "$part"

retry() {
    local n=0
    until "$@"; do
        [ "$n" -lt "${#waits[@]}" ] || return 1
        echo "  retrying in ${waits[$n]}s..." >&2
        sleep "${waits[$n]}"
        n=$((n + 1))
    done
}

# The asset names, or nothing when there is no release yet
list_assets() {
    local out
    if out="$(gh release view maps-v1 --repo "$repo" --json assets --jq '.assets[].name' 2>&1)"; then
        assets="$out"
    elif [[ "$out" == *"release not found"* ]]; then
        assets=''
    else
        why="$out"
        return 1
    fi
}

download() {
    rm -rf "$part"
    mkdir -p "$part"
    why="$(gh release download maps-v1 --repo "$repo" -D "$part" -p '*.zip' -p manifest.json 2>&1)" || return 1
    why='manifest.json is not in the release or is not readable'
    node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).packs.length' "$part/manifest.json" 2>/dev/null
}

assets=''
why=''
fail() {
    rm -rf "$part"
    node "$here/failures.mjs" published "$why" "$@"
    exit 1
}
retry list_assets || fail "$@"
if [ -z "$assets" ]; then
    mkdir -p "$ref"
    echo "No published packs yet: tools/maps/reference is empty and the limit check is skipped."
    exit 0
fi
retry download || fail "$@"
mv "$part" "$ref"
echo "Published packs are in tools/maps/reference."
