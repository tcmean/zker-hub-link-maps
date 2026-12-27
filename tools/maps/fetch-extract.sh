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

# Notes why the region being extracted failed (failures.mjs holds the advice for each type) and stops it
fail_as() {
  node "$here/failures.mjs" record "$dl/failed-$id.json" "$1" "$2"
  echo "$2" >&2
  exit 1
}

# A map-data file: up to 15 minutes of waiting for a refused server, with growing waits (DECISIONS R58); a 404 stops at once.
# A transfer that breaks is resumed, 3 times at most, and its time is not waiting (R60). Once one file of a server
# has been given up, its other files get one try, so that a run does not wait out every one of them.
rm -f "$dl"/gave-up-*
waits=(30 60 120 180)
limit=900
fetch() { # <url> <file> <curl options...>
  local url="$1" out="$2"
  shift 2
  local host="${url#*//}"
  local gave="$dl/gave-up-${host%%/*}"
  local n=0 waited=0 resumed=0 rc code wait
  while :; do
    rc=0
    code="$(curl "$@" -w '%{http_code}' -o "$out" "$url")" || rc=$?
    [ "$rc" -ne 0 ] || return 0
    case "$rc" in 22|33|36) rm -f "$out" ;; esac # a file the server will not resume is started again
    [ "$code" != 404 ] || { echo "  $url answered 404: not tried again" >&2; return 1; }
    case "$rc:$code" in
      22:* | 33:* | 36:*) ;;
      *:200 | *:206) # the server answered and the transfer then broke
        [ "$resumed" -lt 3 ] || return 1
        resumed=$((resumed + 1))
        echo "  the transfer broke (curl $rc): resuming..." >&2
        sleep 10
        continue ;;
    esac
    [ ! -e "$gave" ] || return 1
    [ "$waited" -lt "$limit" ] || { : > "$gave"; return 1; }
    wait="${waits[n < ${#waits[@]} ? n : ${#waits[@]} - 1]}"
    [ "$wait" -le $((limit - waited)) ] || wait=$((limit - waited))
    waited=$((waited + wait))
    echo "  retrying in ${wait}s..." >&2
    sleep "$wait"
    n=$((n + 1))
  done
}

# Resumes a partial file and gives up on a stall of 30 s
download() {
  fetch "$2" "$1" -fL -C - --connect-timeout 20 --speed-time 30 --speed-limit 10240
}

ensure_extract() {
  local url="$1"
  local file="$dl/$2"
  fetch "$url.md5" "$file.md5" -fsSL --connect-timeout 20 --max-time 30 || fail_as download "could not download $2.md5"
  local want
  want="$(cut -d' ' -f1 "$file.md5")"
  if [ ! -f "$file" ] || [ "$(md5of "$file")" != "$want" ]; then
    echo "Downloading $2 (resumable, verified by MD5)..." >&2
    download "$file" "$url" || fail_as download "could not download $2"
  fi
  if [ "$(md5of "$file")" != "$want" ]; then
    echo "MD5 mismatch on $file; re-downloading cleanly..." >&2
    rm -f "$file"
    download "$file" "$url" || fail_as download "could not download $2"
  fi
  [ "$(md5of "$file")" = "$want" ] || fail_as checksum "$2 does not match its MD5"
  echo "$file"
}

node "$here/failures.mjs" check-ids "$@"

