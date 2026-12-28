#!/usr/bin/env bash
# The owner's one-command map pack publisher: validates manifest.json and every <id>.zip (presence, exact size,
# exact SHA-256, exact 4-file zip contents, URL/tag match), then uploads zips first and manifest.json last to
# tcmean/zker-hub-link-maps (maps-v1 release) so in-car clients never see a half-updated manifest.
# OWNER ONLY: agents never run this for real; use --dry-run to rehearse.
# Usage: bash tools/maps/publish-maps.sh [--dir <out-dir>] [--tag <tag>] [--repo <owner/repo>] [--sync-repo] [--sync-only] [--dest <folder>] [--dry-run]
set -euo pipefail

usage() { echo 'Usage: publish-maps.sh [--dir <out-dir>] [--tag <tag>] [--repo <owner/repo>] [--sync-repo] [--sync-only] [--dest <folder>] [--dry-run]' >&2; exit 2; }
fail() { echo "Stopped: $1" >&2; exit 1; }

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repoRoot="$(cd "$here/../.." && pwd)"
outDir="$here/dist"
dest="$HOME/Dev/projects/zker-hub-link-maps"
tag='maps-v1'
ghRepo='tcmean/zker-hub-link-maps'
syncRepo=0
syncOnly=0
dryRun=0

while [ $# -gt 0 ]; do
    case "$1" in
        --dir) [ $# -ge 2 ] || usage; outDir="$2"; shift 2 ;;
        --dest) [ $# -ge 2 ] || usage; dest="$2"; shift 2 ;;
        --tag) [ $# -ge 2 ] || usage; tag="$2"; shift 2 ;;
        --repo) [ $# -ge 2 ] || usage; ghRepo="$2"; shift 2 ;;
        --sync-repo) syncRepo=1; shift ;;
        --sync-only) syncRepo=1; syncOnly=1; shift ;;
        --dry-run) dryRun=1; shift ;;
        *) usage ;;
    esac
done

file_size() {
    stat -c %s "$1" 2>/dev/null || stat -f %z "$1"
}

file_sha256() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    else
        shasum -a 256 "$1" | awk '{print $1}'
    fi
}

pubName='tcmean'
pubEmail='5118651+tcmean@users.noreply.github.com'

