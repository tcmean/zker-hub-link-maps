#!/usr/bin/env bash
# Cuts one or all configured regions out of Geofabrik OSM PBF extracts into OPL files for build-pack.mjs.
# Usage: bash tools/maps/fetch-extract.sh [region-id ...]   (no args = all regions in regions.json)
# Needs: osmium-tool (apt install osmium-tool / brew install osmium-tool), curl, node.
# Data: (c) OpenStreetMap contributors, ODbL.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dl="$here/.cache"
mkdir -p "$dl"

command -v osmium >/dev/null 2>&1 || { echo "osmium-tool is required (sudo apt install osmium-tool or brew install osmium-tool)" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "node is required" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { echo "curl is required" >&2; exit 1; }

md5of() {
  if command -v md5sum >/dev/null 2>&1; then md5sum "$1" | cut -d' ' -f1
  else md5 -q "$1"; fi
}

ensure_extract() {
  local url="$1"
  local file="$dl/$2"
  curl -fsSL -o "$file.md5" "$url.md5"
  local want
  want="$(cut -d' ' -f1 "$file.md5")"
  if [ ! -f "$file" ] || [ "$(md5of "$file")" != "$want" ]; then
    echo "Downloading $2 (resumable, verified by MD5)..." >&2
    # Resume partial downloads (-C -) and auto-reconnect if Geofabrik stalls for 30s
    if ! curl -fL -C - --speed-time 30 --speed-limit 10240 --retry 5 --retry-delay 3 -o "$file" "$url"; then
      echo "Resumed download failed; restarting $2 from scratch..." >&2
      rm -f "$file"
      curl -fL --speed-time 30 --speed-limit 10240 --retry 5 --retry-delay 3 -o "$file" "$url"
    fi
  fi
  if [ "$(md5of "$file")" != "$want" ]; then
    echo "MD5 mismatch on $file; re-downloading cleanly..." >&2
    rm -f "$file"
    curl -fL --speed-time 30 --speed-limit 10240 --retry 5 --retry-delay 3 -o "$file" "$url"
  fi
  [ "$(md5of "$file")" = "$want" ] || { echo "MD5 mismatch on $file" >&2; exit 1; }
  echo "$file"
}

# Read requested regions (or all) from regions.json via node
mapfile -t LINES < <(node -e '
const fs = require("fs");
const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const want = process.argv.slice(2);
const regs = want.length ? cfg.regions.filter(r => want.includes(r.id)) : cfg.regions;
if (!regs.length) { console.error("No matching regions"); process.exit(1); }
for (const r of regs) {
  const ex = cfg.extracts[r.extract];
  // osmium -b takes west,south,east,north; regions.json stores [south,west,north,east]
  const bufBbox = `${r.bounds[1]},${r.bounds[0]},${r.bounds[3]},${r.bounds[2]}`;
  const bgBbox = `${r.bgBox[1]},${r.bgBox[0]},${r.bgBox[3]},${r.bgBox[2]}`;
  console.log([r.id, ex.url, ex.file, r.isoTag, r.iso.join(","), bufBbox, bgBbox].join("|"));
}
' "$here/regions.json" "$@")

for line in "${LINES[@]}"; do
  IFS='|' read -r id url pbfFile isoTag isoList bufBbox bgBbox <<< "$line"
  echo "=== Extracting $id ==="
  pbf="$(ensure_extract "$url" "$pbfFile")"
  out="$dl/osm-$id"
  mkdir -p "$out"
  osmium fileinfo -g header.option.osmosis_replication_timestamp "$pbf" > "$out/osm-date.txt"
  echo "  OSM date: $(cat "$out/osm-date.txt")"

  # Build tags-filter expression for boundary relations
  IFS=',' read -ra isos <<< "$isoList"
  filterArgs=()
  for iso in "${isos[@]}"; do
    filterArgs+=("r/${isoTag}=${iso}")
  done
  osmium tags-filter "$pbf" "${filterArgs[@]}" -o "$out/boundary.osm.pbf" --overwrite

  # Extract buffered bounding box (includes 3-8 km border overlap for seamless border hysteresis)
  osmium extract -b "$bufBbox" "$pbf" -o "$out/region.osm.pbf" --overwrite
  osmium tags-filter "$out/region.osm.pbf" \
    w/highway=motorway,trunk,primary,secondary,tertiary,unclassified,residential,motorway_link,trunk_link,primary_link,secondary_link,tertiary_link \
    nw/highway=speed_camera n/place=city,town nw/aeroway=aerodrome \
    -o "$out/sel.osm.pbf" --overwrite
  osmium add-locations-to-ways "$out/sel.osm.pbf" -o "$out/sel.opl" --overwrite

  # Coastline & borders for mapbg.bin
  osmium extract -b "$bgBbox" "$pbf" -o "$out/bgbox.osm.pbf" --overwrite
  osmium tags-filter "$out/bgbox.osm.pbf" w/natural=coastline -o "$out/coast.osm.pbf" --overwrite
  osmium add-locations-to-ways "$out/coast.osm.pbf" -o "$out/coast.opl" --overwrite
  osmium add-locations-to-ways "$out/boundary.osm.pbf" -o "$out/boundary.opl" --overwrite

  rm -f "$out/region.osm.pbf" "$out/bgbox.osm.pbf" "$out/sel.osm.pbf" "$out/coast.osm.pbf" "$out/boundary.osm.pbf"
  ls -lh "$out"/*.opl
done
echo "Done extracting. Next: node --max-old-space-size=8192 tools/maps/build-pack.mjs $*"
