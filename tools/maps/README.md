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

## Publishing to `tcmean/zker-hub-link-maps`

Use the owner publish script (validates `manifest.json`, exact byte sizes, SHA-256 digests, 4-file zip contents, and URLs, then uploads `<id>.zip` files first and `manifest.json` last):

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
