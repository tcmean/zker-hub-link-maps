# Offline Map Packs Pipeline (`tools/maps/`)

Builds regional downloadable offline map packs (`.zip` + `manifest.json`) for Zker Hub Link using Geofabrik `.osm.pbf` extracts and `osmium-tool` (based on the Australian map preparation pipeline contributed by Michael Wilson from the ZEEKR 7X Australia Facebook group).

## Regions (`regions.json`)
- **Singapore & Malaysia:** `sg`, `my-peninsular`, `my-east` (Sabah, Sarawak & Labuan)
- **Australia:** `au-vic`, `au-nsw` (incl. ACT), `au-qld`, `au-wa`

Each pack zip contains 4 flat files: `pack.json`, `limits.bin` (v4), `cameras.bin` (v2), and `mapbg.bin` (v1), clipped with a 3–8 km border overlap buffer for seamless border crossing.

## Usage (from repo root)

Requires `osmium-tool` (`sudo apt install osmium-tool` or `brew install osmium-tool`), `node` (v20+), `curl`, and `zip`.

```bash
# 1. Download Geofabrik extracts (cached & MD5-verified) and cut OPL files
bash tools/maps/fetch-extract.sh          # all regions, or pass e.g. au-vic sg

# 2. Build zipped packs + manifest.json into tools/maps/dist/
node --max-old-space-size=8192 tools/maps/build-pack.mjs

# 3. Benchmark parse times & JVM heap across all packs
bash tools/maps/bench-packs.sh
```

## Singapore outline and the hold-back rule

Roads are Singapore roads (default 50, school zones) when they lie inside the Singapore border, in `sg` and in `my-peninsular`. The border comes from the first of these that passes the check (every ring closed, area within 5% of the kept outline, at least 98% of its control points on the right side): this run's OSM relation; the same with gaps of at most 500 m joined; the kept outline `outlines/sg.json`. With a reference, an outline that moves more than 0.2% of its roads to the other country fails too (the kept outline's marks stand in for a reference whose own marks disagree with it). A fallback prints a warning naming the step. The build never rewrites the kept outline; to refresh it from a good extract:

```bash
node tools/maps/outline.mjs --refresh tools/maps/.cache/osm-sg/sg-outline.opl 2026-12-20T21:21:20Z
```

With `--reference <folder of the published zips and manifest.json>`, a pack is held back when, of up to 200,000 sampled points that had a limit, more than 1% have none, more than 5% show another limit, or a 5 km square with at least 40 of them lost more than 10%; also when a road named in `mustHave` (`regions.json`) lost its limit. With `--reference` a region that is not built keeps its published entry: an older zip in the output folder is not offered. A region that fails that or any other step is held back alone: its published zip and manifest entry stay, the others are built, `held.json` names it and the exit status is 1. Without a reference for a region that check is SKIPPED.

## If a region fails

The run ends with a failed status and says, for each failed region, the step, the reason, what to do first and how to restart just that region. On GitHub it is on the run's summary page; on this computer, in the terminal. The other regions are published, and users keep the current version of a failed one.

Restart on GitHub: **Actions > Build & Publish Offline Map Packs > Run workflow**, `regions` = the failed ids, for example `sg my-peninsular`. On this computer (here for `sg`):

```bash
bash tools/maps/fetch-published.sh
```

```bash
bash tools/maps/fetch-extract.sh sg
```

```bash
node --max-old-space-size=3500 tools/maps/build-pack.mjs --reference tools/maps/reference sg
```

```bash
bash tools/maps/publish-maps.sh
```

A restart runs the same outline and limit checks. If the places a limit check names really changed in OpenStreetMap, run again with the workflow input `accept` (locally `--accept "sg"`): it skips only the comparison with the last good map (a published zip that cannot be read then counts as none), for those regions, never the outline checks and never on the monthly run. Downloads are tried three times before a region fails.

