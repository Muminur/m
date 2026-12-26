# Installing WhisperDesk

The latest published release is v1.0.2. Release installers contain the application only; Whisper transcription models and the optional offline translation model are downloaded from inside WhisperDesk. Where this guide describes how the app behaves, it follows the current source, which is ahead of v1.0.2.

## macOS one-line installer

```bash
curl -fsSL https://raw.githubusercontent.com/Muminur/whisperdesk/master/scripts/install.sh | bash
```

This command downloads the installer script from `master`, but the script installs the latest published GitHub Release rather than an unreleased source revision. It requires macOS 13 or newer and:

1. Detects Apple Silicon (`arm64`) or Intel (`x86_64`).
2. Resolves GitHub's public latest-release redirect without an API token or other credentials, so it does not depend on the unauthenticated API rate limit.
3. Downloads the matching DMG over HTTPS.
4. Mounts the DMG and validates the expected app name and bundle identifier.
5. Stages the new app before replacing `/Applications/WhisperDesk.app`, restoring the previous copy if the final swap fails.
6. Cleans up the mounted image and permission-restricted temporary files.

On Apple Silicon, the installer prefers an `aarch64` DMG. If a release only has an `x64` DMG, it installs that build with a Rosetta warning. An Apple Silicon DMG is never offered to an Intel Mac.

To inspect the installer before running it:

```bash
curl -fsSL https://raw.githubusercontent.com/Muminur/whisperdesk/master/scripts/install.sh
```

## Manual installation

