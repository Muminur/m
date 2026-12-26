import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { Sidebar } from "@/components/common/Sidebar";
import { AccelerationSettings } from "@/components/settings/AccelerationSettings";
import { DefaultModelSettings } from "@/components/settings/DefaultModelSettings";
import { LanguageSettings } from "@/components/settings/LanguageSettings";
import { NetworkPolicySettings } from "@/components/settings/NetworkPolicySettings";
import { TranslationSettings } from "@/components/settings/TranslationSettings";
import { WatchFolderSettings } from "@/components/settings/WatchFolderSettings";
import { useModelStore } from "@/stores/modelStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { AppSettings, WhisperModel } from "@/lib/types";
import i18n from "@/i18n";

// Every control that saves a setting, on the real stores, against a backend that
// cannot write the settings file, nor the database that keeps the default model.

const HELD = "The settings file is being used by another program.";

const MODELS = [
  { id: "base", displayName: "Base", isDownloaded: true, isDefault: true },
  { id: "small", displayName: "Small", isDownloaded: true, isDefault: false },
] as WhisperModel[];

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn((command: string) => {
    if (command === "update_settings" || command === "set_default_model") {
      return Promise.reject({
        kind: "StorageError",
        detail: { code: "IoError", message: HELD },
      });
    }
    if (command === "list_models") return Promise.resolve(MODELS);
    if (command === "list_watch_folders") return Promise.resolve(["/audio/a"]);
    if (command === "list_translation_models") return Promise.resolve([]);
    if (command === "is_metal_available") return Promise.resolve(false);
    return Promise.resolve();
  }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: () => Promise.resolve("/audio/new") }));

const SETTINGS: AppSettings = {
  theme: "system",
  language: "en",
  networkPolicy: "allow_all",
  logsEnabled: true,
  showOnboarding: false,
  accelerationBackend: "auto",
  autoTranslate: false,
  watchFolders: [{ path: "/audio/a", enabled: true }],
};

/** Let the save, and whatever follows from its failure, run to the end. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve)));

const choose = (name: string, value: string) =>
  fireEvent.change(screen.getByRole("combobox", { name }), { target: { value } });

interface Control {
  of: string;
  shown: ReactElement;
  settings?: Partial<AppSettings>;
  change: () => void;
  /** The control still shows what is in effect. */
  unchanged: () => void;
}

const CONTROLS: Control[] = [
  {
    of: "the theme button",
    shown: (
      <MemoryRouter>
        <Sidebar />
      </MemoryRouter>
    ),
    change: () => fireEvent.click(screen.getByTitle("Theme")),
    unchanged: () => expect(screen.getByTitle("Theme")).toHaveTextContent("System"),
  },
  {
    of: "the language",
    shown: <LanguageSettings />,
    change: () => choose("Interface language", "de"),
    unchanged: () =>
      expect(screen.getByRole("combobox", { name: "Interface language" })).toHaveValue("en"),
  },
  {
    of: "the network policy",
    shown: <NetworkPolicySettings />,
    change: () => choose("Network Policy", "offline"),
    unchanged: () => {
      expect(screen.getByRole("combobox", { name: "Network Policy" })).toHaveValue("allow_all");
      expect(toast.success).not.toHaveBeenCalled();
    },
  },
  {
    of: "the acceleration backend",
    shown: <AccelerationSettings />,
    change: () => fireEvent.click(screen.getByRole("radio", { name: /CPU Only/ })),
    unchanged: () => expect(screen.getByRole("radio", { name: /^Auto/ })).toBeChecked(),
  },
  {
    of: "the default model",
    shown: <DefaultModelSettings />,
    change: () => fireEvent.click(screen.getByRole("radio", { name: /Small/ })),
    unchanged: () => {
      expect(screen.getByRole("radio", { name: /Base/ })).toBeChecked();
      expect(screen.getByRole("radio", { name: /Small/ })).not.toBeChecked();
    },
  },
  {
    of: "auto-translation",
    shown: <TranslationSettings />,
    change: () => fireEvent.click(screen.getByRole("checkbox")),
    unchanged: () => expect(screen.getByRole("checkbox")).not.toBeChecked(),
  },
  {
    of: "the translation target",
    shown: <TranslationSettings />,
    settings: { autoTranslate: true, autoTranslateTargetLang: "eng_Latn" },
    change: () => fireEvent.change(screen.getByRole("combobox"), { target: { value: "deu_Latn" } }),
    unchanged: () => expect(screen.getByRole("combobox")).toHaveValue("eng_Latn"),
  },
  {
    of: "an added watch folder",
    shown: <WatchFolderSettings />,
    change: () => fireEvent.click(screen.getByRole("button", { name: "Add Folder" })),
    unchanged: () => expect(screen.getAllByTestId("watch-folder")).toHaveLength(1),
  },
  {
    of: "a removed watch folder",
    shown: <WatchFolderSettings />,
    change: () => fireEvent.click(screen.getByTitle("Remove")),
    unchanged: () => expect(screen.getAllByTestId("watch-folder")).toHaveLength(1),
  },
  {
    of: "a disabled watch folder",
    shown: <WatchFolderSettings />,
    change: () => fireEvent.click(screen.getByTitle("Disable")),
    unchanged: () => expect(screen.getByTitle("Disable")).toBeInTheDocument(),
  },
  {
    of: "a watch folder's language",
    shown: <WatchFolderSettings />,
    change: () => choose("Language for /audio/a", "bn"),
    unchanged: () =>
      expect(screen.getByRole("combobox", { name: "Language for /audio/a" })).toHaveValue("auto"),
  },
  {
    of: "a watch folder's model",
    shown: <WatchFolderSettings />,
    change: () => choose("Model for /audio/a", "base"),
    unchanged: () =>
      expect(screen.getByRole("combobox", { name: "Model for /audio/a" })).toHaveValue(""),
  },
];

describe("a setting that cannot be saved", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it.each(CONTROLS)("is said once, and undone on screen: $of", async (control) => {
    useModelStore.setState({ models: MODELS, error: null });
    useSettingsStore.setState({ settings: { ...SETTINGS, ...control.settings } });
    render(control.shown);
    await settle();

    control.change();
    await settle();

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(`Your change could not be saved: ${HELD}`, {
      id: "settings-save-failed",
      duration: 8000,
    });
    control.unchanged();
  });
});