On GitHub a failed run, or one that passed only on a fallback outline, also opens one issue labelled `map-build`, assigned to the repository owner, with the same text (`issue.mjs`, the workflow's second job). It lists every region that was meant to be published and was not. Later runs comment on it; it closes when each of them has been published. Workflow runs go one at a time. A cancelled or timed-out run opens it too when a wanted region was not published, or when a zip and its manifest entry on the release no longer match. A refused `regions` or `accept` value is named in it.

## The map bundled in the app

```bash
bash tools/maps/fetch-extract.sh sg my-peninsular
node --max-old-space-size=3500 tools/maps/build-pack.mjs --bundle   # writes app/res/raw
```

It writes `limits.bin`, `sg_cameras.bin` and `bundled_maps.json` (Singapore by outline, every other road of the Peninsular box as Malaysian, each way once), after the same limit check against the `limits.bin` it replaces. `mapbg.bin` is not rebuilt: these extracts lack the Indonesian and far Thai coast and places that the current file has.

Before shipping new data, check that saved speed-limit edits survive it (exit 1 when more than 2% are lost in a country):

```bash
git show main:app/res/raw/limits.bin > /tmp/old-limits.bin
bash tools/maps/edit-survival.sh /tmp/old-limits.bin app/res/raw/limits.bin    # a pack: add sg or my
```

## Publishing to `tcmean/zker-hub-link-maps`

Use the owner publish script (validates `manifest.json`, exact byte sizes, SHA-256 digests, 4-file zip contents, and URLs, then uploads `<id>.zip` files first and `manifest.json` last; after the upload the release's manifest is checked against its zips (checksums from the GitHub API), as the workflow does: a region that disagrees is reported and does not stop the others):

```bash
# Rehearse all checks without touching GitHub
bash tools/maps/publish-maps.sh --dry-run

# Publish all packs to tcmean/zker-hub-link-maps (maps-v1 release)
bash tools/maps/publish-maps.sh
```

Or automate monthly builds and releases on GitHub Actions using the guided steps below.

---

## Guided Setup: GitHub Actions on `tcmean/zker-hub-link-maps`

Follow these steps when you are ready to move map builds from your local machine to GitHub Actions (runs on `ubuntu-latest` for free on public repos, monthly on the 1st at 03:00 UTC, or on demand).

### Step 1 — Ensure `tcmean/zker-hub-link-maps` exists as a public repo

If you haven't created it yet:

```bash
gh repo create tcmean/zker-hub-link-maps --public
```

### Step 2 — Sync the pipeline & workflow in one command

`publish-maps.sh` handles cloning/updating `~/Dev/projects/zker-hub-link-maps`, copying the exact required files (`tools/maps/`, `tools/osm-limits/`, `tools/speed-cameras/`, `.github/workflows/build-maps.yml`, and `.gitignore`), committing, and pushing to `main` — no manual copying needed:

```bash
# Rehearse first
bash tools/maps/publish-maps.sh --sync-only --dry-run

# Sync and push to tcmean/zker-hub-link-maps (prompts to confirm)
bash tools/maps/publish-maps.sh --sync-only
```

*(You can also combine syncing with a pack release publish anytime via `bash tools/maps/publish-maps.sh --sync-repo`.)*

### Step 3 — Check GitHub Actions permissions

In GitHub, open **`tcmean/zker-hub-link-maps` → Settings → Actions → General**:
- Ensure Actions are enabled.
- `build-maps.yml` already declares `permissions: contents: write`, so `GITHUB_TOKEN` can create and update the `maps-v1` release without any personal access token (PAT).

### Step 4 — Run your first workflow manually

1. Open **`tcmean/zker-hub-link-maps` → Actions → Build & Publish Offline Map Packs**.
2. Click **Run workflow** (branch `main`).
3. Leave **regions** blank to build and publish all 7 regions (`sg`, `my-peninsular`, `my-east`, `au-vic`, `au-nsw`, `au-qld`, `au-wa`) together with a complete `manifest.json`.
   - *(Note: passing specific region IDs like `sg au-vic` is useful for a quick test, but `build-pack.mjs` writes `manifest.json` only for the regions built in that run — always leave **regions** blank for full production publishes.)*
4. Wait ~10–20 minutes for `osmium-tool`, `build-pack.mjs`, and `gh release upload` to finish.

### Step 5 — Verify the release

Open **`tcmean/zker-hub-link-maps` → Releases → `maps-v1`** and confirm:
- All 7 `<id>.zip` files and `manifest.json` are attached.
- `build-maps.yml` uploads `*.zip` first and `manifest.json` last (`--clobber`), so cars checking for updates mid-run never see a mismatched hash.
- In the app, go to **Speed limit → Maps → Check for updates** and verify all 7 regions appear with the latest date.

### Ongoing maintenance
- **Automatic monthly updates:** Runs on the 1st of every month at 03:00 UTC (`cron: '0 3 1 * *'`).
- **Adding a new region or updating the pipeline later:** Edit `tools/maps/regions.json` here in `Zker Hub Link`, run `bash tools/maps/publish-maps.sh --sync-only`, and trigger **Run workflow** — existing apps will pick up new regions automatically on the next **Check for updates** with no app update required.