# Build a clean staged tree of ONLY the files meant for tcmean/zker-hub-link-maps, then scan it with the same
# secret, forbidden-file, and PII/private-host checks as tools/release/export-public.sh before touching $dest.
stage_and_scan_pipeline() {
    local stage="$1"
    local mdir="$2"

    mkdir -p "$stage/.github/workflows" "$stage/tools/maps" "$stage/tools/osm-limits" "$stage/tools/speed-cameras"
    cp "$repoRoot/LICENSE" "$stage/LICENSE"
    cp "$repoRoot/tools/maps/repo-files/README.md" "$stage/README.md"
    cp "$repoRoot/tools/maps/repo-files/NOTICE" "$stage/NOTICE"
    cp "$repoRoot/tools/maps/repo-files/SECURITY.md" "$stage/SECURITY.md"
    cp "$repoRoot/tools/maps/build-maps.yml" "$stage/.github/workflows/build-maps.yml"

    # Explicit allowlist of pipeline source files (never copies .cache/, dist/, app/, keys, or captures)
    mkdir -p "$stage/tools/maps/outlines"
    for f in regions.json fetch-extract.sh fetch-published.sh build-pack.mjs outline.mjs compare.mjs failures.mjs issue.mjs sources.mjs camera-rules.mjs camera-rules.json outlines/sg.json outlines/ae.json outlines/be.json outlines/dk.json outlines/my.json outlines/nl.json outlines/se.json bench-packs.sh publish-maps.sh build-maps.yml README.md; do
        cp "$repoRoot/tools/maps/$f" "$stage/tools/maps/$f"
    done
    mkdir -p "$stage/tools/maps/last-good"
    cp "$repoRoot/tools/maps/last-good/"*.json "$stage/tools/maps/last-good/"
    # only what the camera list allows at this moment (N10a)
    node "$here/camera-rules.mjs" lists "$stage/tools/maps/last-good" || fail "the kept camera lists cannot be filtered by the camera rules. Nothing was synced."
    cp "$repoRoot/tools/osm-limits/"*.mjs "$stage/tools/osm-limits/"
    cp "$repoRoot/tools/speed-cameras/"*.mjs "$stage/tools/speed-cameras/"
    cat > "$stage/.gitignore" <<'EOF'
tools/maps/dist/
tools/maps/reference/
tools/maps/.cache/
tools/osm-limits/.cache/
tools/speed-cameras/.cache/
EOF

    local problems=()
    while IFS= read -r f; do
        problems+=("forbidden file: ${f#"$stage"/}")
    done < <(find "$stage" \( -name keys.properties -o -name '*.keystore' -o -name '*.jks' -o -name '*.p12' \
        -o -name '*.apk' -o -name '*.jsonl' -o -name '*.pbf' -o -name '*.opl' -o -name '*.zip' \
        -o -name '.env' -o -name '.env.*' \) -type f)

    # Derive personal email/name/host markers from source repo history (same rules as export-public.sh)
    local lowEmail lowName allowedLocal
    lowEmail="$(printf '%s' "$pubEmail" | tr '[:upper:]' '[:lower:]')"
    lowName="$(printf '%s' "$pubName" | tr '[:upper:]' '[:lower:]')"
    case "$lowEmail" in
        *@users.noreply.github.com) allowedLocal="${lowEmail%%@*}"; allowedLocal="${allowedLocal#*+}" ;;
        *) allowedLocal="${lowEmail%%@*}" ;;
    esac
    git -C "$repoRoot" log --all --format='%ae%n%ce' | sort -u | grep -v '^$' \
        | grep -viFx -- "noreply@anthropic.com" | grep -viFx -- "$pubEmail" > "$mdir/emails" || true
    {
        cat "$mdir/emails"
        while IFS= read -r e; do
            local loc="${e%%@*}"
            [ "${#loc}" -lt 4 ] || [ "$(printf '%s' "$loc" | tr '[:upper:]' '[:lower:]')" = "$allowedLocal" ] || printf '%s\n' "$loc"
        done < "$mdir/emails"
    } | sort -u > "$mdir/email"
    git -C "$repoRoot" log --all --format='%an%n%cn' | sort -u | awk -v n="$lowName" 'NF >= 2 && tolower($0) != n' > "$mdir/name"
    {
        git -C "$repoRoot" log --all -p -- '*charge_share_url.txt' | grep -E '^[-+]' || true
        find "$repoRoot" -name charge_share_url.txt -not -path '*/.git/*' -type f -exec cat {} + 2>/dev/null || true
    } | sed -nE 's#^[-+]?[[:space:]]*[a-zA-Z][a-zA-Z0-9+.-]*://([^/:[:space:]]+).*#\1#p' | grep -v -E '(^|\.)github\.io$' | sort -u > "$mdir/hosts" || true
    {
        cat "$mdir/hosts"
        while IFS= read -r h; do
            local first="${h%%.*}" rest="${h#*.}"
            [ "${#first}" -lt 4 ] || [ "$first" = "$h" ] || printf '%s\n' "$first"
            [ "$first" = "$h" ] || [ "$(printf '%s' "$rest" | tr -cd . | wc -c)" -lt 2 ] || printf '%s\n' "$rest"
        done < "$mdir/hosts"
    } | sort -u > "$mdir/host"
    for c in email name host; do grep -v '^$' "$mdir/$c" > "$mdir/$c.f" || true; done

    while IFS= read -r -d '' f; do
        E="$pubEmail" perl -pe 'BEGIN{$e=$ENV{E}} s/\Q$e\E//gi' "$f" > "$mdir/content"
        for c in email name host; do
            if [ -s "$mdir/$c.f" ] && grep -aiqF -f "$mdir/$c.f" "$mdir/content"; then
                problems+=("$c marker found in ${f#"$stage"/}")
            fi
        done
    done < <(find "$stage" -type f -print0)

    if [ "${#problems[@]}" -gt 0 ]; then
        echo "Refusing to sync map repo. Nothing was committed:" >&2
        printf '  %s\n' "${problems[@]}" | sort -u >&2
        exit 1
    fi

    if command -v gitleaks >/dev/null 2>&1; then
        gitleaks detect --no-git -s "$stage" || fail "gitleaks found a secret in staged map repo files."
    fi
}

