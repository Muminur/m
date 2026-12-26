import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import { TranscriptDetail } from "@/components/library/TranscriptDetail";
import { useTranscriptStore } from "@/stores/transcriptStore";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  /** Set by the mocked player, which reports its position as the real one does. */
  player: { onTimeUpdate: (() => {}) as (timeMs: number) => void },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
vi.mock("@/components/editor/Waveform", () => ({
  Waveform: ({ onTimeUpdate }: { onTimeUpdate: (timeMs: number) => void }) => {
    mocks.player.onTimeUpdate = onTimeUpdate;
    return <div />;
  },
}));
vi.mock("@/components/transcription/PerformanceBar", () => ({ PerformanceBar: () => null }));

/** Renders of each row since the last reset. */
let renders: Record<string, number>;

/** A segment one second long. A row reads its text each time it renders. */
function segment(index: number) {
  const id = `s${index}`;
  return {
    id,
    transcriptId: "a",
    indexNum: index,
    startMs: index * 1000,
    endMs: (index + 1) * 1000,
    get text() {
      renders[id] = (renders[id] ?? 0) + 1;
      return `line ${index}`;
    },
    isDeleted: false,
  };
}

function detail() {
  return {
    transcript: {
      id: "a",
      title: "Long recording",
      createdAt: 1,
      updatedAt: 1,
      isStarred: false,
      isDeleted: false,
      speakerCount: 0,
      wordCount: 10,
      audioPath: "/audio/a.wav",
      metadata: {},
    },
    segments: [0, 1, 2, 3, 4].map(segment),
    speakers: [],
  };
}

let update: () => Promise<void>;

async function open(view: "Original" | "Translated" = "Original") {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/library/a"]}>
        <Routes>
          <Route path="/library/:id" element={<TranscriptDetail />} />
        </Routes>
      </MemoryRouter>
    );
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: view }));
  });
}

const tick = (timeMs: number) => act(async () => mocks.player.onTimeUpdate(timeMs));
const editor = () => screen.getByLabelText("Edit segment text");

beforeEach(() => {
  renders = {};
  update = async () => {};
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "get_transcript") return detail();
    if (command === "get_translation") return [];
    if (command === "update_segment") return update();
    return undefined;
  });
  useTranscriptStore.getState().clearCurrent();
});

describe.each([
  ["Original", "[data-segment-id]"],
  ["Translated", "tr"],
] as const)("playback in the %s view", (view, rowSelector) => {
  const row = (index: number) => screen.getByText(`line ${index}`).closest(rowSelector);

  it("renders no row while the position stays within a segment", async () => {
    await open(view);
    await tick(100);
    renders = {};

    await tick(400);
    await tick(999);

    expect(renders).toEqual({});
    expect(row(0)).toHaveClass("bg-primary/10");
  });

  it("renders only the rows left and entered when the segment changes", async () => {
    await open(view);
    await tick(100);
    renders = {};

    await tick(1000);

    expect(Object.keys(renders).sort()).toEqual(["s0", "s1"]);
    expect(row(0)).not.toHaveClass("bg-primary/10");
    expect(row(1)).toHaveClass("bg-primary/10");
  });
});

describe("editing a row", () => {
  it("renders no other row while typing, and playback leaves the draft alone", async () => {
    await open();
    await tick(100);
    fireEvent.doubleClick(screen.getByText("line 2"));
    renders = {};

    for (const value of ["d", "dr", "dra"]) fireEvent.change(editor(), { target: { value } });

    expect(editor()).toHaveValue("dra");
    expect(Object.keys(renders).filter((id) => id !== "s2")).toEqual([]);

    renders = {};
    await tick(500);

    expect(renders).toEqual({});
    expect(editor()).toHaveValue("dra");
  });

  it("keeps the editor on a row until its save has answered", async () => {
    let fail!: (reason: unknown) => void;
    update = () => new Promise((_resolve, reject) => (fail = reject));
    await open();
    fireEvent.doubleClick(screen.getByText("line 0"));
    fireEvent.change(editor(), { target: { value: "changed" } });
    await act(async () => {
      fireEvent.keyDown(editor(), { key: "Enter" });
    });

    fireEvent.doubleClick(screen.getByText("line 1"));
    expect(editor()).toHaveValue("changed");

    await act(async () => fail("disk full"));
    expect(screen.getByRole("alert")).toHaveTextContent("disk full");
    expect(editor()).toHaveValue("changed");

    fireEvent.doubleClick(screen.getByText("line 1"));
    expect(editor()).toHaveValue("line 1");
  });
});
