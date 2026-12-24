import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import { LibraryList } from "@/components/library/LibraryList";
import { TranscriptDetail } from "@/components/library/TranscriptDetail";
import { useLibraryStore } from "@/stores/libraryStore";
import { useTranscribingStore } from "@/stores/transcribingStore";
import { useTranscriptionJobStore } from "@/stores/transcriptionJobStore";
import { useTranscriptStore } from "@/stores/transcriptStore";

type Handler = (event: { payload: Record<string, unknown> }) => void;

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  waveformMounts: vi.fn(),
  waveformUnmounts: vi.fn(),
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
// The real one needs a canvas and an audio file. This one only counts its lives.
vi.mock("@/components/editor/Waveform", async () => {
  const React = await import("react");
  return {
    Waveform: function MockWaveform() {
      React.useEffect(() => {
        mocks.waveformMounts();
        return () => mocks.waveformUnmounts();
      }, []);
      return <div data-testid="waveform" />;
    },
  };
});
vi.mock("@/components/transcription/PerformanceBar", () => ({ PerformanceBar: () => null }));

/** What the fake backend holds: segment texts by transcript id. */
let database: Record<string, string[]>;
/** Commands that answer differently from the fake backend. */
let overrides: Record<string, (args: Record<string, unknown>) => unknown>;
let navigate: ReturnType<typeof useNavigate>;

function detail(id: string) {
  return {
    transcript: {
      id,
      title: `Title ${id}`,
      createdAt: 1,
      updatedAt: 1,
      durationMs: 60_000,
      isStarred: false,
      isDeleted: false,
      speakerCount: 0,
      wordCount: 4,
      audioPath: `/audio/${id}.wav`,
      metadata: {},
    },
    segments: database[id].map((text, index) => ({
      id: `${id}-s${index}`,
      transcriptId: id,
      indexNum: index,
      startMs: index * 1000,
      endMs: (index + 1) * 1000,
      text,
      isDeleted: false,
    })),
    speakers: [],
  };
}

const notFound = (id: string) => ({
  kind: "StorageError",
  detail: { code: "DatabaseError", message: `Transcript '${id}' not found` },
});
const databaseError = (message: string) => ({
  kind: "StorageError",
  detail: { code: "DatabaseError", message },
});

function backend(command: string, args: Record<string, unknown> = {}): unknown {
  if (command === "get_transcript") {
    const id = args.id as string;
    if (!database[id]) throw notFound(id);
    return detail(id);
  }
  if (command === "update_segment") {
    const [id, index] = (args.segmentId as string).split("-s");
    database[id][Number(index)] = args.text as string;
  }
  return undefined;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const callsTo = (command: string) =>
  mocks.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

function Probe() {
  navigate = useNavigate();
  const { pathname, search } = useLocation();
  return <output data-testid="location">{pathname + search}</output>;
}

async function open(route = "/library/a", strict = false) {
  const tree = (
    <MemoryRouter initialEntries={[route]}>
      <Probe />
      <Routes>
        <Route path="/library" element={<TranscriptDetail />} />
        <Route path="/library/:id" element={<TranscriptDetail />} />
      </Routes>
    </MemoryRouter>
  );
  await act(async () => {
    render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  });
}

const goTo = (path: string) =>
  act(async () => {
    await navigate(path);
  });

const press = (target: Element | Window, init: KeyboardEventInit) =>
  act(async () => {
    fireEvent.keyDown(target, init);
  });

async function openFindBar(find: string, replace: string) {
  await press(window, { key: "f", ctrlKey: true });
  fireEvent.change(screen.getByPlaceholderText("Find..."), { target: { value: find } });
  fireEvent.change(screen.getByPlaceholderText("Replace with..."), { target: { value: replace } });
}

const click = (name: string) =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });

