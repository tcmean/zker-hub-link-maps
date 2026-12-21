# Security policy

## Reporting a vulnerability

Please report security or integrity problems privately with GitHub's **private vulnerability reporting**: open the
repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue for a security problem.

This is a hobby project, so replies can take a few days.

## Scope

In scope:

- **Pack integrity and verification:** Every `<id>.zip` published on `maps-v1` must match the exact byte size and
  SHA-256 digest in `manifest.json` and contain only the four flat binary/JSON files (`pack.json`, `limits.bin`,
  `cameras.bin`, `mapbg.bin`) with no path traversal (`../`) or executable files.
- **Supply-chain / workflow security:** Issues in `.github/workflows/build-maps.yml` or the build scripts in `tools/`
  that could tamper with published map packs or leak credentials.
- **App-side map pack parsing:** Vulnerabilities in Zker Hub Link's zip extraction, SHA-256 verification, or binary
  parsers (`OsmLimits`, `CameraFile`, `MapBackground`) — these may also be reported on the main app repository
  [tcmean/zker-hub-link](https://github.com/tcmean/zker-hub-link).

Out of scope: inaccurate speed limits or camera locations in OpenStreetMap (please fix those upstream on
[openstreetmap.org](https://www.openstreetmap.org/) or override them in the app's Map Editor).

## Credentials

No signing keys, API keys, or personal access tokens are stored in this repository. Automated releases use GitHub's
short-lived `GITHUB_TOKEN` with `contents: write` only.
