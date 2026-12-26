<div align="center">

<h1 align="center">
  <img src="docs/images/banner.svg" alt="WhisperDesk: local-first transcription and translation for macOS" width="100%" />
</h1>

[![CI](https://github.com/Muminur/whisperdesk/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/Muminur/whisperdesk/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/Muminur/whisperdesk)](https://github.com/Muminur/whisperdesk/releases/latest)
[![License](https://img.shields.io/github/license/Muminur/whisperdesk)](LICENSE)
[![Platform: macOS 13+ | Windows 10+ (limited)](https://img.shields.io/badge/platform-macOS%2013%2B%20%7C%20Windows%2010%2B%20%28limited%29-555555)](#platform-support)
[![Tauri 2](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white)](https://v2.tauri.app/)
[![Rust 1.88+](https://img.shields.io/badge/Rust-1.88%2B-B7410E?logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![React 19](https://img.shields.io/badge/React-19-087EA4?logo=react&logoColor=white)](https://react.dev/)

[Install](#install) · [Platform support](#platform-support) · [Features](#features) · [Screenshots](#screenshots) · [How it works](#how-it-works) · [Development](#development) · [Installation guide](docs/INSTALLATION.md)

</div>

WhisperDesk is a local-first macOS transcription and translation app built with Tauri 2, React 19, whisper-rs, and CTranslate2. On macOS, Whisper transcription and NLLB translation run entirely on-device. A Windows desktop build is distributed, but its current binary does not include local Whisper inference; see [Platform support](#platform-support).

<div align="center">
  <a href="docs/images/transcript-light.png?raw=true"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/transcript-dark.png" /><img src="docs/images/transcript-light.png" alt="A transcript open in WhisperDesk, with the audio waveform above its timestamped segments" width="900" /></picture></a>
</div>

## Project status

**Latest stable release: v1.0.2.** The one-line installer always installs the latest published release, currently v1.0.2.

The rest of this README describes the current source, which is ahead of that release: for example, v1.0.2 does not recover an interrupted recording, has no button to cancel a transcription, does not queue a recording behind a running transcription, and lists only the first 50 transcripts.

> [!WARNING]
> If you use v1.0.2: **Delete permanently** in the Trash deletes the transcript and its recording at once, even if you then cancel the confirmation. The current source waits for your answer.

> [!IMPORTANT]
> Neither v1.0.2 nor the current source has working live captions, batch transcription, AI actions, or sending of transcripts to Notion, Obsidian, or a webhook; see [Not available yet](#not-available-yet).

### Release highlights (v1.0.2)

- Network policy controls (Offline, Local Only, Allow All) to restrict network activity.
- More reliable watch-folder transcription that waits for files to finish copying and falls back to another model.
- Offline translation workflow and YouTube import hardening under strict network and dependency checks.

## Install

For Gatekeeper help, model setup, source builds, upgrades, and [troubleshooting](docs/INSTALLATION.md#troubleshooting-and-behaviour-notes), see the [installation guide](docs/INSTALLATION.md).

### macOS (one-liner)

```bash
curl -fsSL https://raw.githubusercontent.com/Muminur/whisperdesk/master/scripts/install.sh | bash
```

Downloads the latest release DMG, mounts it, validates and stages `WhisperDesk.app`, and safely replaces the copy in `/Applications`. On first launch, macOS may show a security prompt — go to **System Settings → Privacy & Security → Open Anyway**.

The installer prefers the native build for your Mac. On Apple Silicon, it can fall back to the Intel build through Rosetta when a release does not include an `aarch64` DMG. It never sends or stores GitHub credentials.

### Manual download

Visit [Releases](https://github.com/Muminur/whisperdesk/releases) and download the file for your computer:

| File                          | Architecture                                           |
| ----------------------------- | ------------------------------------------------------ |
| `WhisperDesk_*_aarch64.dmg`   | Apple Silicon (M1/M2/M3/M4/M5), when available         |
| `WhisperDesk_*_x64.dmg`       | Intel Mac; also works on Apple Silicon through Rosetta |
| `WhisperDesk_*_x64-setup.exe` | Windows 10+                                            |

### Windows

Run `WhisperDesk_*_x64-setup.exe` from the [latest release](https://github.com/Muminur/whisperdesk/releases/latest).

> [!IMPORTANT]
> The current Windows build supports the desktop shell and Windows audio capture, but it does **not** include local Whisper inference or offline NLLB translation, and it cannot save API keys. All three need macOS in this version. In the current source, the pages concerned say so and disable those controls, including the YouTube import; recording still works. See [what works on Windows](docs/INSTALLATION.md#what-works-on-windows).

### Models after installation

Models are downloaded separately and are not bundled with the app:

- On macOS, download a Whisper model from **Models** before local transcription.
- On macOS, for offline translation, open **Settings → Translation**, download **NLLB-200 Distilled 600M (int8)** (about 650 MB), choose a target language, and optionally enable auto-translate.
- Model downloads require network access (the **Allow All** network policy, which is the default). Once downloaded, local transcription and NLLB translation run without an API key and without uploading transcript content.

## Platform support

This table describes the current source.

| Feature                                      | macOS (Apple Silicon) | macOS (Intel) | Windows |
| -------------------------------------------- | :-------------------: | :-----------: | :-----: |
| Whisper model downloads                      |          ✅           |      ✅       |    —    |
| Local file transcription                     |          ✅           |      ✅       |    —    |
| Whisper acceleration                         |     Metal or CPU      |      CPU      |    —    |
| Offline translation (NLLB, on CPU)           |          ✅           |      ✅       |    —    |
| YouTube import (needs `yt-dlp` and `ffmpeg`) |          ✅           |      ✅       |    —    |
| Microphone recording                         |          ✅           |      ✅       |   ✅    |
| Transcription when a recording stops         |          ✅           |      ✅       |    —    |
| System audio and combined recording          |           —           |       —       |   ✅    |
| Recovery of an interrupted recording         |          ✅           |      ✅       |   ✅    |
| Tray and floating recorder                   |          ✅           |      ✅       |   ✅    |
| Transcript library and audio playback        |          ✅           |      ✅       |   ✅    |
| Watch folders                                |          ✅           |      ✅       |    —    |
| Saving API keys (system Keychain)            |          ✅           |      ✅       |    —    |
| Update checks and in-app updates             |          ✅           |      ✅       |   ✅    |

- **Recordings on Windows** are saved to the library without text.
- **Watch folders on Windows** cannot be added or changed, only paused or removed, and the files they find are not transcribed.
- **The Intel build on Apple Silicon** (through Rosetta) uses CPU inference, like an Intel Mac.

## Features

### Transcribe

- **Local file transcription on macOS** — transcribe MP3, WAV, M4A, FLAC, OGG, and OGA files on-device, with native file drop and click-to-select workflows, a choice of language (or translation to English), a progress bar, and **Cancel**.
- **Model manager on macOS** — download (an interrupted download resumes), SHA-256 verify, choose a default, and manage Whisper models from tiny through large-v3.
- **Hardware-aware inference** — Apple Silicon can use Metal; Intel Macs use CPU and cannot select an unsupported Metal backend.
- **Transcription progress** — progress is shown while a job runs and the segments appear when it finishes; completion, cancellation, and structured errors are correlated to the correct job.
- **Optional YouTube import on macOS** — download the audio of one video and then transcribe it. It is enabled only when compatible `yt-dlp` and `ffmpeg` binaries are installed, and the UI explains what is missing.

### Record

- **Recording** — select a microphone, monitor the live level, and start, pause, resume, or stop from the main window or the tray. On macOS, transcription starts when you stop; if another transcription is running, the recording waits its turn. On Windows the recording is saved to the library without text.
- **Recording recovery** — if the app or the computer stops during a recording, the audio is repaired at the next start and added to the library, dated when it was recorded and marked **(recovered)**. Quitting while recording saves it first.
- **Windows audio capture** — WASAPI system and combined microphone/system recording are available on Windows and disabled on macOS; the current Windows binary cannot locally transcribe those recordings.
- **Tray and floating recorder** — record from the menu bar (system tray on Windows) or a small draggable control; on macOS it follows every Space and stays above fullscreen apps. Closing the main window leaves the app running in the tray.
- **Single-instance state** — a second launch focuses the running app, and recording state remains synchronized across the main and floating webviews.

### Edit

- **Waveform** — play and seek recorded audio, and click a segment to seek.
- **Transcript editing** — edit segment text inline, use case-aware find and replace, and undo or redo (Cmd/Ctrl+Z, with Shift to redo).
- **Keyboard access** — each segment also has seek and edit buttons that work from the keyboard.

### Translate

- **Offline translation on macOS** — download the optional NLLB-200 int8 model, view cached dual subtitles, copy the translation, and optionally translate each completed transcript automatically. Editing a segment discards its cached translation.

### Library

- **Transcript library** — sort transcripts, load more in pages of 50, and star or unstar them.
- **Trash** — move transcripts to Trash, restore them, and permanently delete them after a confirmation that names the transcript. Trashed items are auto-purged after 30 days.

### Automation

- **Watch folders on macOS** — monitor configured folders and transcribe, in the background and with a selected language/model, the supported audio files that arrive while the app is running, once they stop changing.

### Settings and updates

- **Network policy** — **Offline** blocks all network requests, **Local Only** allows only local and private addresses, and **Allow All** is the default.
- **Secure settings** — on macOS, provider API keys are stored in the system Keychain. A settings file that cannot be read or understood is not silently overwritten: the app starts with the default settings, offline, and says which file it was. If a change to a setting cannot be saved, the app says why.
- **Updates** — signed-release update checks at startup and from Settings.
- **Appearance and language** — light, dark, and system themes, an About dialog, and an interface in English, Dutch, or German (the tray menu and messages from the backend are in English).

## Screenshots

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/library-light.png?raw=true"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/library-dark.png" /><img src="docs/images/library-light.png" alt="The Library page with a list of saved transcripts" width="430" /></picture></a>
      <br /><b>Library.</b> Open, sort, and star saved transcripts.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/translation-light.png?raw=true"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/translation-dark.png" /><img src="docs/images/translation-light.png" alt="A transcript shown side by side with its translation" width="430" /></picture></a>
      <br /><b>Translation.</b> Read the original and its offline translation side by side.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/transcribe-light.png?raw=true"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/transcribe-dark.png" /><img src="docs/images/transcribe-light.png" alt="The Transcribe File page with its file drop area and options" width="430" /></picture></a>
      <br /><b>Transcribe File.</b> Choose an audio file, a model, and a language.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/models-light.png?raw=true"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/models-dark.png" /><img src="docs/images/models-light.png" alt="The Models page with the available Whisper models" width="430" /></picture></a>
      <br /><b>Models.</b> Download Whisper models and choose the default.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/recording-light.png?raw=true"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/recording-dark.png" /><img src="docs/images/recording-light.png" alt="The Recording page with the audio source, input device, and level" width="430" /></picture></a>
      <br /><b>Recording.</b> Pick an input, record, and watch the live level.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/settings-light.png?raw=true"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/settings-dark.png" /><img src="docs/images/settings-light.png" alt="The Settings page" width="430" /></picture></a>
      <br /><b>Settings.</b> Set the network policy, translation, watch folders, and updates.
    </td>
  </tr>
</table>

## How it works

### Architecture

The React interface calls commands in the Rust backend and listens for its events. The database, the speech and translation engines, and the network policy check are all in the backend.

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 132}}}%%
flowchart TB
  ui["React 19 interface (main window and floating recorder)"]
  ipc["Tauri IPC (commands and events)"]
  commands["Command handlers"]
  audio["Audio (record, recover, decode)"]
  whisper["Transcription (whisper-rs, macOS)"]
  nllb["Offline translation (NLLB, macOS)"]
  models["Model manager"]
  guard["Network policy check"]
  db[("SQLite database")]
  files["App data folder (models, recordings, settings)"]
  keychain["Keychain (API keys, macOS)"]
  online["Model downloads (Hugging Face)<br/>Update Worker (Cloudflare)<br/>Update download (GitHub Releases)"]

  ui <--> ipc
  ipc <--> commands
  commands --> guard
  commands --> models
  commands --> audio
  commands --> whisper
  commands --> nllb
  commands --> db
  commands --> files
  commands --> keychain
  whisper --> audio
  whisper --> db
  audio --> db
  audio --> files
  models --> files
  models --> guard
  guard -->|"Allow All only"| online
```

The YouTube import and the DeepL test translation, when you use them, also need **Allow All**.

### From audio to text (macOS)

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 220}}}%%
flowchart TB
  mic["Microphone recording:<br/>WAV file and library<br/>entry saved"]
  file["Chosen file or<br/>YouTube audio"]
  watch["New file in a watch folder"]
  slot["One transcription at a time"]
  decode["Decode (Symphonia),<br/>mix to mono and resample<br/>to 16 kHz (Rubato)"]
  whisper["Whisper (Metal or CPU),<br/>segments saved in SQLite"]
  auto{"Auto-translate<br/>on and needed?"}
  nllb["NLLB-200 translation (CPU),<br/>saved in SQLite"]
  library["Transcript in the library"]

  mic --> slot
  file --> slot
  watch --> slot
  slot --> decode
  decode --> whisper
  whisper --> library
  whisper --> auto
  auto -->|"yes"| nllb
  library -->|"Translate"| nllb
  nllb --> library
```

While one transcription is running, recordings wait their turn in order, and watch-folder files wait until no recording is waiting. A file you choose on the **Transcribe File** page is refused instead, and you start it again afterwards.

Auto-translate is skipped when the transcript is already in the target language, and asks you to download the translation model if it is missing.

### Release and update

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 180}}}%%
flowchart TB
  tag["Maintainer pushes a version tag"]
  compare["The release workflow compares the tag with the declared versions"]
  ci["Runs the CI checks"]
  draft["Builds, signs and uploads to a draft release on GitHub Releases"]
  publish["Checks the expected files, then publishes"]
  ask["The app asks the Cloudflare Worker: is there a newer version?"]
  read["The Worker reads the latest published release on GitHub Releases"]
  address["The Worker sends the app a download address and signature"]
  download["The app downloads the bundle from GitHub Releases when you choose to install"]
  install["The app verifies the signature, installs and restarts"]
  none["The Worker answers with no content"]

  tag --> compare --> ci --> draft --> publish
  ask --> read
  read -->|"newer version with a signed bundle"| address
  address --> download --> install
  read -->|"no update for this computer"| none
```

## Not available yet

The repository contains code for much of the following, but the app does not offer it:

- Live captions, batch transcription, and AI summaries, prompts, and other actions. API keys saved under **Settings → API Keys** are not used by any feature yet.
- Sending a transcript to Notion, Obsidian, or a webhook. On macOS the Integrations page saves keys and destinations; only the DeepL test translation works.
- Exporting a transcript to a file, and searching the library.
- Folders, tags and smart folders, speaker diarization, and cloud transcription.
- `whisperdesk://` deep links, global keyboard shortcuts, and dictation.

## Tech stack

- **Frontend:** React 19, Tailwind CSS v4, Zustand, react-i18next, Lucide icons, wavesurfer.js
- **Backend:** Tauri 2, Rust, SQLite (rusqlite), whisper-rs 0.16.0
- **Audio:** Symphonia (decode), Rubato (resample), cpal (recording), hound (WAV writing)
- **Inference:** whisper-rs with Metal feature flag (macOS only)
- **Offline translation (macOS):** NLLB-200 Distilled 600M int8 through ct2rs/CTranslate2 with oneDNN + ruy on CPU
- **Backend export modules:** SRT, VTT, TXT, PDF, DOCX, HTML, CSV, JSON, Markdown, and `.whisper` archives
- **Backend integration modules:** Notion, Obsidian, signed webhooks, and DeepL

## Requirements

For release installation:

- macOS 13+ for local Whisper transcription and offline translation
- Windows 10+ for the currently limited Windows desktop/audio-capture build
- Apple Silicon is recommended for Metal-accelerated Whisper transcription; Intel Macs use CPU inference
- About 650 MB of additional disk space if the optional offline translation model is downloaded
- `yt-dlp` 2023.01.01 or newer and `ffmpeg`, only for YouTube import

For source builds:

- Rust 1.88+ and Node.js 22+
- macOS: Xcode Command Line Tools and CMake
- Windows: Microsoft C++ Build Tools and WebView2
- Several gigabytes of free build space; oneDNN is compiled from source on the first translation-enabled build

## Development

```bash
# Install the locked frontend dependencies
npm ci

# Run in development mode (hot reload)
npm run tauri dev

# Build a local macOS app without release-updater signing artifacts
CLANG_RT_DIR="$(xcrun clang -print-runtime-dir)"
RUSTFLAGS="-C link-arg=-L${CLANG_RT_DIR} -C link-arg=-lclang_rt.osx" \
  MACOSX_DEPLOYMENT_TARGET=13.0 \
  npx tauri build --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

### Checks and tests

```bash
npx tsc --noEmit        # type check
npm run lint            # ESLint; warnings fail
npm run format:check    # Prettier (npm run format rewrites the files)
npm test                # Vitest unit tests

cd src-tauri
cargo fmt --all -- --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test --lib -- --test-threads=4
```

The end-to-end specs in `e2e/` run with Playwright against the Vite dev server, with the Tauri backend stood in for, so they need no app build:

```bash
npx playwright install chromium    # once
npm run test:e2e
PW_CHANNEL=msedge npm run test:e2e # in the installed Edge instead (chrome works too)
```

The update Worker has its own dependencies and checks:

```bash
cd workers/updater
npm ci
npm run typecheck
npm test
```

## Reference

<details>
<summary><b>Project structure</b></summary>

```
src/                    # React frontend
  components/
    ai/                 # AiPanel, ProviderSelector (not shown in the app yet)
    batch/              # BatchDashboard, BatchJobCard
    captions/           # CaptionOverlay, CaptionControls, SpotlightBar
                          (not shown in the app yet)
    common/             # Layout, Sidebar, AboutDialog, ConfirmDialog, ErrorBoundary,
                          ErrorScreen, PlatformNotice
    editor/             # Waveform, TranscriptView, SegmentEditor, FindReplace,
                          DualSubtitles, VideoPlayer, SpeakerLabels
    export/             # ExportDialog (not shown in the app yet)
    integrations/       # IntegrationWizard and its tabs
    library/            # LibraryList, TranscriptDetail, SearchBar,
                          LibraryFilters, FolderTree
    recording/          # RecordingPanel, DeviceSelector, FloatingRecorder,
                          SpeakerCountHint, CloudTranscription
    settings/           # Default model, acceleration, API keys, translation, language,
                          network, watch folders, updates
    transcription/      # DropZone, ModelManager, PerformanceBar, TranscriptionSettings
  constants/            # Language lists
  hooks/                # usePlayer (wavesurfer.js audio player),
                          useUnavailableReason (platform notices)
  i18n/                 # Localization (en.json, nl.json, de.json)
  lib/                  # Shared types, auto-transcribe/translate, and the tray, recording,
                          library, watch-folder and job bridges
  pages/                # AiPage, BatchPage, CaptionsPage, IntegrationsPage, SettingsPage
  stores/               # Zustand stores, including translation and translation-model state
  styles/               # Global CSS (Tailwind)
  test/                 # Component and store tests

src-tauri/              # Rust backend
  src/
    audio/              # Decode, resample, mic recording, system audio,
                          combined capture, recovery
    batch/              # Batch processing queue and export
    ai/                 # LLM abstraction: AiProvider trait, ProviderRegistry,
                          OpenAI/Anthropic/Groq/Ollama providers, actions,
                          templates, cost estimation
    cloud_transcription/ # Cloud transcription: OpenAI Whisper, Deepgram,
                           Groq Whisper, ElevenLabs
    commands/           # Tauri command handlers
    database/           # SQLite + migrations, search, smart_folders, recordings, undo
    dictation/          # Dictation pipeline: accessibility, postprocessing,
                          AI correction, history
    diarization/        # Speaker diarization: tinydiarize, ElevenLabs, Deepgram providers
    export/             # Export serializers (formats listed below)
    import/             # YouTube import via yt-dlp, yt-dlp detection,
                          imported-audio storage
    integrations/       # Notion, Obsidian, webhooks, DeepL
    models/             # Model manager (download, verify, manage)
    shortcuts/          # Global shortcut manager and deep-link intents
    transcription/      # WhisperEngine + pipeline + streaming + VAD + translation +
                          filler word removal + hybrid cloud refinement
    translation/        # Offline NLLB engine, language mapping, model paths,
                          and engine lifecycle
    watch/              # Watch folder manager + audio file handler
    network/            # NetworkGuard module (HTTP policy enforcement)
    settings.rs         # AppSettings with AccelerationBackend and NetworkPolicy
    tray.rs             # Menu bar / system tray (state-aware icon, menu actions handled
                          in Rust to bypass webview suspension)
    error.rs            # Typed error enum (14 error categories with codes)
    keychain.rs         # macOS Keychain integration for API key storage
    logging.rs          # Tracing/logging infrastructure with daily log files
  migrations/           # SQL migration files (V001-V021)
  benches/              # Criterion benchmark suite
  tests/fixtures/       # Audio fixtures for tests

templates/docx/         # DOCX export template parts
docs/
  INSTALLATION.md       # Installation guide
  images/               # Banner and screenshots used in this README
e2e/                    # Playwright specs and a stand-in for the Tauri backend

scripts/
  install.sh            # One-liner macOS installer (downloads latest DMG
                          from GitHub Releases)
  reinstall.sh          # Rebuild from source and reinstall to /Applications
  clean-build-verify.sh # Clean rebuild with lint, type check, tests and app build
  generate-updater-keys.sh # Updater signing key pair

workers/
  updater/              # Cloudflare Worker serving Tauri auto-update manifests
```

</details>

<details>
<summary><b>Scripts</b></summary>

| Script                             | Purpose                                                                                                                            |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/install.sh`               | Detect Mac architecture, download the latest compatible DMG, and install to `/Applications`                                        |
| `scripts/reinstall.sh`             | Build from source, then replace the installed app, keeping user data (`--skip-build`, `--launch`, `--delete-data`, `--keep-data`)  |
| `scripts/clean-build-verify.sh`    | Clean rebuild, then type check, ESLint, Vitest, Prettier, `cargo fmt`, Clippy, Rust tests, the app build, and the Playwright specs |
| `scripts/generate-updater-keys.sh` | Generate Tauri updater signing key pair                                                                                            |

</details>

<details>
<summary><b>Database migrations</b></summary>

Migrations live in `src-tauri/migrations/` and run automatically on startup. They are additive: each one is applied once, in order, and none drops a table or column.

| Version | Description                                                       |
| ------- | ----------------------------------------------------------------- |
| V001    | Initial schema (transcripts, segments, speakers, models)          |
| V002    | FTS5 full-text search                                             |
| V003    | AI prompt templates                                               |
| V004    | Integrations                                                      |
| V005    | Export presets                                                    |
| V006    | Whisper job tracking                                              |
| V007    | Acceleration stats (backend, realtime factor, wall time)          |
| V008    | Smart folders (id, name, filter_json)                             |
| V009    | FTS index population for existing segments                        |
| V010    | Recordings and watch folder events                                |
| V011    | System audio path for recordings                                  |
| V012    | Dictation history (text, app target, timestamps)                  |
| V013    | Batch jobs and batch job items                                    |
| V014    | Batch job timestamps (started_at, completed_at, processing_ms)    |
| V015    | Batch job model and language settings                             |
| V016    | API keys service registry (actual keys stored in system Keychain) |
| V017    | Cached per-segment transcript translations                        |
| V018    | Offline translation model registry                                |
| V019    | Correct SHA-256 checksums for bundled Whisper model metadata      |
| V020    | Link persisted acceleration statistics to their transcript        |
| V021    | Discard a segment's cached translations when its text changes     |

</details>

<details>
<summary><b>Acceleration backends</b></summary>

| Backend      | Description                     | Status                                                     |
| ------------ | ------------------------------- | ---------------------------------------------------------- |
| Auto         | Use fastest available (default) | Supported                                                  |
| CPU          | Force software inference        | Supported                                                  |
| Metal        | Apple GPU via Metal             | Supported (Apple Silicon only — Intel Macs always use CPU) |
| CoreML + ANE | Apple Neural Engine             | Coming soon                                                |

</details>

<details>
<summary><b>Audio recording sources</b></summary>

| Source       | Description                       | Platform       |
| ------------ | --------------------------------- | -------------- |
| Microphone   | Input device capture via cpal     | Cross-platform |
| System Audio | WASAPI loopback capture           | Windows only   |
| Combined     | Mic + system audio simultaneously | Windows only   |

</details>

<details>
<summary><b>Backend export formats</b></summary>

The backend implements these serializers, but the current desktop navigation does not expose the export dialog yet.

| Format   | Description         | Features                                                      |
| -------- | ------------------- | ------------------------------------------------------------- |
| TXT      | Plain text          | Timestamps, speaker labels                                    |
| SRT      | SubRip subtitle     | Millisecond timestamps, speaker tags                          |
| VTT      | WebVTT subtitle     | Millisecond timestamps, speaker tags                          |
| PDF      | Formatted document  | A4, metadata, page breaks; Western European (Latin) text only |
| DOCX     | Word document       | Styles, speaker headings (OOXML)                              |
| HTML     | Web page            | Timestamps, speaker colors                                    |
| CSV      | Spreadsheet         | RFC 4180, per-segment rows                                    |
| JSON     | Structured data     | Metadata, segments, confidence scores                         |
| Markdown | Note format         | Speaker sections, Obsidian/Notion compatible                  |
| .whisper | WhisperDesk archive | ZIP containing manifest.json, transcript.json, optional audio |

PDF export uses a built-in font that covers only the Windows-1252 character set. A transcript with any other character is refused and no file is written; see [troubleshooting](docs/INSTALLATION.md#pdf-export-refuses-some-text).

</details>

## CI / CD

**CI** (`.github/workflows/ci.yml`) runs on pushes to `master` and `develop`, on pull requests to `master` and `develop`, and as part of every release:

| Job                   | Runner           | Runs                                                                                                             |
| --------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| Rust Checks           | `macos-latest`   | `cargo fmt --check`, Clippy (warnings fail), `cargo test --lib`                                                  |
| Rust Checks (Windows) | `windows-latest` | Clippy and `cargo test --lib`                                                                                    |
| Minimum Rust Version  | `ubuntu-latest`  | Fails if a locked dependency declares a newer Rust than the `rust-version` in `src-tauri/Cargo.toml`             |
| Frontend Checks       | `ubuntu-latest`  | `tsc --noEmit`, Vitest, ESLint, Prettier                                                                         |
| Playwright E2E        | `ubuntu-24.04`   | The `e2e/` specs in Chromium                                                                                     |
| Updater Worker        | `ubuntu-latest`  | Type check and tests of `workers/updater`                                                                        |
| Build macOS App       | `macos-latest`   | `tauri build --no-bundle`, only for pull requests and pushes to `master`/`develop`, after Rust + frontend checks |

**Release** (`.github/workflows/release.yml`) runs on every `v*` tag. It checks that the tag matches the version in `package.json`, `tauri.conf.json`, and `Cargo.toml`, then runs the CI checks. Only if they pass does it build and upload a draft release, which it publishes once the expected installers, updater bundles, and signature files are all there:

- macOS Apple Silicon: `WhisperDesk_*_aarch64.dmg`
- macOS Intel: `WhisperDesk_*_x64.dmg`
- Windows x64: `WhisperDesk_*_x64-setup.exe` + `WhisperDesk_*_x64_en-US.msi`

**Auto-update:** a Cloudflare Worker at `whisperdesk-updater.whisperdesk.workers.dev` proxies GitHub Releases to serve Tauri-compatible update manifests.

## Documentation

- [Installation guide](docs/INSTALLATION.md): installers, first launch, models, updating, and building from source.
- [What works on Windows](docs/INSTALLATION.md#what-works-on-windows).
- [Troubleshooting and behaviour notes](docs/INSTALLATION.md#troubleshooting-and-behaviour-notes), including where the app keeps its files and logs, and [what happens when the settings file is damaged](docs/INSTALLATION.md#the-settings-file-is-damaged-or-cannot-be-read).

## Feedback

Report problems and send requests in the [issue tracker](https://github.com/Muminur/whisperdesk/issues).

## License

[MIT](LICENSE)