check_dest_guard() {
    local target="$1"
    [ ! -e "$target" ] || [ -d "$target" ] || fail "$target is not a folder."
    local destReal wtReal
    destReal="$(realpath -m -- "$target")"
    while IFS= read -r wt; do
        wtReal="$(realpath -m -- "$wt")"
        case "$destReal/" in
            "$wtReal"/*) fail "$target is the source repository or inside it." ;;
        esac
        case "$wtReal/" in
            "$destReal"/*) fail "$target contains the source repository." ;;
        esac
    done < <(git -C "$repoRoot" worktree list --porcelain | sed -n 's/^worktree //p')
}

sync_pipeline_repo() {
    local target="$1"
    check_dest_guard "$target"
    local stage mdir
    stage="$(mktemp -d)"
    mdir="$(mktemp -d)"
    trap 'rm -rf "$stage" "$mdir"' RETURN
    stage_and_scan_pipeline "$stage" "$mdir"

    if [ ! -d "$target/.git" ]; then
        gh repo clone "$ghRepo" "$target"
    else
        git -C "$target" pull --ff-only origin main || true
    fi
    find "$target" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
    cp -a "$stage"/. "$target"/
    git -C "$target" add -A
    if [ -n "$(git -C "$target" status --porcelain)" ]; then
        git -C "$target" -c user.name="$pubName" -c user.email="$pubEmail" commit -m "Sync offline map pack pipeline and GitHub Actions workflow"
        git -C "$target" push -u origin main
        echo "Synced pipeline and workflow to $ghRepo ($target)."
    else
        echo "Pipeline repo $ghRepo is already up to date."
    fi
}

# ---- checks ----
if [ "$syncOnly" -eq 1 ] && [ "$dryRun" -eq 1 ]; then
    check_dest_guard "$dest"
    dryStage="$(mktemp -d)"
    dryMdir="$(mktemp -d)"
    trap 'rm -rf "$dryStage" "$dryMdir"' EXIT
    stage_and_scan_pipeline "$dryStage" "$dryMdir"
    fileCount="$(find "$dryStage" -type f | wc -l)"
    echo "Dry run: staged and scanned $fileCount clean file(s) for $ghRepo (0 forbidden files, 0 PII/host markers)."
    (cd "$dryStage" && find . -type f | sort | sed 's|^\./|  |')
    echo "Would sync to $dest and push origin main as $pubName <$pubEmail>."
    exit 0
fi

command -v gh >/dev/null 2>&1 || fail "gh is not installed."
gh auth status >/dev/null 2>&1 || fail "gh is not logged in (gh auth login)."
gh repo view "$ghRepo" >/dev/null 2>&1 || fail "repository $ghRepo is not reachable via gh."

if [ "$syncOnly" -eq 1 ]; then
    echo "About to sync map pipeline & GitHub Actions workflow to $ghRepo (local clone: $dest)."
    printf 'Type "%s" to continue: ' "$ghRepo"
    answer=''
    read -r answer || true
    [ "$answer" = "$ghRepo" ] || fail "'$answer' is not $ghRepo. Nothing was pushed."
    sync_pipeline_repo "$dest"
    exit 0
fi

command -v node >/dev/null 2>&1 || fail "node is not installed."
command -v unzip >/dev/null 2>&1 || fail "unzip is not installed."

manifest="$outDir/manifest.json"
[ -f "$manifest" ] || fail "$manifest is missing. Run tools/maps/build-pack.mjs first."

# Parse and validate manifest.json, outputting one TSV line per pack:
# id <TAB> name <TAB> dataDate <TAB> downloadBytes <TAB> sha256 <TAB> url
packRows="$(node -e '
const fs = require("fs");
const [manifestPath, ghRepo, tag] = process.argv.slice(1);
let m;
try {
    m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
} catch (e) {
    console.error("Invalid JSON in manifest.json: " + e.message);
    process.exit(1);
}
if (m.schemaVersion !== 1 || !Array.isArray(m.packs) || m.packs.length === 0) {
    console.error("manifest.json must have schemaVersion === 1 and a non-empty packs array.");
    process.exit(1);
}
const seen = new Set();
for (const p of m.packs) {
    if (!p.id || !/^[a-z0-9-]+$/.test(p.id)) {
        console.error("Invalid pack id in manifest.json: " + p.id);
        process.exit(1);
    }
    if (seen.has(p.id)) {
        console.error("Duplicate pack id in manifest.json: " + p.id);
        process.exit(1);
    }
    seen.add(p.id);
    if (!p.sha256 || !/^[0-9a-f]{64}$/.test(p.sha256)) {
        console.error("Invalid sha256 for pack " + p.id);
        process.exit(1);
    }
    const wantUrl = `https://github.com/${ghRepo}/releases/download/${tag}/${p.id}.zip`;
    if (p.url !== wantUrl) {
        console.error(`URL mismatch for ${p.id}: got ${p.url}, expected ${wantUrl}`);
        process.exit(1);
    }
    console.log([p.id, p.name || p.id, p.dataDate || 0, p.downloadBytes || 0, p.sha256, p.url].join("\t"));
}
' "$manifest" "$ghRepo" "$tag")" || fail "manifest.json validation failed."

# Regions the build held back or did not build (held.json): their published zips stay, so nothing of theirs is uploaded
held=' '
if [ -f "$outDir/held.json" ]; then
    held="$(node -e '
const fs = require("fs");
const { held: h, kept = [] } = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const listed = new Set(JSON.parse(fs.readFileSync(process.argv[2], "utf8")).packs.map((p) => p.id));
const lost = h.filter((x) => !x.publishedKept && listed.has(x.id)).map((x) => x.id);
if (lost.length) {
    console.error("Held back without the published entry: " + lost.join(", ") + ". Build again with --reference <folder of the published packs>.");
    process.exit(1);
}
process.stdout.write(" " + h.map((x) => x.id).concat(kept).join(" ") + " ");
' "$outDir/held.json" "$manifest")" || fail "held.json: a held-back region would not keep its published entry."
fi

zipFiles=()
summaryLines=()
while IFS=$'\t' read -r id name dataDate wantBytes wantSha url; do
    [ -n "$id" ] || continue
    if [[ "$held" == *" $id "* ]]; then
        summaryLines+=("  $id ($name): not rebuilt, the published pack stays")
        continue
    fi
    zip="$outDir/$id.zip"
    [ -f "$zip" ] || fail "pack zip missing for '$id': $zip"
    gotBytes="$(file_size "$zip")"
    [ "$gotBytes" = "$wantBytes" ] || fail "$id.zip size is $gotBytes bytes, but manifest.json says $wantBytes. Rebuild packs."
    gotSha="$(file_sha256 "$zip")"
    [ "$gotSha" = "$wantSha" ] || fail "$id.zip sha256 does not match manifest.json. Rebuild packs."
    entries="$(unzip -Z1 "$zip" | sort | tr '\n' ' ' | sed 's/ $//')"
    [ "$entries" = "cameras.bin limits.bin mapbg.bin pack.json" ] \
        || fail "$id.zip must contain exactly [cameras.bin limits.bin mapbg.bin pack.json], found: [$entries]"
    zipFiles+=("$zip")
    mb="$(node -e "console.log(($gotBytes / 1048576).toFixed(1))")"
    summaryLines+=("  $id ($name): date=$dataDate, ${mb} MB, sha256=${gotSha:0:12}...")
done <<< "$packRows"

[ "${#zipFiles[@]}" -gt 0 ] || fail "no packs found in $manifest."

releaseExists=0
if gh release view "$tag" --repo "$ghRepo" >/dev/null 2>&1; then
    releaseExists=1
fi

# The zips that stay should be the ones manifest.json describes (R43); one that is not does not stop the others (R49)
uploading=()
for z in "${zipFiles[@]}"; do n="${z##*/}"; uploading+=("${n%.zip}"); done
# The last gate: no finished pack that breaks the camera rules by country is uploaded
node "$here/camera-rules.mjs" check "$outDir" "${uploading[@]}" || fail "a pack breaks the camera rules. Nothing was uploaded."
if [ "$releaseExists" -eq 1 ]; then
    node "$here/failures.mjs" release-check "$ghRepo" "$tag" "$manifest" "${uploading[@]}" || fail "the release cannot be checked. Nothing was uploaded."
