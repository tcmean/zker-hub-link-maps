# Zker Hub Link — Offline Map Packs

Regional offline speed-limit, speed-camera, and map-background packs for **[Zker Hub Link](https://github.com/tcmean/zker-hub-link)** (driving companion app for the Zeekr 7X head unit).

Zker Hub Link is an independent project, not affiliated with or endorsed by Zeekr, Geely, or ECARX.

---

## Available regions (`maps-v1` release)

The app fetches `manifest.json` from the [`maps-v1` release](https://github.com/tcmean/zker-hub-link-maps/releases/tag/maps-v1) when you tap **Speed limit → Maps → Check for updates**, then downloads only the regions you choose:

| Region ID | Name | Country | Coverage notes |
| :--- | :--- | :--- | :--- |
| `sg` | Singapore | SG | Full island + 3 km Johor buffer; includes OSM limits & cameras + `data.gov.sg` LTA school zones & SPF cameras (when cached) |
| `my-peninsular` | Peninsular Malaysia | MY | Full peninsula + 5 km border buffer; includes untagged primary/secondary roads for in-app editing |
| `my-east` | East Malaysia | MY | Sabah, Sarawak & Labuan |
| `au-vic` | Victoria | AU | State + 5 km border overlap buffer (seamless crossing into NSW/SA) |
| `au-nsw` | New South Wales & ACT | AU | NSW + ACT + 5 km border overlap buffer |
| `au-qld` | Queensland | AU | State + 5 km border overlap buffer |
| `au-wa` | Western Australia | AU | Full state (uses sparse spatial indexing in the app) |
| `au-sa` | South Australia | AU | State + about 0.1 degree border overlap |
| `au-tas` | Tasmania | AU | State and its near islands; without Macquarie Island |
| `au-nt` | Northern Territory | AU | Territory + about 0.1 degree border overlap |
| `nz` | New Zealand | NZ | Both main islands in one pack; without the Chatham Islands and other land beyond 180 degrees |
| `ae` | United Arab Emirates | AE | The whole country in one pack; road names in Latin letters |
| `nl-north` | Netherlands North | NL | Groningen, Friesland, Drenthe |
| `nl-overijssel` | Overijssel & Flevoland | NL | Overijssel, Flevoland |
| `nl-gelderland` | Gelderland | NL | Gelderland |
| `nl-north-holland` | North Holland & Utrecht | NL | North Holland, Utrecht |
| `nl-south-holland` | South Holland & Zeeland | NL | South Holland, Zeeland |
| `nl-south` | North Brabant & Limburg | NL | North Brabant, Limburg |
| `dk-west` | Denmark Jutland & Funen | DK | Northern, Central and Southern Denmark |
| `dk-east` | Denmark Zealand & Bornholm | DK | Capital Region, Zealand |
| `no-vest` | Norway Vestlandet & Agder | NO | Rogaland, Møre og Romsdal, Agder, Vestland; no speed cameras |
| `no-ost` | Norway Østlandet | NO | Oslo, Akershus, Østfold, Innlandet, Buskerud, Vestfold, Telemark; no speed cameras |
| `no-north` | Norway Trøndelag & Nord-Norge | NO | Trøndelag, Nordland, Troms, Finnmark; no speed cameras |
| `se-skane` | Sweden Skåne & Blekinge | SE | Skåne, Blekinge |
| `se-gotaland-west` | Sweden Götaland West | SE | Halland, Västra Götaland |
| `se-gotaland-east` | Sweden Götaland East | SE | Östergötland, Jönköping, Kronoberg, Kalmar, Gotland |
| `se-svealand-east` | Sweden Svealand East | SE | Stockholm, Uppsala, Södermanland |
| `se-svealand-west` | Sweden Svealand West | SE | Värmland, Örebro, Västmanland, Dalarna |
| `se-norrland` | Sweden Norrland | SE | Gävleborg, Västernorrland, Jämtland, Västerbotten, Norrbotten |

The Danish, Norwegian and Swedish maps also hold the roads of the neighbour among these three that reaches into their box.

Each `<id>.zip` contains exactly four flat files:
- `pack.json` — region metadata, bounds, data date (`YYYYMMDD`), credits, and landmarks
- `limits.bin` — binary road speed-limit database (`SGLM` format v4, CRC-32 verified)
- `cameras.bin` — binary speed-camera database (`SGCM` format v2, CRC-32 verified)
- `mapbg.bin` — binary coastline, border, and place-name background (`SGBG` format v1)

---

## Speed limit coverage by region & road class

Percentage of OpenStreetMap road ways with an explicit `maxspeed` tag (measured on the Dec 2026 Geofabrik extracts; each major class includes its `*_link` ramps):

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

*\*Singapore's bounding-box scan slightly overlaps southern Johor Bahru (which lowers the raw Trunk figure); inside Singapore itself, untagged roads also fall back to Singapore's statutory **50 km/h** default plus LTA 40 km/h School Zones. New Zealand (`nz`) is built from its own Geofabrik extract on GitHub Actions. The European regions are not measured here. In them limits by time of day or season are ignored.*

**What is stored in `limits.bin`:**
- **Tagged roads (all classes):** every road with an explicit OSM `maxspeed` tag is included — including Tertiary, Unclassified, Residential, and service roads.
- **Untagged roads (editable in the app's Map Editor):**
  - **Singapore:** all untagged roads are included (with the statutory 50 km/h fallback).
  - **Malaysia, Australia, New Zealand & Europe:** untagged **Motorway, Trunk, Primary, and Secondary** roads (and their `*_link` ramps) are included as untagged records so drivers can add their own speed limits in the Map Editor; untagged Tertiary, Unclassified, and Residential roads are omitted to keep pack sizes and memory usage lean.

---

## Speed cameras by country

Cameras are left out of a pack where a country does not allow camera warnings, or where that is not settled: the list, with reasons and sources, is [`tools/maps/camera-rules.json`](https://github.com/tcmean/zker-hub-link-maps/blob/main/tools/maps/camera-rules.json). A country that is not listed counts as not allowed. It is not legal advice; check the law where you drive.

## Rebuilding or forking

Requires `osmium-tool` (`sudo apt install osmium-tool` or `brew install osmium-tool`), `node` (v20+), `curl`, and `zip`.

```bash
# 1. Download Geofabrik .osm.pbf extracts (cached & MD5-verified) and cut OPLs
bash tools/maps/fetch-extract.sh

# 2. Build all regional zips + manifest.json into tools/maps/dist/
node --max-old-space-size=8192 tools/maps/build-pack.mjs

# 3. Publish to a GitHub release (zips first, manifest.json last)
bash tools/maps/publish-maps.sh --dry-run
bash tools/maps/publish-maps.sh
```

Automated monthly rebuilds run on GitHub Actions via `.github/workflows/build-maps.yml` (1st of every month at 03:00 UTC, or manually via **Actions → Run workflow**).

If you fork this repository for your own Zker Hub Link build, point `GitHubClient.MANIFEST_URL` in the app to your fork's `maps-v1/manifest.json` URL and run `publish-maps.sh --repo <your-user>/zker-hub-link-maps`.

---

## Safety disclaimer

Speed limits and camera locations come from community-maintained OpenStreetMap data and public open-data portals; they **may be wrong, outdated, or missing**. Always obey posted road signs and local traffic laws. The driver alone is responsible.

## Licence & credits

- **Build scripts (`tools/`):** GNU General Public License version 3 only (`GPL-3.0-only`); see [LICENSE](https://github.com/tcmean/zker-hub-link-maps/blob/main/LICENSE).
- **Map databases (`*.zip` releases):** Derived Databases under the **Open Database Licence (ODbL) 1.0** (`© OpenStreetMap contributors`) and, for the Singapore and Peninsular Malaysia packs (which holds Singapore roads and cameras), the **Singapore Open Data Licence 1.0** (`data.gov.sg`).
- See [NOTICE](NOTICE) for full attributions, dataset notices, and contributor credits, and [SECURITY.md](SECURITY.md) for vulnerability reporting.
