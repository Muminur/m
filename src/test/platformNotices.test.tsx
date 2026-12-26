import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { open } from "@tauri-apps/plugin-dialog";
import { toast } from "sonner";
import { ModelManager } from "@/components/transcription/ModelManager";
import { DropZone } from "@/components/transcription/DropZone";
import { TranscriptDetail } from "@/components/library/TranscriptDetail";
import { TranslationSettings } from "@/components/settings/TranslationSettings";
import { DualSubtitles } from "@/components/editor/DualSubtitles";
import { ApiKeySettings } from "@/components/settings/ApiKeySettings";
import IntegrationsPage from "@/pages/IntegrationsPage";
import BatchPage from "@/pages/BatchPage";
import CaptionsPage from "@/pages/CaptionsPage";
import { DefaultModelSettings } from "@/components/settings/DefaultModelSettings";
import { WatchFolderSettings } from "@/components/settings/WatchFolderSettings";
import { LibraryList } from "@/components/library/LibraryList";
import { FloatingRecorder } from "@/components/recording/FloatingRecorder";
import { IntegrationWizard } from "@/components/integrations/IntegrationWizard";
import { SettingsPage } from "@/pages/SettingsPage";
import { useLibraryStore } from "@/stores/libraryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useTranslationModelStore } from "@/stores/translationModelStore";
import { useModelStore } from "@/stores/modelStore";
import { usePlatformStore } from "@/stores/platformStore";
import { useTranscriptionJobStore } from "@/stores/transcriptionJobStore";
import { useTranscriptStore } from "@/stores/transcriptStore";
import { initTranscriptionJobBridge } from "@/lib/transcriptionJobBridge";
import type { WhisperModel } from "@/lib/types";
import i18n from "@/i18n";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  dragDrop: null as null | ((event: { payload: Record<string, unknown> }) => void),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
  emit: vi.fn(() => Promise.resolve()),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (callback: (event: { payload: Record<string, unknown> }) => void) => {
      mocks.dragDrop = callback;
      return Promise.resolve(() => {});
    },
  }),
}));
vi.mock("@/components/editor/Waveform", () => ({ Waveform: () => null }));
vi.mock("@/components/transcription/PerformanceBar", () => ({ PerformanceBar: () => null }));

const NO_TRANSCRIPTION = "Transcription is not available on Windows in this version.";
const NO_TRANSLATION = "Offline translation is not available on Windows in this version.";
const NO_KEYS = "Saving keys is not available on Windows in this version.";

const initialPlatform = usePlatformStore.getState();
const windows = () =>
  usePlatformStore.setState({
    os: "windows",
    transcription: false,
    translation: false,
    secureStorage: false,
  });
const macos = () =>
  usePlatformStore.setState({
    os: "macos",
    transcription: true,
    translation: true,
    secureStorage: true,
  });

const model = (id: string, overrides?: Partial<WhisperModel>): WhisperModel => ({
  id,
  displayName: `Model ${id}`,
  fileSizeMb: 100,
  downloadUrl: `https://example.com/${id}`,
  isDownloaded: false,
  isDefault: false,
  supportsTdrz: false,
  supportsEnOnly: false,
  createdAt: 1700000000,
  ...overrides,
});

let models: WhisperModel[];

/** A recording that has no text yet. */
const UNTRANSCRIBED = {
  transcript: {
    id: "t1",
    title: "Recording",
    createdAt: 1,
    updatedAt: 1,
    durationMs: 60_000,
    isStarred: false,
    isDeleted: false,
    speakerCount: 0,
    wordCount: 0,
    audioPath: "/audio/t1.wav",
    metadata: {},
  },
  segments: [],
  speakers: [],
};