/** Registers listeners by event name and tracks which are still attached. */
function trackListeners() {
  const attached: { name: string; handler: Handler }[] = [];
  mocks.listen.mockImplementation((name: string, handler: Handler) => {
    const entry = { name, handler };
    attached.push(entry);
    return Promise.resolve(() => {
      attached.splice(attached.indexOf(entry), 1);
    });
  });
  const emit = (name: string, payload: Record<string, unknown>) =>
    act(async () => {
      attached
        .filter((entry) => entry.name === name)
        .forEach(({ handler }) => handler({ payload }));
    });
  return { attached, emit };
}

beforeEach(() => {
  database = { a: ["one Jon", "two Jon Jon", "three"], b: ["bee"] };
  overrides = {};
  mocks.waveformMounts.mockReset();
  mocks.waveformUnmounts.mockReset();
  Object.values(mocks.toast).forEach((mock) => mock.mockReset());
  mocks.listen.mockReset().mockImplementation(() => Promise.resolve(() => {}));
  mocks.invoke
    .mockReset()
    .mockImplementation(async (command: string, args: Record<string, unknown>) =>
      (overrides[command] ?? ((given) => backend(command, given)))(args)
    );
  Element.prototype.scrollIntoView = vi.fn();
  useTranscriptStore.getState().clearCurrent();
  useTranscribingStore.setState({ pending: {} });
  useTranscriptionJobStore.setState({ jobsByTranscript: {} });
});

describe("refreshing the open transcript", () => {
  it("edit_does_not_unmount_view", async () => {
    await open();
    const row = document.querySelector('[data-segment-id="a-s0"]')!;
    const waveform = screen.getByTestId("waveform");

    fireEvent.doubleClick(row);
    fireEvent.change(screen.getByLabelText("Edit segment text"), { target: { value: "edited" } });
    await click("Save");

    expect(screen.getByText("edited")).toBeInTheDocument();
    expect(document.querySelector('[data-segment-id="a-s0"]')).toBe(row);
    expect(screen.getByTestId("waveform")).toBe(waveform);
    expect(mocks.waveformMounts).toHaveBeenCalledTimes(1);
    // The edit is patched in, not read back.
    expect(callsTo("get_transcript")).toHaveLength(1);
  });

  it("replace_keeps_the_find_bar_and_its_text", async () => {
    await open();
    await openFindBar("Jon", "John");
    const input = screen.getByPlaceholderText("Find...");

    await click("Replace");

    expect(database.a).toEqual(["one John", "two Jon Jon", "three"]);
    expect(screen.getByPlaceholderText("Find...")).toBe(input);
    expect(input).toHaveValue("Jon");
    expect(mocks.waveformMounts).toHaveBeenCalledTimes(1);
  });

  it("background_completion_refreshes_in_place", async () => {
    const { emit } = trackListeners();
    await open();
    const waveform = screen.getByTestId("waveform");

    database.a = ["fresh text"];
    await emit("transcription:complete", { jobId: "j", transcriptId: "a" });

    expect(screen.getByText("fresh text")).toBeInTheDocument();
    expect(screen.getByTestId("waveform")).toBe(waveform);
  });

  it("shows the loading pane again when the transcript id changes", async () => {
    await open();
    overrides.get_transcript = () => new Promise(() => {});

    await goTo("/library/b");

    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(screen.queryByText("Title a")).not.toBeInTheDocument();
  });
});

