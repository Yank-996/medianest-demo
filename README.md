# MediaNest

**English** | [简体中文](README.zh-CN.md)

> A self-hosted home media library for local disks, cloud mounts, online video, live TV and music — all in one web interface.

**This project was entirely programmed with Doubao Workbench (豆包工作台) AI.** This is a sanitized public demo. You are welcome to use it, test it and report issues.

[Project site and full guide](https://yank8695.github.io/medianest-demo/) · [Fake-data demo](https://yank8695.github.io/medianest-demo/demo.html) · [Run the full app in Codespaces](https://codespaces.new/Yank8695/medianest-demo) · [Screenshots](docs/screenshots)

![MediaNest home screen](docs/screenshots/home.png)

---

## Overview

MediaNest is a media server built with Node.js built-in modules and embedded SQLite, with no third-party runtime dependencies. It indexes one or more disk folders into movie, TV, home video, photo and music libraries, then lets you browse, scrape and play them from a browser on desktop, phone or tablet.

The project is designed to be self-contained and easy to run:

- No Docker, external database or frontend build step required.
- Your original media files are never moved or deleted.
- Metadata, lyrics, artwork and playback progress stay in the local `data` / `cache` folders.
- Runs on Windows, Linux and macOS, with an optional Android WebView shell.

## Features

- **Multiple library types**: `movies`, `tvshows`, `music`, `homevideos` (photos and family videos) and `mixed` (auto-detect).
- **Local and cloud storage**: ordinary disks, CloudDrive2 and WebDAV mounts can be scanned by path.
- **Metadata scraping**: Douban, TMDB and other configurable providers; NFO read/write, posters, actors and safe fallbacks.
- **Subtitles**: external subtitle detection, online Chinese subtitle search, local subtitle library, adjustable size/color/outline/position.
- **Player**: direct play first, automatic transcoding for HEVC and other unsupported formats; audio tracks, subtitles, speed control and resume.
- **Web gestures**: single tap in the center to play/pause, double tap for fullscreen, long-press the right side for temporary 1.5× playback — on desktop and mobile.
- **Live TV and online video**: IPTV m3u sources, EPG, channel favorites; TVBox config import, source speed testing and switching.
- **Music library**: album/artist grouping, embedded tags and artwork; embedded lyrics, local LRC, NetEase Cloud Music and LRCLIB lyrics, with optional Chinese translations for foreign songs.
- **Music player**: NetEase-inspired layout with vinyl artwork, scrolling lyrics, queue, sequential/reverse/shuffle playback.
- **Multi-user**: login, per-library visibility, separate favorites and watch progress.

## Demo and Privacy

This repository is a **sanitized demo export** with **synthetic demo media** used only by the Codespaces tour. It does **not** contain:

- Personal media files, music files or images.
- Personal disk paths, LAN IP addresses, server usernames or passwords.
- Watch history, favorites, playback progress or a personal scan database.
- Scraped metadata, lyric caches, artwork caches, logs or real live-source subscriptions.
- API keys, cookies, access tokens or proxy credentials.

Everything under `demo/media` is fictional: invented titles, abstract posters, synthetic family photos and silent sample clips. It is there so a Codespace can boot with five populated libraries. On first run for your own library, create your own `data/config.json` and point it at your own media folders.

> Only index and play media you own or are authorized to access. Scraped descriptions, posters, ratings, live streams and online videos come from third-party sites; copyright belongs to their respective owners.

## Quick Start

### Requirements

- **Node.js 22.5 or newer** (for built-in `node:sqlite`).
- Optional: **FFmpeg / FFprobe** for transcoding, media probing and thumbnails.
- Optional: a modern browser (Chrome, Edge, Safari, Firefox).

### Try without installing

- **Static fake-data demo** — <https://yank8695.github.io/medianest-demo/demo.html>: click through the five library types, player, music and settings. No database, no real sources.
- **Full app in Codespaces** — <https://codespaces.new/Yank8695/medianest-demo>: starts the real Node.js app with FFmpeg and the synthetic `demo/media` library on port 8099.

If you open a Codespace manually, run `bash .devcontainer/setup.sh` once, then `npm start`.

There are no npm dependencies, so `npm install` is not required.

### 1. Clone

```bash
git clone https://github.com/Yank8695/medianest-demo.git
cd medianest-demo
```

### 2. Create local configuration

```bash
mkdir -p data
cp config.example.json data/config.json
```

Windows Command Prompt:

```bat
mkdir data
copy config.example.json data\config.json
```

Edit `data/config.json` and replace the library paths with your own folders. A minimal library entry looks like this:

```json
{
  "id": "movies",
  "name": "Movies",
  "type": "movies",
  "path": "D:/Media/Movies",
  "paths": ["D:/Media/Movies"],
  "kind": "local",
  "enabled": true,
  "scanOnStart": false
}
```

Supported `type` values: `movies`, `tvshows`, `music`, `homevideos` (photos and family videos) and `mixed` (auto-detect). There is no separate `photos` type.

### 3. Start

```bash
npm start
```

Or:

```bash
node server/src/main.js
```

Default URL:

```text
http://127.0.0.1:8099
```

From another device on the same LAN:

```text
http://<this-computer-LAN-IP>:8099
```

### 4. Add a library

Open **Settings → Libraries → New Library**, choose a folder and type, save, then scan. You can also define libraries in `data/config.json` before starting.

### 5. Enable login (optional)

Authentication is disabled in the example config. For shared LAN use, open **Settings → Users & Login**, create an administrator and enable “require login”. Never keep an empty password in production.

## Configuration

Common fields in `data/config.json`:

| Field | Description |
| --- | --- |
| `serverName` | Name shown in the UI and About page |
| `port` | Listen port, default `8099` |
| `bind` | `0.0.0.0` for LAN access, `127.0.0.1` for local only |
| `dataDir` | Database, lyrics, subtitles and user data |
| `cacheDir` | Artwork, thumbnails and temporary transcoding files |
| `libraries` | Array of libraries with `id`, `name`, `type`, `path`, `paths` |
| `ffmpegPath` | `auto` or an explicit ffmpeg path |
| `auth.usersEnabled` | Require account login |
| `scrape.tmdbApiKey` | Optional TMDB API key |
| `network.proxy` | Optional proxy for scraping or online sources |

See `server/src/config.js` for all defaults.

## Project Layout

```text
medianest-demo/
├─ server/
│  ├─ src/                 # Node.js server source
│  └─ defaults/            # Placeholder online-video and live-TV source examples
├─ web/
│  ├─ js/                  # Vanilla JavaScript frontend
│  ├─ css/                 # Themes and layout
│  ├─ assets/              # Icons
│  └─ vendor/              # hls.js / mpegts.js player kernels
├─ android/                # Optional Android WebView shell
├─ docs/                   # GitHub Pages guide and fake-data demo.html
├─ demo/media/             # Synthetic demo library for Codespaces
├─ .devcontainer/          # Codespaces setup for the full app
├─ config.example.json     # Example config with no personal paths
├─ start.bat               # Windows launcher
├─ start.sh                # Linux/macOS launcher
└─ README.md / README.zh-CN.md
```

Runtime folders `data/`, `cache/`, `logs/` and `runtime/` are intentionally ignored by Git.

## Tech Stack

- Node.js 22+, built-in modules only.
- `node:sqlite` for the local index.
- Vanilla JavaScript, HTML and CSS; no frontend framework or bundler.
- FFmpeg / FFprobe for transcoding and media probing.
- hls.js and mpegts.js player kernels (bundled in `web/vendor`).
- Optional Android WebView shell.

## References and Credits

The UI and feature design were informed by these open-source projects:

- [Jellyfin](https://github.com/jellyfin/jellyfin) — media organization, metadata fields and multi-user permissions.
- [Emby](https://github.com/MediaBrowser/Emby) — interface structure, player settings and library interactions.
- [Amane](https://github.com/sqzw-x/amane) — multi-source movie scraping, number-based metadata aggregation and site-specific parsers.
- [LibreTV](https://github.com/LibreSpark/LibreTV) — online source aggregation and source switching.
- [TVBoxOSC](https://github.com/o0HalfLife0o/TVBoxOSC) — TVBox subscription compatibility.
- [hls.js](https://github.com/video-dev/hls.js) — HLS playback kernel.
- [mpegts.js](https://github.com/xqq/mpegts.js) — low-latency FLV/TS playback kernel.

These projects are not affiliated with or endorsing MediaNest. Third-party licenses remain in `web/vendor`.

## FAQ

**`node:sqlite` is missing at startup?**  
Upgrade to Node.js 22.5 or newer.

**The page loads but shows no media?**  
Check that paths in `data/config.json` exist, the library is enabled, then run a manual scan in Settings.

**Video is black or does not play?**  
Check browser codec support. HEVC and similar formats need FFmpeg transcoding; verify `ffmpegPath`.

**Scraping returns nothing?**  
Some sources are region-blocked or need cookies/API keys. Test source connectivity in Settings and configure a proxy or TMDB key if needed.

**Music has no lyrics?**  
Embedded lyrics and a same-name `.lrc` file are tried first, then NetEase/LRCLIB. Online APIs may rate-limit; retry from the track context menu later.

## Testing and Feedback

Issues, test reports and suggestions are welcome. Please do not post personal media paths, passwords, API keys, cookies or unauthorized media in issues.

If this project helps you, a Star, Fork or test report is appreciated.

## License

Original code is released under the MIT License; see [LICENSE](LICENSE). Third-party components keep their own licenses.