async function show(element: React.ReactElement, path = "/") {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<MemoryRouter initialEntries={[path]}>{element}</MemoryRouter>);
  });
  return view;
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  models = [model("base")];
  mocks.dragDrop = null;
  vi.mocked(open).mockReset();
  vi.mocked(toast.success).mockReset();
  mocks.invoke.mockReset().mockImplementation((command: string) => {
    if (command === "list_models") return Promise.resolve(models);
    if (command === "get_transcript") return Promise.resolve(UNTRANSCRIBED);
    if (command === "check_youtube_import_status") {
      return Promise.resolve({
        available: true,
        ytDlp: { status: "available" },
        ffmpegAvailable: true,
      });
    }
    return Promise.resolve();
  });
  useModelStore.setState({ models: [], downloadProgress: {}, isLoading: false, error: null });
  useTranscriptionJobStore.setState({
    selectedFile: null,
    fileJob: null,
    youtubeImport: null,
    viewers: 0,
    jobsByTranscript: {},
  });
  useTranscriptStore.getState().clearCurrent();
  useTranslationModelStore.setState({ models: [], downloadProgress: {}, error: null });
  useSettingsStore.setState({ settings: null });
  macos();
});

describe("without the speech engine", () => {
  beforeEach(() => {
    windows();
  });

  it("says so on the Models page and offers no download", async () => {
    await show(<ModelManager />);

    expect(screen.getByRole("status")).toHaveTextContent(NO_TRANSCRIPTION);
    const download = screen.getByRole("button", { name: "Download" });
    expect(download).toBeDisabled();
    expect(download).toHaveAccessibleDescription(NO_TRANSCRIPTION);

    act(macos);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download" })).toBeEnabled();
  });

  it("says so on the Transcribe page and does not invite a model download", async () => {
    models = [];
    await show(<DropZone />, "/transcribe");

    expect(screen.getByRole("status")).toHaveTextContent(NO_TRANSCRIPTION);
    expect(screen.queryByText("Download a model")).not.toBeInTheDocument();
  });

  it("takes no file and starts nothing on the Transcribe page", async () => {
    models = [model("base", { isDownloaded: true, isDefault: true })];
    await show(<DropZone />, "/transcribe");

    const dropArea = screen.getByRole("button", { name: /Drop audio file/ });
    expect(dropArea).toHaveAttribute("aria-disabled", "true");
    expect(dropArea).toHaveAccessibleDescription(NO_TRANSCRIPTION);
    fireEvent.click(dropArea);
    fireEvent.keyDown(dropArea, { key: "Enter" });
    expect(open).not.toHaveBeenCalled();

    act(() => mocks.dragDrop?.({ payload: { type: "drop", paths: ["/a/talk.wav"] } }));
    expect(useTranscriptionJobStore.getState().selectedFile).toBeNull();

    // A file picked before the answer arrived cannot be transcribed either.
    act(() => useTranscriptionJobStore.getState().selectFile({ path: "/a.wav", name: "a.wav" }));
    const start = screen.getByRole("button", { name: "Transcribe" });
    expect(start).toBeDisabled();
    expect(start).toHaveAccessibleDescription(NO_TRANSCRIPTION);
  });

  const sent = () => mocks.invoke.mock.calls.map(([command]) => command as string);
  const youtubeControls = () => [
    screen.getByPlaceholderText(/youtube\.com/),
    screen.getByRole("button", { name: "Import" }),
  ];

  it("offers no YouTube import, whose audio could not be found or used", async () => {
    await show(<DropZone />, "/transcribe");

    for (const control of youtubeControls()) {
      expect(control).toBeDisabled();
      expect(control).toHaveAccessibleDescription(NO_TRANSCRIPTION);
    }
    // One notice says why, for everything on the page.
    expect(screen.getAllByRole("status")).toHaveLength(1);

    act(macos);
    expect(youtubeControls()[0]).toBeEnabled();
  });

  it("sends no import for a link typed before the answer arrived", async () => {
    macos();
    await show(<DropZone />, "/transcribe");
    const [link, start] = youtubeControls();
    fireEvent.change(link, { target: { value: "https://youtube.com/watch?v=1" } });

    act(windows);
    // React still delivers a key to a disabled field.
    await act(async () => void fireEvent.keyDown(link, { key: "Enter" }));
    await act(async () => void fireEvent.click(start));

    expect(sent()).not.toContain("import_youtube");
  });

  it("gives no advice about yt-dlp, which installing would not help", async () => {
    mocks.invoke.mockImplementation((command: string) =>
      Promise.resolve(
        command === "check_youtube_import_status"
          ? { available: false, ytDlp: { status: "notFound" }, ffmpegAvailable: false }
          : command === "list_models"
            ? []
            : undefined
      )
    );

    await show(<DropZone />, "/transcribe");

    expect(sent()).toContain("check_youtube_import_status");
    expect(screen.queryByText(/yt-dlp/)).not.toBeInTheDocument();
  });

  it("does not call a YouTube download ready to transcribe", async () => {
    const dispose = await initTranscriptionJobBridge();
    mocks.invoke.mockImplementation((command: string) =>
      command === "import_youtube"
        ? Promise.resolve({ audioPath: "/yt/talk.wav", title: "Talk" })
        : Promise.resolve()
    );

    await act(async () => {
      await useTranscriptionJobStore.getState().importYouTube("https://youtube.com/watch?v=1");
    });

    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      "Downloaded Talk. Transcription is not available on Windows in this version.",
      expect.objectContaining({ action: undefined })
    );
    dispose();
  });

  it("disables Transcribe on the transcript page and says why", async () => {
    await show(
      <Routes>
        <Route path="/library/:id" element={<TranscriptDetail />} />
      </Routes>,
      "/library/t1"
    );

    const start = await screen.findByRole("button", { name: "Transcribe" });
    expect(start).toBeDisabled();
    expect(start).toHaveAccessibleDescription(NO_TRANSCRIPTION);
    expect(screen.getByText(NO_TRANSCRIPTION)).toBeVisible();
  });
});

