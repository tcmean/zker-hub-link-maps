# Offline Map Packs Pipeline (`tools/maps/`)

Builds regional downloadable offline map packs (`.zip` + `manifest.json`) for Zker Hub Link using Geofabrik `.osm.pbf` extracts and `osmium-tool` (based on the Australian map preparation pipeline contributed by Michael Wilson from the ZEEKR 7X Australia Facebook group).

## Regions (`regions.json`)
- **Singapore & Malaysia:** `sg`, `my-peninsular`, `my-east` (Sabah, Sarawak & Labuan)
- **Australia:** `au-vic`, `au-nsw` (incl. ACT), `au-qld`, `au-wa`, `au-sa`, `au-tas`, `au-nt`
- **New Zealand:** `nz` (one pack)
- **United Arab Emirates:** `ae` (one pack)
- **Netherlands:** `nl-north` (Groningen, Friesland, Drenthe), `nl-overijssel` (Overijssel, Flevoland), `nl-gelderland` (Gelderland), `nl-north-holland` (North Holland, Utrecht), `nl-south-holland` (South Holland, Zeeland), `nl-south` (North Brabant, Limburg)
- **Denmark:** `dk-west` (Jutland, Funen), `dk-east` (Zealand, Bornholm)
- **Norway:** `no-vest` (Rogaland, Møre og Romsdal, Agder, Vestland), `no-ost` (Oslo, Akershus, Østfold, Innlandet, Buskerud, Vestfold, Telemark), `no-north` (Trøndelag, Nordland, Troms, Finnmark)
- **Sweden:** `se-skane` (Skåne, Blekinge), `se-gotaland-west` (Halland, Västra Götaland), `se-gotaland-east` (Östergötland, Jönköping, Kronoberg, Kalmar, Gotland), `se-svealand-east` (Stockholm, Uppsala, Södermanland), `se-svealand-west` (Värmland, Örebro, Västmanland, Dalarna), `se-norrland` (Gävleborg, Västernorrland, Jämtland, Västerbotten, Norrbotten)

A part is one or more whole provinces or counties, cut as the box of their outline plus about 0.1 degree, so neighbouring parts overlap widely; a pack holds every road of its country inside its box. The app takes the smallest box that holds the car and keeps the active map while the car is inside its box. Left out: the Caribbean Netherlands, Svalbard and Jan Mayen.

In these regions a limit is the plain `maxspeed`: limits by time of day or season (`maxspeed:conditional`) are ignored and make no school zone; `NL:urban`, `DK:urban`, `NO:urban` and `SE:urban` mean 50; every other code, `none` and `variable` have no limit.

**A pack holds the roads of everything in its box that has a map of ours**, whichever extract they come from: the app chooses by boxes and may stay on a neighbouring country's map. `extract` in `regions.json` is one extract or a list, the own country's first: the Danish parts take the Danish, Norwegian and Swedish ones, the Danish, Norwegian and Swedish parts whose box reaches into another of the three take that one too. A new country next to an old one means the old one's list grows as well (Germany or Belgium would join the lists of the Dutch parts). The cuts are joined with `osmium merge` and `time-filter`: an object in two extracts is in the pack once, in its newest version. With one extract missing or refused the region is held back. The data date of the pack is that of its oldest extract. Danish and Swedish cameras are in the Danish and Swedish parts; Norwegian parts hold no camera, also none of Sweden's or Denmark's. The Danish parts draw no border lines, as the relations hold region borders.

A pack over 14 MB zipped, or whose unzipped size is over 1.25 times that of the published `au-nsw`, is held back (`sizeLimit` in `regions.json`): the region has to be split. In Norway and Sweden `mapbg.bin` is also kept under the largest published one (`mapbgMaxBytes`, 83,169 bytes, `au-wa`): the lines get coarser and small islands drop out.