fi

manifestSize="$(file_size "$manifest")"
lists="$outDir/last-good-sources.json.gz" # the source lists these packs were built with (R54); not in manifest.json
notes="$(mktemp)"
trap 'rm -f "$notes"' EXIT
{
    echo "Offline map packs for Zker Hub Link (\`$tag\`)."
    echo ""
    echo "Updated $(date -u +%Y-%m-%dT%H:%M:%SZ):"
    printf '%s\n' "${summaryLines[@]}"
} > "$notes"

# ---- dry run ----
if [ "$dryRun" -eq 1 ]; then
    echo "Dry run: all checks passed (${#zipFiles[@]} pack(s), manifest.json $manifestSize bytes)."
    printf '%s\n' "${summaryLines[@]}"
    if [ "$syncRepo" -eq 1 ]; then
        echo "Would run (sync): clone/update $dest, copy tools/maps, tools/osm-limits, tools/speed-cameras, .github/workflows/build-maps.yml, and git push origin main"
    fi
    if [ "$releaseExists" -eq 0 ]; then
        echo "Would run: gh release create $tag --repo $ghRepo --title \"Offline Map Packs ($tag)\" --notes-file <notes>"
    fi
    echo "Would run (1/2, zips first): gh release upload $tag ${zipFiles[*]} --repo $ghRepo --clobber"
    echo "Would run (2/2, manifest last): gh release upload $tag $manifest --repo $ghRepo --clobber"
    [ ! -f "$lists" ] || echo "Would run (after both): gh release upload $tag $lists --repo $ghRepo --clobber"
    if [ "$releaseExists" -eq 1 ]; then
        echo "Would run: gh release edit $tag --repo $ghRepo --notes-file <notes>"
    fi
    exit 0