describe("the YouTube import help", () => {
  const outdated = { status: "outdated", version: "2023.01.01", minimum: "2025.01.01" };
  const missing = { status: "notFound" };

  async function helpFor(ytDlp: object) {
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "list_models") return Promise.resolve([]);
      if (command === "check_youtube_import_status") {
        return Promise.resolve({ available: false, ytDlp, ffmpegAvailable: false });
      }
      return Promise.resolve();
    });
    await show(<DropZone />, "/transcribe");
  }

  // On a build that can use the import: without the engine there is no help.
  it.each(["windows", "linux"] as const)("names no installer command on %s", async (os) => {
    usePlatformStore.setState({ os });

    await helpFor(missing);

    expect(
      screen.getByText(
        "YouTube import requires yt-dlp and ffmpeg. Install the missing tools and make them available on PATH."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/brew/)).not.toBeInTheDocument();
  });

  it("says that both tools must be on the PATH when yt-dlp is outdated", async () => {
    usePlatformStore.setState({ os: "windows" });

    await helpFor(outdated);

    expect(
      screen.getByText(
        "Update yt-dlp to 2025.01.01 or newer and install ffmpeg. yt-dlp and ffmpeg must be installed and on the PATH."
      )
    ).toBeInTheDocument();
  });

  it("keeps the Homebrew command on macOS", async () => {
    await helpFor(missing);

    expect(
      screen.getByText(/make them available on PATH\. On macOS: brew install yt-dlp ffmpeg$/)
    ).toBeInTheDocument();
  });

  it("is written in the chosen language", async () => {
    await i18n.changeLanguage("de");
    usePlatformStore.setState({ os: "windows" });

    await helpFor(missing);

    expect(screen.getByText(/YouTube-Import .* yt-dlp und ffmpeg/)).toBeInTheDocument();
  });
});