Coastline that stops at a land border is not closed into land, in any pack: such a mainland is not filled in the overview of the map background (today's `my-peninsular` shows none at Kuala Lumpur).

`ae` is the whole UAE from Geofabrik's `gcc-states` extract (there is none for the UAE alone). Its box is the land and islands of the UAE, not the sea border, and holds roads of Oman, Saudi Arabia and Qatar too. It draws no border lines, as the relation holds the emirates'. Its cameras are those inside the UAE's outline: none of the neighbours (Iran across the sea is the fourth) is in the camera list, so none of theirs, also none in Oman's Madha inside the UAE; Nahwa, the UAE's land inside Madha, is in. That cameras are in this pack is the owner's decision; no rule was found either way (`camera-rules.json`). A region with `latinNames` in `regions.json`, so far `ae` only, shows the English name of a road (`name:en`), else `name` when it is in Latin letters, else none. A `maxspeed` above the region's `maxLimit` in `regions.json` counts as no limit: 160 for `ae`, the highest posted limit we know of, and 150 where none is given, so that a typing error in OpenStreetMap shows no wild limit. A pack that holds a limit above 150 has `limitsFormat` 5, which apps before 1.1.3 answer with "App update required"; a pack without one stays 4. OpenStreetMap had 38 pieces of motorway, trunk and primary road in the UAE above 150 (28 December 2026). The islands of Sirri and Abu Musa lie in the box but not in the extract, so the map has no roads there.

Left out: Macquarie Island (Tasmania), and the Chatham Islands, the uninhabited subantarctic islands and all other land beyond 180 degrees (New Zealand). New Zealand has no land border, so its map draws no border lines (`borderLines`): the extract would add region and local board borders.

The `au-qld` box reaches into the islands of Papua New Guinea. The Australian extract holds no road or camera of theirs there (checked against the extract of 20 December 2026), so the pack holds none and nothing is done about it.

Each pack zip contains 4 flat files: `pack.json`, `limits.bin` (v4), `cameras.bin` (v2), and `mapbg.bin` (v1), clipped with a 3–8 km border overlap buffer for seamless border crossing.

## Speed limit coverage by region & road class

Percentage of OpenStreetMap road ways with an explicit `maxspeed` tag (Dec 2026 Geofabrik extracts; each major class includes its `*_link` ramps):

| Region | Motorway / Expressway | Trunk / Highway | Primary | Secondary | Tertiary | Unclassified | Residential / Living st | Major roads (Mwy–Sec) | All roads |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Singapore (`sg`)**\* | 91.0% | 66.9% | 92.7% | 87.7% | 85.1% | 65.7% | 81.8% | **87.9%** | **83.3%** |
| **Queensland (`au-qld`)** | 94.4% | 92.1% | 86.3% | 75.2% | 52.9% | 21.1% | 30.7% | **84.0%** | **45.8%** |
| **South Australia (`au-sa`)** | 86.9% | 87.8% | 86.9% | 78.4% | 60.3% | 19.4% | 42.5% | **83.2%** | **48.7%** |
| **NSW & ACT (`au-nsw`)** | 87.9% | 91.4% | 87.7% | 73.0% | 52.1% | 20.7% | 38.1% | **82.1%** | **47.6%** |
| **Western Australia (`au-wa`)** | 71.7% | 86.7% | 84.9% | 69.6% | 32.6% | 18.4% | 18.5% | **80.0%** | **36.4%** |
| **Victoria (`au-vic`)** | 83.6% | 88.0% | 82.0% | 67.2% | 49.2% | 18.6% | 31.5% | **77.8%** | **42.1%** |
| **Northern Territory (`au-nt`)** | — | 82.0% | 54.9% | 58.1% | 38.7% | 8.0% | 30.9% | **66.3%** | **32.6%** |
| **Tasmania (`au-tas`)** | 65.4% | 77.6% | 75.9% | 44.1% | 41.4% | 9.8% | 20.8% | **63.6%** | **30.1%** |
| **Peninsular MY (`my-peninsular`)** | 56.7% | 27.7% | 40.2% | 28.4% | 21.2% | 5.1% | 7.0% | **35.9%** | **12.8%** |
| **East Malaysia (`my-east`)** | 56.5% | 43.8% | 25.4% | 14.7% | 9.3% | 3.3% | 1.6% | **30.3%** | **6.0%** |

*\*Singapore's bounding-box scan slightly overlaps southern Johor Bahru (which lowers the raw Trunk figure); inside Singapore itself, untagged roads also fall back to Singapore's statutory **50 km/h** default plus LTA 40 km/h School Zones.*

The UAE (`ae`) is measured differently (Overpass, 28 December 2026: share of road pieces with a `maxspeed` tag, not of length): motorway and trunk with ramps 51% (5,889 of 11,618), primary and secondary 62% (8,893 of 14,362), smaller roads 17% (29,206 of 176,720). Dubai alone: 45% with ramps (81% without), 64% and 11%.

- **Included tagged roads:** every road with an explicit OSM `maxspeed` tag across all classes (including Tertiary, Unclassified, Residential, and service roads).
- **Included untagged roads (for in-app Map Editor overrides):** all untagged roads in Singapore (with 50 km/h fallback); untagged **Motorway, Trunk, Primary, and Secondary** roads (and `*_link` ramps) in Malaysia, Australia, New Zealand and the UAE (`EXPANDED_UNTAGGED_CLASSES` in `build-pack.mjs`). Untagged Tertiary, Unclassified, and Residential roads outside Singapore are omitted to keep pack size and memory lean.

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

## Camera rules by country

`camera-rules.json` lists, country by country, whether speed cameras (red-light cameras included) may be in a pack, with the reason, a source and the date checked. It is not legal advice. A country that is not listed counts as no. The country where a camera stands decides (`camera-rules.mjs`):

- Every region in `regions.json` names its `countryCode` and its `neighbours`: those with a land border, and those across the sea whose land lies in the region's box. All allowed: every camera of the region is in the pack.
- Own country not allowed: no camera from any source.
- A neighbour not allowed or not listed: only cameras inside the outline of an allowed country, own or neighbour (OSM relations, cut by `fetch-extract.sh` into `countries.opl`; or the kept outline below; Singapore's is the outline the limits use). One at sea, in a gap or within 10 m of a border line is left out. Without an own outline that closes and holds the region's landmarks the region is held back; an allowed neighbour without a usable outline has its cameras left out, with a line in the run's summary and a warning in the issue.
- A pack with no camera at all has `camerasFormat` 3, so that an app before 1.1.1 says "App update required"; every other pack stays at 2.

A camera left out is not in the pack, `manifest.json`, the kept source lists, the issue or the log. Speed limits and school zones are unaffected. A list that is missing or damaged stops the build. Both ways of publishing check the finished zips against the list first and upload nothing if one breaks it. The sync of the maps repository removes each kept list in `last-good/` that the list does not allow at that moment, and is refused if it cannot tell.

## Kept country outlines

`outlines/<code>.json` (`my`, `nl`, `dk`, `se`, `be`, `ae`) holds a country's border, its date and area, and control points on both sides of its land borders, like `sg.json`. The camera rules take a country's outline from the first of these: this run's OSM relation; the same with gaps of at most 500 m joined; the kept outline. Where there is a usable kept outline a camera must be inside both it and this run's outline, so that a stray ring in this run's border lets nothing in. The first two must be closed, within 5% of the kept area, right at 98% of the control points and hold the region's landmarks. Parts overseas (the Caribbean Netherlands) are left out first. For the region's own country a fallback is a warning (summary and issue); for a neighbour it is a line in the log, as an extract of one country need not hold its neighbour's whole border. A kept file that is missing or damaged is a warning naming it, and the relation is used with gaps joined; if that does not close either, an own country holds the region back and a neighbour's cameras are left out.

No build writes these files. To write one again from a good extract of that country (its control points stay and must agree):

```bash
node tools/maps/outline.mjs --keep NL tools/maps/.cache/osm-nl-south/countries.opl 2026-12-23T00:00:00Z
```

## Singapore outline and the hold-back rule

Roads are Singapore roads (default 50, school zones) when they lie inside the Singapore border, in `sg` and in `my-peninsular`. The border comes from the first of these that passes the check (every ring closed, area within 5% of the kept outline, at least 98% of its control points on the right side): this run's OSM relation; the same with gaps of at most 500 m joined; the kept outline `outlines/sg.json`. With a reference, an outline that moves more than 0.2% of its roads to the other country fails too (the kept outline's marks stand in for a reference whose own marks disagree with it). A fallback prints a warning naming the step. The build never rewrites the kept outline; to refresh it from a good extract:

```bash
node tools/maps/outline.mjs --refresh tools/maps/.cache/osm-sg/sg-outline.opl 2026-12-20T21:21:20Z
```

With `--reference <folder of the published zips and manifest.json>`, a pack is held back when, of up to 200,000 sampled points that had a limit, more than 1% have none, more than 5% show another limit, or a 5 km square with at least 40 of them lost more than 10%; also when a road named in `mustHave` (`regions.json`) lost its limit. A region without a published pack has nothing to be compared with: each of its `mustHave` places needs a limit in the new pack, else it is held back; `accept` skips this too. With `--reference` a region that is not built keeps its published entry: an older zip in the output folder is not offered. A region that fails that or any other step is held back alone: its published zip and manifest entry stay, the others are built, `held.json` names it and the exit status is 1. Without a reference for a region that check is SKIPPED.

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

A restart runs the same outline and limit checks. If the places a limit check names really changed in OpenStreetMap, run again with the workflow input `accept` (locally `--accept "sg"`): it skips only the comparison with the last good map (a published zip that cannot be read then counts as none), for those regions, never the outline checks and never on the monthly run. A release or data.gov.sg download is tried three times; a map data file for up to 15 minutes of waiting, and a transfer that breaks is resumed up to 3 times.

**Source lists that shrink** (`sources.mjs`): the two data.gov.sg camera lists, the LTA school zones and each region's OpenStreetMap cameras. A new list is not used when it cannot be downloaded or read, is empty, or has no record within 100 m of at least 3 and more than 10% of the last good ones (mobile camera sites, of which there are 3: at least 2 and more than 50%). The last good list is then used whole, with its own date, the region is still built, and the run warns (summary and issue). The last good lists are the release asset `last-good-sources.json.gz`, uploaded after the maps and `manifest.json`; `last-good/` in the repository serves a first run or an unreadable asset. `accept` for a region takes its new lists, never an empty or unreadable one and never on the monthly run. With no last good list the region is held back. A list asset that cannot be downloaded or read, is of another version or holds an incomplete list never stops a run: `last-good/` is used. A new list with a record outside its region is not used at all. A loss under the limit is one line in the run's summary; a shrunken list that `accept` takes, and one in a region held for another reason, are named. An issue about "the run" closes only after a run over all regions passes.

If the issue job itself cannot fetch its files or write, its last step (no checkout, no node) opens or comments on the same issue with the run's link.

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

GitHub builds and publishes the maps by itself on the 1st, 2nd and 3rd of every month at 03:00 UTC (11:00 in Singapore and Malaysia); it can start late when GitHub is busy. Each of these runs builds only the maps whose published data is more than 5 days old, so after a good run on the 1st the other two end green within a minute and download nothing. A run you start by hand builds what you ask. It costs nothing on a public repository. No password, token or secret has to be made.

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

### Step 5: run all maps (optional)

Do Step 3 again with both boxes empty. Otherwise the first full run is the next scheduled one that finds the maps more than 5 days old.

### First run of new regions

For regions that were never published (now `ae`, and those of the Netherlands, Norway and Sweden until they have been run):

1. Send the builder to the maps repository: rehearse with `bash tools/maps/publish-maps.sh --sync-only --dry-run`, then run `bash tools/maps/publish-maps.sh --sync-only`.
2. Start a run as in Step 3 with `ae` (the UAE alone), or `nl-north nl-overijssel nl-gelderland nl-north-holland nl-south-holland nl-south no-vest no-ost no-north se-skane se-gotaland-west se-gotaland-east se-svealand-east se-svealand-west se-norrland ae`, in the first box and the second box empty. A monthly run that comes first builds them too, as they count as old.
3. Each pack that passes is added to `manifest.json`; the other packs on the release do not change. There is nothing to compare a first pack with, so look at its log: size of the zip, `mapbg.bin`, number of cameras.
4. A region that fails is not in `manifest.json` and the issue names it. After `first pack check`, look at the named places on OpenStreetMap: restart if a limit was lost by an edit, correct `mustHave` if the place is wrong. Only when you want the pack as it is, give the id in both boxes.
5. In the app, check for updates: the new maps are offered without an app update.

### When a build fails

| What you see | What to do |
|---|---|
| An issue names one or more regions | Run the workflow again (Step 3) with those ids, separated by spaces, for example `sg my-peninsular` |
| A download failed | The run already tried for 15 minutes. Wait some hours and run it again, which gets another GitHub machine; on the 1st and 2nd the next day's run does this by itself |
| A region is held back because limits changed, and the named places really changed | Run it with the region in **both** boxes. Look at the places first: this skips the comparison with the last good map |
| A warning that a saved source list was used | The maps are published, with the earlier cameras or school zones. Look at the places it names. If they are really gone, run again with the region in **both** boxes; if not, do nothing |
| Nothing happened on the 1st | Wait a few hours, then see "GitHub switches the schedule off" |

The issue closes by itself when every region in it has been published. To stop a run, open it and click **Cancel workflow**. Do not start a second run while one is waiting: GitHub keeps only the newest waiting run.

### A refused download

The map data server (Geofabrik) sometimes refuses a GitHub machine for minutes or hours while others are served. In the log of **Extract regions** it looks like this:

```
curl: (7) Failed to connect to download.geofabrik.de port 443
  retrying in 30s...
```

The waits grow (30, 60, 120, then 180 seconds) for up to 15 minutes of waiting a file (a transfer that breaks is resumed, 3 times at most); a 404 stops at once. After one file is given up, the others from that server are tried once each. The maps that could not be built stay as they are. The issue gets no new comment while the runs keep failing in the same way, and closes when a later run succeeds, or when a scheduled run finds the maps it names published, recent and matching `manifest.json`.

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
- A job may run for 6 hours at most, on a machine with 4 processors, 16 GB of memory and 14 GB of disk. A run over all regions, measured against that:

| | Disk |
|---|---|
| The eight extracts (Netherlands 1.42, Norway 1.38, Sweden 1.12, Australia 0.98, Denmark 0.50, New Zealand 0.41, Malaysia 0.26, Gulf states 0.26 GB) | 6.3 GB, but not at once: on GitHub each goes after its last region is cut |
| The most on disk at one time: the Danish, Norwegian and Swedish extracts together (3.0 GB) with the temporary files of a region | about 4 GB (estimate) |
| The cut files of all regions | about 4 GB (estimate) |
| Zips, published packs for comparison | under 0.5 GB (estimate) |
| Peak | under 8 GB of 14 (estimate) |

  Time: about 1 to 2 of the 6 hours (estimate: the run of four regions from two extracts on 23 December 2026 took 11 minutes; the European extracts are bigger). Neither figure has been measured on a run over all regions.

GitHub's own pages: [run a workflow by hand](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow), [notifications](https://docs.github.com/en/subscriptions-and-notifications/how-tos/managing-github-actions-notifications), [schedules](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows), [enable a workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows).

## The guided setup's map

`node tools/maps/build-wizard-map.mjs app/res/raw/limits.bin app/res/raw/mapbg.bin tools/maps/wizard-areas.json.gz tools/maps/wizard-relations.json.gz app/res/raw/wizmap.bin`
cuts the map of the guided setup's pictures. The two `.json.gz` files are saved Overpass answers (parks and water, OpenStreetMap, ODbL); the script never goes
online. Check: `node --test tools/maps/wizard-map.test.mjs`, which fails after the bundled map changes until the cut is made again.