fi

# ---- confirm ----
echo "About to publish map packs:"
echo "  repo:     $ghRepo"
echo "  release:  $tag ($([ "$releaseExists" -eq 1 ] && echo 'updating existing release' || echo 'creating new release'))"
echo "  packs:    ${#zipFiles[@]}"
printf '%s\n' "${summaryLines[@]}"
echo "  manifest: $manifest ($manifestSize bytes)"
printf 'Type the release tag (%s) to continue: ' "$tag"
answer=''
read -r answer || true
[ "$answer" = "$tag" ] || fail "'$answer' is not $tag. Nothing was uploaded."

# ---- publish (sync repo if requested, then zips first, manifest.json last) ----
if [ "$syncRepo" -eq 1 ]; then
    sync_pipeline_repo "$dest"
fi
if [ "$releaseExists" -eq 0 ]; then
    gh release create "$tag" --repo "$ghRepo" --title "Offline Map Packs ($tag)" --notes-file "$notes"
fi
uploaded=1
gh release upload "$tag" "${zipFiles[@]}" --repo "$ghRepo" --clobber || uploaded=0
[ "$uploaded" -eq 0 ] || gh release upload "$tag" "$manifest" --repo "$ghRepo" --clobber || uploaded=0
if [ "$uploaded" -eq 1 ] && [ -f "$lists" ]; then
    gh release upload "$tag" "$lists" --repo "$ghRepo" --clobber || node "$here/failures.mjs" lists-not-kept
fi
verified=1
node "$here/failures.mjs" release-verify "$ghRepo" "$tag" "$manifest" "${uploading[@]}" || verified=0
if [ "$releaseExists" -eq 1 ] && [ "$uploaded" -eq 1 ]; then
    gh release edit "$tag" --repo "$ghRepo" --notes-file "$notes"
fi
[ "$uploaded" -eq 1 ] && [ "$verified" -eq 1 ] || fail "not everything was published or agrees with the release: see above."
echo "Published ${#zipFiles[@]} map pack(s) and manifest.json to $ghRepo ($tag)."
