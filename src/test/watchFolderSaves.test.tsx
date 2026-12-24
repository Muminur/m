import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WatchFolderSettings } from "@/components/settings/WatchFolderSettings";
import { useSettingsStore } from "@/stores/settingsStore";
import i18n from "@/i18n";

// The real settings store, against a stand-in for the backend.

interface SavedFolder {
  path: string;
  enabled: boolean;
  model_id?: string | null;
  language?: string | null;
}

const openMock = vi.fn();
const invokeMock = vi.fn();

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => openMock(...args),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/stores/modelStore", () => ({
  useModelStore: () => ({
    models: [{ id: "base", displayName: "Base", isDownloaded: true, isDefault: true }],
    loadModels: vi.fn(),
  }),
}));

let saved: SavedFolder[];
/** Folders the backend managed to register. */
let watched: Set<string>;
/** Saves the backend has not answered yet. */
let unanswered: Array<() => void>;

function answer(command: string, args: unknown): Promise<unknown> {
  const { folderPath, updates } = (args ?? {}) as {
    folderPath: string;
    updates: { watch_folders: SavedFolder[] };
  };
  if (command === "add_watch_folder") watched.add(folderPath);
  if (command === "remove_watch_folder") watched.delete(folderPath);
  if (command === "list_watch_folders") return Promise.resolve([...watched]);
  if (command !== "update_settings") return Promise.resolve();
  return new Promise((resolve) =>
    unanswered.push(() => {
      // What JSON over IPC does to the request.
      saved = JSON.parse(JSON.stringify(updates.watch_folders)) as SavedFolder[];
      resolve({ network_policy: "allow_all", watch_folders: saved });
    })
  );
}

/** Let everything queued on promises run. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

/** Answer saves one after another until no more arrive. */
async function answerSaves() {
  do {
    await act(async () => unanswered.splice(0).forEach((reply) => reply()));
    await settle();
  } while (unanswered.length > 0);
}

async function change(element: HTMLElement, value: string) {
  fireEvent.change(element, { target: { value } });
  await settle();
}

async function click(element: HTMLElement) {
  fireEvent.click(element);
  await settle();
}

async function renderSettings(folders: SavedFolder[]) {
  saved = folders;
  useSettingsStore.setState({
    settings: {
      theme: "system",
      language: "en",
      networkPolicy: "allow_all",
      logsEnabled: true,
      showOnboarding: false,
      watchFolders: folders.map(({ path, enabled }) => ({ path, enabled })),
    },
  });
  render(<WatchFolderSettings />);
  await settle();
}

describe("WatchFolderSettings saves", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.clearAllMocks();
    watched = new Set(["/audio/a", "/audio/b"]);
    unanswered = [];
    invokeMock.mockImplementation(answer);
    openMock.mockResolvedValue("/audio/c");
  });

  it("rapid_changes_do_not_overwrite_each_other", async () => {
    await renderSettings([
      { path: "/audio/a", enabled: true },
      { path: "/audio/b", enabled: true },
    ]);
    const [disableA] = screen.getAllByTitle("Disable");
    const [, removeB] = screen.getAllByTitle("Remove");

    // All of these happen before the first save is answered.
    await change(screen.getByLabelText("Language for /audio/a"), "bn");
    await change(screen.getByLabelText("Model for /audio/a"), "base");
    await click(disableA);
    await click(disableA);
    await click(removeB);
    await click(screen.getByRole("button", { name: "Add Folder" }));

    // One save at a time: each builds on the answer to the one before.
    expect.soft(unanswered).toHaveLength(1);
    await answerSaves();

    expect(saved).toEqual([
      { path: "/audio/a", enabled: false, language: "bn", model_id: "base" },
      { path: "/audio/c", enabled: true },
    ]);
    expect([...watched]).toEqual(["/audio/c"]);
  });

  it("says which configured folder is not being watched", async () => {
    watched = new Set(["/audio/b"]);
    await renderSettings([
      { path: "/audio/a", enabled: true },
      { path: "/audio/b", enabled: true },
      { path: "/audio/off", enabled: false },
    ]);

    const note = screen.getByText("Not watching");
    expect(note.closest("[data-testid=watch-folder]")).toHaveTextContent("/audio/a");
    expect(
      screen.getByText("Check that the folder exists, then disable and enable it.")
    ).toBeInTheDocument();

    // Doing that registers it, and the note goes.
    await click(screen.getAllByTitle("Disable")[0]);
    await answerSaves();
    expect(screen.queryByText("Not watching")).not.toBeInTheDocument();
    await click(screen.getAllByTitle("Enable")[0]);
    await answerSaves();
    expect(screen.queryByText("Not watching")).not.toBeInTheDocument();
  });
});