describe("without the translation engine", () => {
  const NLLB = { id: "nllb-200-distilled-600M", displayName: "NLLB", fileSizeMb: 600 };

  beforeEach(() => {
    windows();
    mocks.invoke.mockImplementation((command: string) =>
      Promise.resolve(
        command === "list_translation_models" ? [{ ...NLLB, isDownloaded: false }] : undefined
      )
    );
  });

  it("offers neither the model download nor auto-translation in Settings", async () => {
    await show(<TranslationSettings />);

    expect(screen.getByRole("status")).toHaveTextContent(NO_TRANSLATION);
    for (const control of [
      screen.getByRole("button", { name: "Download" }),
      screen.getByRole("checkbox"),
    ]) {
      expect(control).toBeDisabled();
      expect(control).toHaveAccessibleDescription(NO_TRANSLATION);
    }
  });

  it("still lets auto-translation that is already on be turned off", async () => {
    useSettingsStore.setState({
      settings: { autoTranslate: true, autoTranslateTargetLang: "ben_Beng" } as never,
    });

    await show(<TranslationSettings />);

    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(screen.getByRole("checkbox")).toBeEnabled();
  });

  it("cannot translate a transcript", async () => {
    const segment = {
      id: "s1",
      transcriptId: "t1",
      indexNum: 0,
      startMs: 0,
      endMs: 1000,
      text: "Hello",
      isDeleted: false,
    };

    await show(<DualSubtitles transcriptId="t1" segments={[segment]} />);

    expect(screen.getByRole("status")).toHaveTextContent(NO_TRANSLATION);
    for (const control of [
      screen.getByRole("button", { name: "Translate" }),
      screen.getByRole("combobox"),
    ]) {
      expect(control).toBeDisabled();
      expect(control).toHaveAccessibleDescription(NO_TRANSLATION);
    }

    act(macos);
    expect(screen.getByRole("combobox")).toBeEnabled();
  });
});