Open the [latest GitHub Release](https://github.com/Muminur/whisperdesk/releases/latest) and select the appropriate file:

| Asset                         | Use on                                      |
| ----------------------------- | ------------------------------------------- |
| `WhisperDesk_*_aarch64.dmg`   | Apple Silicon, when the release provides it |
| `WhisperDesk_*_x64.dmg`       | Intel Mac, or Apple Silicon through Rosetta |
| `WhisperDesk_*_x64-setup.exe` | Windows 10+                                 |
| `WhisperDesk_*_x64_en-US.msi` | Windows 10+ administrative/MSI deployment   |

The Windows package currently provides the desktop shell and Windows audio capture, but it does not include local Whisper inference or offline NLLB translation. Local transcription is supported on macOS only in this version, and so is saving API keys. See [What works on Windows](#what-works-on-windows).

On macOS, open the DMG and copy WhisperDesk to Applications. If Gatekeeper blocks the first launch, open **System Settings → Privacy & Security** and choose **Open Anyway** for WhisperDesk.

## First launch and platform choices

- Allow **Microphone** access when prompted if you want to record audio.
- On macOS, recording supports the microphone. **System** and **Both** are Windows-only choices and are disabled rather than silently falling back to the microphone.
- Apple Silicon Macs can use Metal acceleration. Intel Macs use CPU inference, and the unavailable Metal setting is disabled.
- On macOS, the floating recorder appears as a draggable pill on first launch, remains visible across Spaces and fullscreen apps, and does not steal focus. Toggle it from **Floating Recorder** in the menu bar tray. Its visibility choice is remembered.
- Closing the main window leaves WhisperDesk running in the tray. Quit it with **Quit WhisperDesk** in the tray menu.
- On macOS, choose **Transcribe File** in the sidebar to process an existing audio file.

### What works on Windows

The speech engine, the offline translation engine and secure key storage are built for macOS only, so Windows does not have them. In the current source, the pages concerned say so; v1.0.2 does not.

- Model downloads, the file drop area and **Transcribe** buttons, offline translation, the YouTube import, the acceleration choices and saving keys or secrets are disabled. On the Integrations page only the Obsidian vault can still be set.
- Recording works. Each recording is saved to the library without text.
- Watch folders cannot be added or changed, only paused or removed, and the files they find are not transcribed.

## Downloading models

No speech or translation model is bundled in the installer. Model downloads need the network policy (**Settings → Network Policy**) to be **Allow All**, which is the default.

### Local transcription on macOS

1. Open **Models**.
2. Download a Whisper model. Smaller models use less disk and run faster; larger models are generally more accurate.
3. Optionally choose the default model in **Settings** for tray and automatic transcription.

If a Whisper download is interrupted, downloading the model again resumes it. Cancelling a download discards what was fetched. A finished download is checked against its SHA-256 checksum.

On Windows there is no transcription engine, so the **Models** page disables its download buttons and says why. v1.0.2 still offers the downloads, but a downloaded model cannot be used there.

### Offline translation on macOS

1. Open **Settings → Translation**.
2. Download **NLLB-200 Distilled 600M (int8)**, which uses about 650 MB.
3. Choose a target language: English, Bangla (Bengali), Chinese (Simplified), Hindi, Spanish, Arabic, Portuguese, Russian, French, Urdu, or Japanese.
4. Optionally enable **Auto-translate after transcription**.

The model download requires external network access; an interrupted one starts over. Afterward, NLLB translation runs locally on CPU and does not require an API key.

## Optional YouTube import dependencies

YouTube import is available on macOS only. The **Transcribe File → Import from YouTube** control stays disabled until both `yt-dlp` (2023.01.01 or newer) and `ffmpeg` are installed. With Homebrew:

```bash
brew install yt-dlp ffmpeg
```

WhisperDesk also detects compatible binaries available on `PATH` and common Homebrew locations. These tools are optional and are not installed by the one-line app installer.

Paste the link of a single video (a `youtube.com` watch or Shorts link, `youtu.be`, or `music.youtube.com`). Playlist, channel, and search links, and streams that are still live, are refused. Importing needs the **Allow All** network policy. The audio is downloaded as WAV and selected on the **Transcribe File** page; press **Transcribe** to process it. A download that has not been transcribed is removed when you import again a day or more later. The download shows no percentage and has no cancel button; quitting WhisperDesk stops it.

## Updating or reinstalling

Running the one-line installer again replaces only `/Applications/WhisperDesk.app`; application data and downloaded models are preserved.

v1.0.2 includes the signed updater archive required for in-app update checks. Re-run the one-line installer or install a newer DMG manually to move forward from previous releases.

WhisperDesk checks for updates when it starts, and **Settings → Updates** checks again and installs an available one, then restarts the app. Installation is refused while a recording is running, and both need the **Allow All** network policy.

For a source checkout, `scripts/reinstall.sh` builds the app and then replaces the installed copy. It keeps your database, models, settings, and recordings, and a failed build leaves the installed app as it was:

```bash
./scripts/reinstall.sh --launch
```

Use `--skip-build` to install an app already built in `src-tauri/target`. `--delete-data` also deletes WhisperDesk's Application Support data (database, models, settings, and recordings), caches, saved state, and preferences. This cannot be undone.

## Building the current source

WhisperDesk source builds require Rust 1.88+, Node.js 22+, Git, and the current [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/).

For a macOS desktop build, install Xcode Command Line Tools and CMake first:

```bash
xcode-select --install
brew install cmake
```

Then build a local macOS app from a checkout. The Clang runtime link flags support the Metal dependency on macOS 13, while the config override avoids generating release-updater artifacts that require the private signing key used only by release automation:

```bash
npm ci
CLANG_RT_DIR="$(xcrun clang -print-runtime-dir)"
RUSTFLAGS="-C link-arg=-L${CLANG_RT_DIR} -C link-arg=-lclang_rt.osx" \
  MACOSX_DEPLOYMENT_TARGET=13.0 \
  npx tauri build --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'
./scripts/reinstall.sh --skip-build --launch
```

The first macOS build compiles oneDNN for offline NLLB translation. It can take substantially longer than later builds and needs several gigabytes of free temporary build space. Do not commit or publish updater private keys, API keys, Keychain exports, `.env` files, or other credentials. Release installation does not require Rust, Node.js, Xcode, or CMake.

On Windows, install Microsoft C++ Build Tools and WebView2 as described in the Tauri prerequisites before building. The current source still excludes whisper-rs, NLLB and key storage from Windows, so a Windows source build has the same limitations as the release package.

## Troubleshooting and behaviour notes

These notes describe the current source.

### Where WhisperDesk keeps its files

- Database, models, recordings, imported audio, and settings: `~/Library/Application Support/com.whisperdesk.app` on macOS, `%APPDATA%\com.whisperdesk.app` on Windows.
- Logs: release builds write a daily file, `whisperdesk.log.<date>` (UTC), to `~/Library/Logs/WhisperDesk/` (on Windows, `%USERPROFILE%\Library\Logs\WhisperDesk\`). Development builds log to the terminal.

### The settings file is damaged or cannot be read

If WhisperDesk cannot read or understand `settings.json` when it starts, it uses the default settings with the network policy set to **Offline**, and shows a message that names the file. Model downloads, update checks, YouTube import and DeepL do not work until you choose **Allow All** in **Settings → Network Policy**. If you used **Local Only** before, choose that again instead; those four stay blocked under it, as they were.

- A damaged file is copied to `settings.json.corrupt-<timestamp>` and then replaced, so your old values are in the copy. If that fails, the file is left as it was, and is first kept as `settings.json.corrupt-<timestamp>` when you change a setting.
- A file that cannot be opened, for example because another program is holding it, is left where it is and is used again if it can be read at a later start. If you change a setting before then, the old file is first kept as `settings.json.unreadable-<timestamp>`, and WhisperDesk stays offline until you change the network policy.
- If only some values are invalid, just those are reset and a copy of the file is kept as `settings.json.invalid-<timestamp>`; an invalid network policy becomes **Offline**. If the copy cannot be made or the repaired settings cannot be saved, the file is left as it was, and is first kept under such a name when you change a setting.

If the old file cannot be kept under its new name when you change a setting, the change is not saved and a message says why.

Having no settings file at all, as on a first start, is not an error: the normal defaults apply, including **Allow All**.

### The app or the computer stopped during a recording

At the next start, WhisperDesk repairs the audio and adds it to the library with the title **Recording YYYY-MM-DD HH:MM (recovered)**, dated when the recording started. On macOS, open it and press **Transcribe**. If a recording of both microphone and system audio has a microphone file that is damaged beyond repair, the system audio is added on its own and the damaged file is left on disk. Quitting WhisperDesk while recording saves the recording first. If capture fails, the audio recorded up to that point is kept and a message says so.

### A download, update check, or import is blocked

**Offline** blocks all network requests, and **Local Only** allows only local and private addresses. Model downloads, update checks, YouTube import, and DeepL need **Allow All** in **Settings → Network Policy**. If you did not choose **Offline** yourself, see [the settings file note](#the-settings-file-is-damaged-or-cannot-be-read).

### A watch folder says "Not watching"

WhisperDesk cannot watch the folder, for example because it is missing or unreadable. Check that it exists, then disable and enable it. Files that arrived while WhisperDesk was not running are not picked up; transcribe those with **Transcribe File**.

### PDF export refuses some text

PDF export uses a built-in font limited to Western European (Latin, Windows-1252) characters. A transcript with any other character (for example Bangla, Arabic, Chinese, Japanese, or Cyrillic text) is refused and no file is written; the message names the character. Use TXT, DOCX, HTML, Markdown, SRT, VTT, CSV, or JSON instead. The export dialog is not yet part of the app.

### A webhook to a local or private address is refused

Webhooks are sent only over `https` to public internet addresses. `localhost`, loopback, private, link-local, and similar addresses are refused, whether written in the URL or returned by DNS, and redirects are not followed. The check is there to keep webhooks away from services on your own computer or network. A webhook to a host name is also sent directly, never through a proxy, so it does not get through on a network that only allows outbound traffic through one. Sending from the app is not available yet.

### Obsidian export creates "Title (2).md"

An export only replaces a note that WhisperDesk wrote for the same transcript (recorded as `whisperdesk_id` in the note's front matter). If another note already has that name, it is left alone and the new one is saved as `Title (2).md`, `Title (3).md`, and so on. Exporting to Obsidian from the app is not available yet.
