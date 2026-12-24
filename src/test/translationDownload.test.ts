import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTranslationStore } from "@/stores/translationStore";
import { useTranslationModelStore } from "@/stores/translationModelStore";
import { NLLB_MODEL_ID } from "@/constants/translationLanguages";
import i18n from "@/i18n";

// The real stores together, against a stand-in for the backend.

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

const notDownloaded = [
  { id: NLLB_MODEL_ID, displayName: "NLLB", fileSizeMb: 650, isDownloaded: false },
];

let listModels: () => Promise<unknown>;
let startDownload: () => Promise<unknown>;

const downloads = () =>
  mockInvoke.mock.calls.filter(([command]) => command === "download_translation_model").length;

const translate = (transcriptId = "transcript") =>
  useTranslationStore.getState().translate(transcriptId, "ben_Beng");

/** Let everything queued on promises run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("translation model download", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    listModels = () => Promise.resolve(notDownloaded);
    // The command returns as soon as the download has been spawned.
    startDownload = () => Promise.resolve();
    mockInvoke.mockReset().mockImplementation((command: string) => {
      if (command === "list_translation_models") return listModels();
      if (command === "download_translation_model") return startDownload();
      return Promise.resolve([]);
    });
    useTranslationStore.getState().clear();
    useTranslationModelStore.setState({ models: [], downloadProgress: {}, error: null });
  });

  it("downloads a model once however often it is asked for", async () => {
    startDownload = () => Promise.reject("A translation model download is already in progress");
    await translate();
    expect
      .soft(useTranslationStore.getState().error)
      .toBe("A translation model download is already in progress");

    // A download that could not start can be asked for again...
    startDownload = () => Promise.resolve();
    await translate();
    expect(downloads()).toBe(2);
    expect.soft(useTranslationStore.getState().error).toMatch(/Downloading it now/);

    // ...but not while it runs, before the first progress event.
    await translate();
    await useTranslationModelStore.getState().downloadModel(NLLB_MODEL_ID);

    expect(downloads()).toBe(2);
    expect(useTranslationStore.getState().error).toMatch(/already in progress/);
  });

  it("does not download when it cannot tell whether the model is installed", async () => {
    listModels = () => Promise.reject("database is locked");

    await translate();

    expect(downloads()).toBe(0);
    expect(useTranslationStore.getState()).toMatchObject({
      isTranslating: false,
      error: "database is locked",
    });
  });

  it("keeps what an older request learns out of the newer view", async () => {
    let failDownload!: (reason: string) => void;
    startDownload = () => new Promise((_resolve, reject) => (failDownload = reject));
    const older = translate("old");
    await settle();

    await useTranslationStore.getState().loadCached("new", "ben_Beng");
    failDownload("Network blocked");
    await older;

    expect(useTranslationStore.getState()).toMatchObject({ isTranslating: false, error: null });
  });
});