describe("guards by transcript id", () => {
  it("stale_response_is_ignored", async () => {
    const slow = deferred<unknown>();
    overrides.get_transcript = ({ id }) => (id === "a" ? slow.promise : detail("b"));
    await open("/library/a");
    await goTo("/library/b");
    expect(screen.getByText("Title b")).toBeInTheDocument();

    await act(async () => slow.resolve(detail("a")));

    expect(screen.getByText("Title b")).toBeInTheDocument();
    expect(screen.queryByText("Title a")).not.toBeInTheDocument();
  });

  it("removes listeners that finish registering after the transcript was left", async () => {
    const { attached } = trackListeners();
    const register = mocks.listen.getMockImplementation()!;
    const gate = deferred<void>();
    mocks.listen.mockImplementation(async (...args: unknown[]) => {
      const unlisten = await register(...args);
      await gate.promise;
      return unlisten;
    });

    await open("/library/a");
    await goTo("/library");
    await act(async () => gate.resolve());

    expect(attached).toEqual([]);
  });

  it("keeps one set of listeners under StrictMode", async () => {
    const { attached } = trackListeners();

    await open("/library/a", true);

    expect(attached.map(({ name }) => name).sort()).toEqual([
      "transcription:cancelled",
      "transcription:complete",
      "transcription:error",
      "transcription:segment",
    ]);
  });

  it("does not carry a running transcription over to another transcript", async () => {
    const { emit } = trackListeners();
    await open("/library/a");
    await emit("transcription:segment", {
      transcriptId: "a",
      segment: { index: 0, startMs: 0, endMs: 1, text: "streamed", confidence: 1 },
    });
    expect(screen.getByText("streamed")).toBeInTheDocument();

    await goTo("/library/b");
    fireEvent.doubleClick(screen.getByText("bee"));
    fireEvent.change(screen.getByLabelText("Edit segment text"), { target: { value: "bees" } });
    await click("Save");

    expect(database.b).toEqual(["bees"]);
  });

  it("goes to the library, keeping the query, when the transcript does not exist", async () => {
    await open("/library/gone?filter=starred");

    expect(screen.getByTestId("location")).toHaveTextContent(/^\/library\?filter=starred$/);
    expect(mocks.toast.info).toHaveBeenCalledTimes(1);
  });

  it("offers a retry for other load errors", async () => {
    overrides.get_transcript = () => {
      throw databaseError("disk I/O error");
    };
    await open();
    expect(screen.getByText("disk I/O error")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/library/a");

    overrides = {};
    await click("Retry");

    expect(screen.getByText("Title a")).toBeInTheDocument();
  });
});

describe("undo and redo shortcuts", () => {
  it("undo_shortcut_ignored_in_text_field", async () => {
    await open();
    fireEvent.doubleClick(screen.getByText("three"));
    const input = screen.getByLabelText("Edit segment text");
    fireEvent.change(input, { target: { value: "draft" } });

    let notPrevented = false;
    await act(async () => {
      notPrevented = fireEvent.keyDown(input, { key: "z", ctrlKey: true });
    });

    expect(notPrevented).toBe(true);
    expect(callsTo("undo")).toEqual([]);
    expect(screen.getByLabelText("Edit segment text")).toHaveValue("draft");
  });

  it.each([
    ["textarea", "<textarea></textarea>"],
    ["select", "<select></select>"],
    ["contenteditable", '<div contenteditable="true"><b></b></div>'],
  ])("ignores the shortcuts in a %s", async (_name, html) => {
    await open();
    const host = document.createElement("div");
    host.innerHTML = html;
    document.body.append(host);

    const field = host.querySelector("b") ?? host.firstElementChild!;
    await press(field, { key: "z", metaKey: true });
    await press(field, { key: "Z", metaKey: true, shiftKey: true });
    host.remove();

    expect(callsTo("undo")).toEqual([]);
    expect(callsTo("redo")).toEqual([]);
  });

  it("undo_refreshes_only_when_applied", async () => {
    await open();
    overrides.undo = () => false;
    await press(window, { key: "z", ctrlKey: true });
    expect(callsTo("undo")).toEqual([{ transcriptId: "a" }]);
    expect(callsTo("get_transcript")).toHaveLength(1);

    overrides.undo = () => {
      database.a[2] = "undone";
      return true;
    };
    await press(window, { key: "z", metaKey: true });

    expect(callsTo("get_transcript")).toHaveLength(2);
    expect(screen.getByText("undone")).toBeInTheDocument();
    expect(mocks.waveformMounts).toHaveBeenCalledTimes(1);
  });

  it("redoes with Shift, which reports the key in upper case", async () => {
    await open();
    overrides.redo = () => true;

    await press(window, { key: "Z", ctrlKey: true, shiftKey: true });

    expect(callsTo("redo")).toEqual([{ transcriptId: "a" }]);
    expect(callsTo("undo")).toEqual([]);
    expect(callsTo("get_transcript")).toHaveLength(2);
  });

  it("shows a message when undo or redo is rejected", async () => {
    await open();
    overrides.undo = overrides.redo = () => {
      throw databaseError("disk I/O error");
    };

    await press(window, { key: "z", ctrlKey: true });
    await press(window, { key: "Z", ctrlKey: true, shiftKey: true });

    expect(mocks.toast.error.mock.calls.map(([message]) => message)).toEqual([
      "Could not undo: disk I/O error",
      "Could not redo: disk I/O error",
    ]);
    expect(callsTo("get_transcript")).toHaveLength(1);
  });

  it("does not reload a transcript that was left while undo was running", async () => {
    const undo = deferred<boolean>();
    overrides.undo = () => undo.promise;
    await open("/library/a");
    await press(window, { key: "z", ctrlKey: true });
    await goTo("/library/b");

    await act(async () => undo.resolve(true));

    expect(callsTo("get_transcript")).toEqual([{ id: "a" }, { id: "b" }]);
    expect(screen.getByText("Title b")).toBeInTheDocument();
  });
});

describe("replace all", () => {
  it("records one undo group, reloads in place and reports the count", async () => {
    await open();
    await openFindBar("Jon", "John");
    await click("Replace All");

    const updates = callsTo("update_segment");
    expect(updates).toEqual([
      { segmentId: "a-s0", text: "one John", undoGroup: expect.any(String) },
      { segmentId: "a-s1", text: "two John John", undoGroup: expect.any(String) },
    ]);
    expect(updates[1].undoGroup).toBe(updates[0].undoGroup);
    expect(callsTo("get_transcript")).toHaveLength(2);
    expect(screen.getByText("two John John")).toBeInTheDocument();
    expect(mocks.toast.success).toHaveBeenCalledWith("Replaced 3 occurrences");
    expect(screen.getByPlaceholderText("Find...")).toHaveValue("Jon");

    await openFindBar("three", "3");
    await click("Replace All");
    expect(callsTo("update_segment")[2].undoGroup).not.toBe(updates[0].undoGroup);
    expect(mocks.toast.success).toHaveBeenLastCalledWith("Replaced 1 occurrence");
  });

  it("reloads and says that it stopped early after a failure partway", async () => {
    await open();
    await openFindBar("Jon", "John");
    overrides.update_segment = (args) => {
      if (args.segmentId === "a-s1") throw databaseError("disk full");
      return backend("update_segment", args);
    };
    await click("Replace All");

    expect(screen.getByText("one John")).toBeInTheDocument();
    expect(document.querySelector('[data-segment-id="a-s1"]')).toHaveTextContent("two Jon Jon");
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledWith(
      "Replace All stopped early after 1 replacement: disk full",
      expect.anything()
    );
  });

  it("skips the reload when another transcript was opened meanwhile", async () => {
    const update = deferred<void>();
    await open("/library/a");
    await openFindBar("three", "3");
    overrides.update_segment = () => update.promise;
    await click("Replace All");
    await goTo("/library/b");

    await act(async () => update.resolve());

    expect(callsTo("get_transcript")).toEqual([{ id: "a" }, { id: "b" }]);
    expect(screen.getByText("Title b")).toBeInTheDocument();
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalled());
  });

  it("does not undo half of a replacement that is still running", async () => {
    const update = deferred<void>();
    await open();
    await openFindBar("three", "3");
    overrides.update_segment = () => update.promise;
    await click("Replace All");

    await press(window, { key: "z", ctrlKey: true });
    expect(callsTo("undo")).toEqual([]);

    await act(async () => update.resolve());
    await press(window, { key: "z", ctrlKey: true });
    expect(callsTo("undo")).toHaveLength(1);
  });
});

