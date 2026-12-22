# ttmlGET

A lightweight desktop utility inspired by [LRCGET](https://github.com/tranxuanthang/lrcget) for scanning local music libraries and fetching time-synced **`.ttml`** (and optional **`.lrc`**) lyrics directly from Apple Music.

Built with **Tauri v2**, **TypeScript**, **React**, **Tailwind CSS**, and **shadcn/ui** (with a minimal **Rust** shell for Apple Music login cookie capture and multi-core `lofty` scanning).

## Preview

### Library View
![ttmlGET library view showing synced syllable, line, manual, and missing tracks](docs/preview.png)

### Manual Search & Crosscheck Player
![ttmlGET search dialog with real-time word-by-word TTML preview player](docs/preview-player.png)

## Features

- **Built-in Apple Music Login:** Opens a compact Apple Music sign-in window and automatically captures your `media-user-token` cookie, developer token, and account storefront.
- **Multi-Core Library Scanner:** Scans local audio directories (`.mp3`, `.flac`, `.m4a`, `.aac`, `.ogg`, `.opus`, `.wav`, `.alac`, `.aiff`, `.wma`) in parallel across CPU cores using `lofty`, with a live import progress bar and SQLite caching.
- **Strict Title + Artist Matching:** `Fetch` and `Download Missing` require both title and artist (plus duration sanity check) to match closely before downloading, marking ambiguous tracks as **Manual** so wrong lyrics are never saved.
- **Crosscheck Player:** Click the **Play** button on any Apple Music search result to temporarily preview the `.ttml` synced in real time (word-by-word or line-by-line) against your local audio file before saving.
- **Optional `.lrc` Fallback:** Automatically converts downloaded `.ttml` into universal standard `[mm:ss.xx]` `.lrc` files locally (configurable in **Settings**).
- **Rate-Limit Friendly:** Configurable batch fetch delay (default `2.5s`) with automatic `429` retry/backoff and a live **Activity Logs** viewer.

## Getting Started

### Prerequisites

- **Node.js** (v18+)
- **Rust** (`cargo` / `rustc`)
- **Tauri v2 system dependencies** (Xcode Command Line Tools on macOS)

### Development

```bash
npm install
npm run tauri dev
```

### Production Build

```bash
npm run tauri build
```
