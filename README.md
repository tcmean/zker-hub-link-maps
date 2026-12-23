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

Each `<id>.zip` contains exactly four flat files:
- `pack.json` — region metadata, bounds, data date (`YYYYMMDD`), credits, and landmarks
- `limits.bin` — binary road speed-limit database (`SGLM` format v4, CRC-32 verified)
- `cameras.bin` — binary speed-camera database (`SGCM` format v2, CRC-32 verified)
- `mapbg.bin` — binary coastline, border, and place-name background (`SGBG` format v1)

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
