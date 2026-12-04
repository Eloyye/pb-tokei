# macOS standalone DMG releases

This guide explains how to build a local standalone macOS `.app` and `.dmg` for pb-tokei, sign and notarise it with an Apple Developer ID, and configure automated GitHub Actions releases.

## Build a local standalone DMG

You need `uv` and `bun` on your `PATH` on macOS. You do not need an Apple Developer ID for a local ad-hoc signed build.

1. Build the front end and install desktop dependencies from the repository root.

```bash
uv run pb-tokei dev update
```

2. Build the standalone `.app`, `.dmg`, and `.sha256` checksum from `desktop/`.

```bash
cd desktop
bun run package:dmg
```

This writes `desktop/out/pb-tokei-<version>-darwin-<arch>.dmg` and `desktop/out/pb-tokei-<version>-darwin-<arch>.dmg.sha256`.

Pass `--arch x64` to target Intel macOS instead of the host architecture. Pass `--out-dir <path>` to write artifacts elsewhere.

## Build a signed and notarised DMG locally

Signing and notarisation require an Apple Developer Program account with a **Developer ID Application** certificate installed in your macOS login keychain.

1. Set `APPLE_SIGNING_IDENTITY` to the full certificate common name or SHA-1 hash from `security find-identity -v -p codesigning`.

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)"
```

2. Configure one `xcrun notarytool` credential method.

   - **App Store Connect API key (recommended):** set `APPLE_API_KEY_PATH`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER`.
   - **Keychain profile:** store credentials once with `xcrun notarytool store-credentials`, then set `APPLE_NOTARY_KEYCHAIN_PROFILE` (and optional `APPLE_KEYCHAIN_PATH`).
   - **Apple ID:** set `APPLE_ID`, `APPLE_TEAM_ID`, and `APPLE_APP_SPECIFIC_PASSWORD`.

3. Run the release build with `--sign --notarize`.

```bash
cd desktop
bun run package:dmg -- --sign --notarize
```

The script signs all Mach-O binaries and nested bundles inside-out with Hardened Runtime, verifies `codesign --verify --deep --strict`, notarises and staples `pb-tokei.app`, builds and signs the `.dmg`, notarises and staples the `.dmg`, checks Gatekeeper with `spctl`, and writes the `.sha256` file.

## GitHub Actions releases

`.github/workflows/release-macos.yml` runs on `macos-15` when you push a `v*` tag or run the workflow manually from the Actions tab.

### Repository secrets

Add these secrets under **Settings > Secrets and variables > Actions** before tagging a signed release.

| Secret | Required for | Description |
|---|---|---|
| `APPLE_CERTIFICATE_BASE64` | Signing | Base64-encoded `.p12` export of your Developer ID Application certificate and private key (`base64 -i cert.p12 \| pbcopy`) |
| `APPLE_CERTIFICATE_PASSWORD` | Signing | Export password for the `.p12` file |
| `APPLE_SIGNING_IDENTITY` | Signing | Common name or SHA-1 fingerprint of the Developer ID Application certificate |
| `APPLE_API_KEY_BASE64` | Notarisation (API key) | Base64-encoded `.p8` App Store Connect API key |
| `APPLE_API_KEY_ID` | Notarisation (API key) | Key ID for the `.p8` key |
| `APPLE_API_ISSUER` | Notarisation (API key) | Issuer UUID for your App Store Connect team |
| `APPLE_ID` | Notarisation (Apple ID fallback) | Apple ID email address |
| `APPLE_TEAM_ID` | Notarisation (Apple ID fallback) | 10-character Apple Developer Team ID |
| `APPLE_APP_SPECIFIC_PASSWORD` | Notarisation (Apple ID fallback) | App-specific password for `notarytool` |

To test the workflow before adding Apple credentials, trigger **release-macos** manually with **Sign with Developer ID and notarize with Apple** unchecked. The job builds and uploads an ad-hoc preview `.dmg` as a workflow artifact.

## Upgrading and optional footage tools

To upgrade, download the new DMG and replace `pb-tokei.app` in `/Applications`. Rally Logs, `~/Library/Application Support/pb-tokei/`, model caches in `~/Library/Caches/pb-tokei/`, and window state are stored outside the app bundle and persist across upgrades.

The standalone app bundles Python 3.15, `pb-tokei`, PyTorch, and the built web UI. It does not bundle `ffmpeg`, `ffprobe`, or `yt-dlp`. Opening Rally Logs, viewing reports, and annotating already-converted videos work without them. To download or convert broadcast footage, install them with Homebrew:

```bash
brew install ffmpeg yt-dlp
```

Use **View > Check Footage Tools...** in the desktop app to verify that `ffmpeg`, `ffprobe`, and `yt-dlp` are on the app's `PATH`.