# Read requested regions (or all) from regions.json via node
mapfile -t LINES < <(node -e '
const fs = require("fs");
const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const want = process.argv.slice(2);
const regs = want.length ? cfg.regions.filter(r => want.includes(r.id)) : cfg.regions;
if (!regs.length) { console.error("No matching regions"); process.exit(1); }
for (const r of regs) {
  // the own extract first, then those of the neighbours whose roads are in the box (more-regions N22)
  const ex = [].concat(r.extract).map(k => cfg.extracts[k]);
  // osmium -b takes west,south,east,north; regions.json stores [south,west,north,east]
  const bufBbox = `${r.bounds[1]},${r.bounds[0]},${r.bounds[3]},${r.bounds[2]}`;
  const bgBbox = `${r.bgBox[1]},${r.bgBox[0]},${r.bgBox[3]},${r.bgBox[2]}`;
  console.log([r.id, ex.map(e => e.url).join(" "), ` ${ex.map(e => e.file).join(" ")} `, r.isoTag, r.iso.join(","), bufBbox, bgBbox, r.sgOutline ? 1 : 0, r.neighbours?.length ? [r.countryCode, ...r.neighbours].join(",") : ""].join("|"));
}
' "$here/regions.json" "$@")

# The three cuts that are taken from every extract of a region: <extract> <out file>
cut_roads() {
  # Extract buffered bounding box (includes 3-8 km border overlap for seamless border hysteresis)
  osmium extract -b "$bufBbox" "$1" -o "$2.region.osm.pbf" --overwrite
  osmium tags-filter "$2.region.osm.pbf" \
    w/highway=motorway,trunk,primary,secondary,tertiary,unclassified,residential,motorway_link,trunk_link,primary_link,secondary_link,tertiary_link \
    nw/highway=speed_camera n/place=city,town nw/aeroway=aerodrome \
    -o "$2" --overwrite
  rm -f "$2.region.osm.pbf"
}
cut_countries() {
  osmium tags-filter "$1" "${codes[@]/#/r/ISO3166-1=}" -o "$2" --overwrite
}
cut_coast() {
  osmium extract -b "$bgBbox" "$1" -o "$2.bgbox.osm.pbf" --overwrite
  osmium tags-filter "$2.bgbox.osm.pbf" w/natural=coastline -o "$2" --overwrite
  rm -f "$2.bgbox.osm.pbf"
}

# Takes a cut from each of the region's extracts and joins them: an object in two is there once, in its newest version
# (osmium merge keeps every version, time-filter the newest): <out file> <cut>
from_each() {
  if [ "${#pbfs[@]}" -eq 1 ]; then
    "$2" "${pbfs[0]}" "$1"
    return
  fi
  local k parts=()
  for k in "${!pbfs[@]}"; do
    "$2" "${pbfs[k]}" "$1.$k.osm.pbf"
    parts+=("$1.$k.osm.pbf")
  done
  osmium merge "${parts[@]}" -o "$1.all.osm.pbf" --overwrite
  osmium time-filter "$1.all.osm.pbf" -o "$1" --overwrite
  rm -f "${parts[@]}" "$1.all.osm.pbf"
}

extract_region() {
  IFS='|' read -r id urls pbfFiles isoTag isoList bufBbox bgBbox sgOutline countries <<< "$1"
  echo "=== Extracting $id ==="
  out="$dl/osm-$id"
  mkdir -p "$out"
  # An older extract must not be built as if it were this run's
  rm -f "$out/sel.opl" "$out/sg-outline.opl" "$out/countries.opl" "$dl/failed-$id.json"
  # All extracts first: with one missing the region fails, never a pack with a hole in it
  read -ra url <<< "$urls"
  read -ra file <<< "$pbfFiles"
  pbfs=()
  dates=()
  for k in "${!url[@]}"; do
    one="$(ensure_extract "${url[k]}" "${file[k]}")"
    pbfs+=("$one")
    one="$(osmium fileinfo -g header.option.osmosis_replication_timestamp "$one")"
    dates+=("$one")
  done
  pbf="${pbfs[0]}"
  # The pack's data date is that of its oldest extract
  printf '%s\n' "${dates[@]}" | sort | sed -n 1p > "$out/osm-date.txt"
  echo "  OSM date: $(cat "$out/osm-date.txt")"

  # Build tags-filter expression for boundary relations
  IFS=',' read -ra isos <<< "$isoList"
  filterArgs=()
  for iso in "${isos[@]}"; do
    filterArgs+=("r/${isoTag}=${iso}")
  done
  osmium tags-filter "$pbf" "${filterArgs[@]}" -o "$out/boundary.osm.pbf" --overwrite

  from_each "$out/sel.osm.pbf" cut_roads
  osmium add-locations-to-ways "$out/sel.osm.pbf" -o "$out/sel.opl.part" -f opl --overwrite

  # Singapore's whole border, maritime pieces included, for the test of which roads are in Singapore
  if [ "$sgOutline" = 1 ]; then
    osmium tags-filter "$pbf" r/ISO3166-1=SG -o "$out/sg-outline.osm.pbf" --overwrite
    osmium add-locations-to-ways "$out/sg-outline.osm.pbf" -o "$out/sg-outline.opl" --overwrite
    rm -f "$out/sg-outline.osm.pbf"
  fi

  # The borders of the own country and its neighbours, for a region with land neighbours: which cameras may be in its pack
  # (camera-rules.mjs)
  if [ -n "$countries" ]; then
    IFS=',' read -ra codes <<< "$countries"
    from_each "$out/countries.osm.pbf" cut_countries
    osmium add-locations-to-ways "$out/countries.osm.pbf" -o "$out/countries.opl" --overwrite
    rm -f "$out/countries.osm.pbf"
  fi

  # Coastline & borders for mapbg.bin
  from_each "$out/coast.osm.pbf" cut_coast
  osmium add-locations-to-ways "$out/coast.osm.pbf" -o "$out/coast.opl" --overwrite
  osmium add-locations-to-ways "$out/boundary.osm.pbf" -o "$out/boundary.opl" --overwrite

  rm -f "$out/sel.osm.pbf" "$out/coast.osm.pbf" "$out/boundary.osm.pbf"
  mv "$out/sel.opl.part" "$out/sel.opl"
  ls -lh "$out"/*.opl
}

# A region that fails is left without sel.opl, so build-pack.mjs holds it back; the others are still extracted
failed=()
for i in "${!LINES[@]}"; do
  line="${LINES[i]}"
  id="${line%%|*}"
  rm -f "$dl/failed-$id.json"
  set +e
  { (set -e; extract_region "$line") 2>&1 1>&3 | tee "$dl/extract.log" >&2; rc=${PIPESTATUS[0]}; } 3>&1
  set -e
  # A GitHub machine has 14 GB of disk: an extract goes once the last region of this run that reads it is cut (N17.6)
  IFS='|' read -r _ _ pbfFiles _ <<< "$line"
  for f in $pbfFiles; do
    if [ -n "${GITHUB_ACTIONS:-}" ] && [[ "${LINES[*]:i+1}" != *" $f "* ]]; then
      rm -f "$dl/$f" "$dl/$f.md5"
    fi
  done
  [ "$rc" -eq 0 ] && continue
  failed+=("$id")
  [ -f "$dl/failed-$id.json" ] || node "$here/failures.mjs" record "$dl/failed-$id.json" other "$(tail -n 1 "$dl/extract.log")"
done
rm -f "$dl/extract.log"
if [ "${#failed[@]}" -gt 0 ]; then
  echo "FAILED to extract: ${failed[*]}" >&2
  node "$here/failures.mjs" extract-report "$dl" "${failed[@]}"
  exit 1
fi
echo "Done extracting. Next: node --max-old-space-size=8192 tools/maps/build-pack.mjs $*"