describe("without secure storage", () => {
  beforeEach(() => {
    windows();
    mocks.invoke.mockImplementation(() => Promise.resolve(false));
  });

  const secretInputs = (container: HTMLElement) =>
    Array.from(container.querySelectorAll<HTMLInputElement>('input[type="password"]'));

  it("disables every API key in Settings, but not Ollama detection", async () => {
    const { container } = await show(<ApiKeySettings />);

    expect(screen.getByRole("status")).toHaveTextContent(NO_KEYS);
    const save = screen.getAllByRole("button", { name: "Save" });
    expect(secretInputs(container)).toHaveLength(5);
    expect(save).toHaveLength(5);
    for (const control of [...secretInputs(container), ...save]) {
      expect(control).toBeDisabled();
      expect(control).toHaveAccessibleDescription(NO_KEYS);
    }
    expect(screen.queryByText(/stored in your system keychain/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Detect" })).toBeEnabled();
  });

  it.each([
    ["Notion", ["Save Key"]],
    ["Webhook", ["Save Secret"]],
    ["DeepL", ["Save Key", "Test Translation"]],
  ])("disables the %s secret in the integration setup", async (tab, actions) => {
    const { container } = await show(<IntegrationsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Open Integration Setup" }));
    fireEvent.click(screen.getByRole("button", { name: tab }));

    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("status")).toHaveTextContent(NO_KEYS);
    const [input] = secretInputs(container);
    const controls = [input, ...actions.map((name) => dialog.getByRole("button", { name }))];
    for (const control of controls) {
      expect(control).toBeDisabled();
      expect(control).toHaveAccessibleDescription(NO_KEYS);
    }
    expect(dialog.queryByText(/system keychain/)).not.toBeInTheDocument();
  });

  const setup = () => within(screen.getByRole("dialog"));

  it.each([
    [
      "Notion",
      () => [
        screen.getByPlaceholderText("e.g. 8a2b3c4d5e6f..."),
        setup().getByRole("button", { name: /Test Connection/ }),
      ],
    ],
    [
      "Webhook",
      () => [
        screen.getByPlaceholderText("https://example.com/webhook"),
        setup().getByRole("button", { name: /Test Webhook/ }),
      ],
    ],
    ["DeepL", () => [setup().getByRole("combobox")]],
  ])("disables what only a saved %s key would use", async (tab, controls) => {
    await show(<IntegrationsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Open Integration Setup" }));
    fireEvent.click(screen.getByRole("button", { name: tab }));

    for (const control of controls()) {
      expect(control).toBeDisabled();
      expect(control).toHaveAccessibleDescription(NO_KEYS);
    }

    act(macos);
    expect(controls()[0]).toBeEnabled();
  });

  // A webhook needs no secret: without secure storage it is sent unsigned.
  it("leaves the webhook address usable when there is a transcript to send", async () => {
    await show(<IntegrationWizard isOpen transcriptId="t1" onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Webhook" }));

    const address = screen.getByPlaceholderText("https://example.com/webhook");
    expect(address).toBeEnabled();
    fireEvent.change(address, { target: { value: "https://example.com/hook" } });
    expect(screen.getByRole("button", { name: "Fire Webhook" })).toBeEnabled();
    expect(screen.getByPlaceholderText("Optional signing secret")).toBeDisabled();
  });

  const keyChecks = () =>
    mocks.invoke.mock.calls.filter(([command]) => command === "check_api_key_set");

  it("does not ask which keys are set, since every check would fail", async () => {
    await show(<ApiKeySettings />);

    expect(keyChecks()).toEqual([]);
    expect(screen.queryByText("Configured")).not.toBeInTheDocument();
  });

  it("does not ask either when the platform answer is still on its way", async () => {
    usePlatformStore.setState(initialPlatform, true);
    mocks.invoke.mockImplementation((command: string) =>
      Promise.resolve(
        command === "get_platform_support"
          ? { os: "windows", transcription: false, translation: false, secureStorage: false }
          : true
      )
    );

    await show(<ApiKeySettings />);

    expect(keyChecks()).toEqual([]);
    expect(screen.queryByText("Configured")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(NO_KEYS);
  });

  it("still asks about each key where keys can be saved", async () => {
    macos();
    mocks.invoke.mockImplementation(() => Promise.resolve(true));

    await show(<ApiKeySettings />);

    expect(keyChecks()).toHaveLength(5);
    expect(screen.getAllByText("Configured")).toHaveLength(5);
  });

  it("shows no such notice for Obsidian, which saves no secret", async () => {
    await show(<IntegrationsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Open Integration Setup" }));
    fireEvent.click(screen.getByRole("button", { name: "Obsidian" }));

    expect(within(screen.getByRole("dialog")).queryByRole("status")).not.toBeInTheDocument();
  });

  it("no longer invites saving keys on the Integrations page", async () => {
    await show(<IntegrationsPage />);

    expect(screen.getByRole("status")).toHaveTextContent(NO_KEYS);
    expect(screen.queryByText(/You can save keys/)).not.toBeInTheDocument();
    expect(screen.getByText(/Sending a transcript .* is not available/)).toBeInTheDocument();
  });
});

describe("what else offers transcription", () => {
  beforeEach(() => {
    windows();
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "list_batch_jobs") return Promise.resolve([]);
      if (command === "list_watch_folders") return Promise.resolve([]);
      if (command === "list_translation_models") return Promise.resolve([]);
      if (command === "list_models") return Promise.resolve([]);
      if (command === "list_transcripts") return Promise.resolve({ items: [], total: 0 });
      return Promise.resolve();
    });
  });

  it("is not the default model setting's invitation to download", async () => {
    await show(<DefaultModelSettings />);

    expect(screen.getByText(NO_TRANSCRIPTION)).toBeVisible();
    expect(screen.queryByRole("link", { name: /Open Models/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/to download one/)).not.toBeInTheDocument();
  });

  it("is not the watch folder setting, which adds no folder", async () => {
    await show(<WatchFolderSettings />);

    const reasonText = "Watch folders cannot transcribe on Windows in this version.";
    expect(screen.getByRole("status")).toHaveTextContent(reasonText);
    const add = screen.getByRole("button", { name: "Add Folder" });
    expect(add).toBeDisabled();
    expect(add).toHaveAccessibleDescription(reasonText);
  });

  it("lets a watched folder be paused or removed, but configures none", async () => {
    useSettingsStore.setState({
      settings: {
        watchFolders: [
          { path: "/inbox", enabled: true },
          { path: "/paused", enabled: false },
        ],
      } as never,
    });
    await show(<WatchFolderSettings />);

    const reasonText = "Watch folders cannot transcribe on Windows in this version.";
    for (const control of [
      screen.getByRole("combobox", { name: "Language for /inbox" }),
      screen.getByRole("combobox", { name: "Model for /inbox" }),
      // Switching one on is adding it again, which Add Folder cannot do either.
      screen.getByRole("button", { name: "Enable" }),
    ]) {
      expect(control).toBeDisabled();
      expect(control).toHaveAccessibleDescription(reasonText);
    }
    expect(screen.getByRole("button", { name: "Disable" })).toBeEnabled();
    for (const remove of screen.getAllByRole("button", { name: "Remove" })) {
      expect(remove).toBeEnabled();
    }

    act(macos);
    expect(screen.getByRole("combobox", { name: "Model for /inbox" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Enable" })).toBeEnabled();
  });

  it("offers no acceleration choice and asks for no model on the Settings page", async () => {
    await show(<SettingsPage />);

    for (const name of [/^Auto/, /^CPU Only/]) {
      const choice = screen.getByRole("radio", { name });
      expect(choice).toBeDisabled();
      expect(choice).toHaveAccessibleDescription(NO_TRANSCRIPTION);
    }
    // One notice says why, for both.
    expect(screen.getAllByText(NO_TRANSCRIPTION)).toHaveLength(1);
    expect(screen.queryByText("No models downloaded yet.")).not.toBeInTheDocument();
    expect(screen.queryByText(/Used automatically/)).not.toBeInTheDocument();

    act(macos);
    expect(screen.getByRole("radio", { name: /^CPU Only/ })).toBeEnabled();
    expect(screen.getByText("No models downloaded yet.")).toBeInTheDocument();
  });

  it("lets no model that is already there be chosen as the default", async () => {
    useModelStore.setState({
      models: [model("base", { isDownloaded: true, isDefault: true })],
    });
    await show(<DefaultModelSettings />);

    const choice = screen.getByRole("radio", { name: /Model base/ });
    expect(choice).toBeDisabled();
    expect(choice).toHaveAccessibleDescription(NO_TRANSCRIPTION);
    expect(screen.queryByText(/Used automatically/)).not.toBeInTheDocument();
  });

  // The page's own line says the feature is missing altogether; a second one
  // about this system would add nothing.
  it.each([
    [
      "Batch",
      BatchPage,
      "Batch transcription is not available in this version.",
      /Add audio files one at a time/,
    ],
    [
      "Captions",
      CaptionsPage,
      "Live captions are not available in this version.",
      /To turn speech into text/,
    ],
  ])("leaves the %s page one line and no advice", async (_name, Page, line, advice) => {
    await show(<Page />);

    expect(screen.getByText(line)).toBeVisible();
    expect(screen.getAllByText(/not available/)).toHaveLength(1);
    expect(screen.queryByText(advice)).not.toBeInTheDocument();
  });

  it("is not the empty library's hint to drop a file", async () => {
    useLibraryStore.setState({ transcripts: [], total: 0, isLoading: false, error: null });

    await show(<LibraryList />);

    expect(await screen.findByText("Start a recording")).toBeInTheDocument();
    expect(screen.queryByText(/Drop an audio file/)).not.toBeInTheDocument();
  });

  it("is not the floating recorder's stop button", async () => {
    // Its window has a store of its own, which nothing has loaded yet.
    usePlatformStore.setState(initialPlatform, true);
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "get_platform_support") {
        return Promise.resolve({
          os: "windows",
          transcription: false,
          translation: false,
          secureStorage: false,
        });
      }
      return Promise.resolve(
        command === "get_recording_level" ? { status: "recording", durationMs: 1000 } : undefined
      );
    });

    const view = await show(<FloatingRecorder />);

    expect(await screen.findByRole("button", { name: "Stop recording" })).toBeInTheDocument();
    view.unmount();
  });
});