describe("completion of a job started from this page", () => {
  const NOTICE = "There is no text for this audio yet.";

  it("never shows the no-text notice between the streamed and the saved rows", async () => {
    database.a = [];
    const { emit } = trackListeners();
    overrides.list_models = () => [
      { id: "base", displayName: "Base", isDownloaded: true, isDefault: true },
    ];
    overrides.transcribe_file = () => ({ jobId: "job-1", transcriptId: "a" });
    await open();
    await click("Transcribe");
    await emit("transcription:segment", {
      jobId: "job-1",
      transcriptId: "a",
      segment: { index: 0, startMs: 0, endMs: 1000, text: "streamed words", confidence: 1 },
    });
    expect(screen.getByText("streamed words")).toBeInTheDocument();

    let noticeShown = false;
    const observer = new MutationObserver(() => {
      noticeShown ||= document.body.textContent!.includes(NOTICE);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    // The page and the background flow each read the saved transcript.
    const reads: Array<(value: unknown) => void> = [];
    overrides.get_transcript = () => new Promise((resolve) => reads.push(resolve));
    database.a = ["saved words"];
    await emit("transcription:complete", { jobId: "job-1", transcriptId: "a" });
    expect(reads).toHaveLength(2);

    // The page's read, which the other one overtook, is answered first.
    await act(async () => reads[0](detail("a")));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(screen.getByText("streamed words")).toBeInTheDocument();

    await act(async () => reads[1](detail("a")));
    expect(screen.getByText("saved words")).toBeInTheDocument();
    expect(screen.queryByText("streamed words")).not.toBeInTheDocument();
    observer.disconnect();
    expect(noticeShown).toBe(false);
  });
});

describe("removing the open transcript", () => {
  const select = () => screen.queryByText("Select a transcript to view");
  const transcribe = () => screen.queryByRole("button", { name: "Transcribe" });
  const location = () => screen.getByTestId("location").textContent;

  /** The list and the page side by side, as the app lays them out. */
  async function openBesideList(route: string) {
    await act(async () => {
      render(
        <MemoryRouter initialEntries={[route]}>
          <Probe />
          <Routes>
            {["/library", "/library/:id"].map((path) => (
              <Route
                key={path}
                path={path}
                element={
                  <>
                    <LibraryList />
                    <TranscriptDetail />
                  </>
                }
              />
            ))}
          </Routes>
        </MemoryRouter>
      );
    });
  }

  const clickTrash = (id: string) =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: `Move Title ${id} to Trash` }));
    });

  beforeEach(() => {
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    database = { a: [], b: ["beta"] };
    // Like the backend, which reads a trashed or deleted transcript as missing.
    const remove = (args: Record<string, unknown>) => {
      delete database[args.transcriptId as string];
    };
    overrides.trash_transcript = remove;
    overrides.permanently_delete_transcript = remove;
    overrides.list_transcripts = () => {
      const items = Object.keys(database).map((id) => detail(id).transcript);
      return { items, total: items.length, page: 0, pageSize: 50 };
    };
  });

  it("leaves its page when it is moved to the Trash from the list, not when another is", async () => {
    await openBesideList("/library/a?filter=starred");

    await clickTrash("b");
    expect(location()).toBe("/library/a?filter=starred");
    expect(transcribe()).toBeInTheDocument();
    expect(callsTo("get_transcript")).toHaveLength(1);

    await clickTrash("a");
    expect(location()).toBe("/library?filter=starred");
    expect(select()).toBeInTheDocument();
    expect(transcribe()).not.toBeInTheDocument();
    expect(mocks.toast.info).toHaveBeenCalledWith(
      "This transcript is in the trash or has been deleted."
    );
  });

  it.each([false, true])(
    "leaves its page once something else has removed it (permanently: %s)",
    async (permanent) => {
      const remove = () => act(() => useLibraryStore.getState().deleteTranscript("a", permanent));
      const command = permanent ? "permanently_delete_transcript" : "trash_transcript";
      const works = overrides[command];
      overrides[command] = () => {
        throw databaseError("database is locked");
      };
      await openBesideList("/library/a");

      // A removal that failed leaves the transcript, and so the page, as it was.
      await remove();
      expect(location()).toBe("/library/a");
      expect(callsTo("get_transcript")).toHaveLength(1);

      overrides[command] = works;
      await remove();
      expect(location()).toBe("/library");
      expect(transcribe()).not.toBeInTheDocument();
    }
  );
});
