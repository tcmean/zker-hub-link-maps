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

Or automate monthly builds and releases on GitHub Actions with the steps below.

---

## Monthly builds on GitHub Actions: step by step

GitHub builds and publishes the maps by itself on the 1st of every month at 03:00 UTC (11:00 in Singapore and Malaysia); it can start late when GitHub is busy. It costs nothing on a public repository. No password, token or secret has to be made.

Steps checked against GitHub's documentation and the settings of `tcmean/zker-hub-link-maps` on 22 December 2026. The first run on GitHub, that day, stopped at `actions/checkout@v4`; it uses `@v7` since.

### Step 1: check that it is switched on (once)

1. Open https://github.com/tcmean/zker-hub-link-maps/settings/actions (**Settings > Actions > General**).
2. Under **Actions permissions**, **Allow all actions and reusable workflows** is selected. If you change it, click **Save**.
3. Leave **Workflow permissions** on the read-only choice. The workflow asks for the extra rights it needs by itself.
4. Open https://github.com/tcmean/zker-hub-link-maps/actions. **Build & Publish Offline Map Packs** is in the left sidebar.

### Step 2: turn on failure emails (once)

GitHub's default for these is not to notify.

1. Open https://github.com/notifications, then **Manage notifications > Notification settings**.
2. Under **System**, then **Actions**, open the **Don't notify** menu.
3. Choose **Email** (and **On GitHub** if you like), and **Only notify for failed workflows**. Click **Save**.

A failed build also opens an issue labelled `map-build`, assigned to the owner of the repository.

### Step 3: test run with one map

1. Open https://github.com/tcmean/zker-hub-link-maps/actions/workflows/build-maps.yml.
2. Above the list of runs, click **Run workflow**. Leave **Branch** on `main`.
3. In the first box (region IDs) type `sg`. Leave the second box (changes you have looked at) empty.
4. Click the green **Run workflow** button. Reload the page after a few seconds if the run is not in the list.
5. Click the run to follow it. Two jobs show: `build-maps`, then `report-issue`. Click a job to read its log.

This publishes: when every check passes, the new Singapore map replaces the one on the release. The other maps stay.

### Step 4: check the result

- Green tick on both jobs: done. On https://github.com/tcmean/zker-hub-link-maps/releases/tag/maps-v1, `sg.zip` and `manifest.json` have a new time.
- In the app: **Speed limit > Maps > Check for updates**. An update is offered only when the map data is from a later day than the installed map.
- Red cross on `build-maps`: open the **Issues** tab. The `map-build` issue names the region, the reason and how to restart it. Users keep the map they have.

### Step 5: run all seven maps (optional)

Do Step 3 again with both boxes empty. Otherwise the first full run is the next one on the 1st of the month.

### When a build fails

| What you see | What to do |
|---|---|
| An issue names one or more regions | Run the workflow again (Step 3) with those ids, separated by spaces, for example `sg my-peninsular` |
| A download failed | Wait an hour, then the same |
| A region is held back because limits changed, and the named places really changed | Run it with the region in **both** boxes. Look at the places first: this skips the comparison with the last good map |
| Nothing happened on the 1st | Wait a few hours, then see "GitHub switches the schedule off" |

The issue closes by itself when every region in it has been published. To stop a run, open it and click **Cancel workflow**. Do not start a second run while one is waiting: GitHub keeps only the newest waiting run.

### GitHub switches the schedule off after 60 quiet days

In a public repository GitHub disables scheduled workflows when there was no repository activity for 60 days. Its documentation does not say whether publishing a map counts as activity, or whether it tells you. So look at the Actions page early each month:

1. Open the workflow's page (link in Step 3). If it is disabled, the page says so and shows **Enable workflow**. Click it.
2. Start a run by hand (Step 3, both boxes empty) if the 1st was missed.

Or in a terminal:

```bash
gh workflow enable build-maps.yml --repo tcmean/zker-hub-link-maps
```

```bash
gh workflow run build-maps.yml --repo tcmean/zker-hub-link-maps
```

### Changing the builder

The files are edited in the app's repository, never in the maps repository. Rehearse, then send them:

```bash
bash tools/maps/publish-maps.sh --sync-only --dry-run
```

```bash
bash tools/maps/publish-maps.sh --sync-only
```

A new region goes in `tools/maps/regions.json`; after a sync and a run, installed apps offer it without an app update.

### Good to know

- `actions/checkout` must be 6.0.3 or newer (the workflow uses `@v7`): the maps repository stores its commits in Git's SHA-256 format, which older versions cannot fetch ("couldn't find remote ref").
- A job may run for 6 hours at most, on a machine with 4 processors, 16 GB of memory and 14 GB of disk. The downloads and cut files of all seven regions take about 2.5 GB.

GitHub's own pages: [run a workflow by hand](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow), [notifications](https://docs.github.com/en/subscriptions-and-notifications/how-tos/managing-github-actions-notifications), [schedules](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows), [enable a workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows).
