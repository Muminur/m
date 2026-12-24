import { act, render, screen } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TranscriptDetail } from "@/components/library/TranscriptDetail";
import { useTranscriptStore } from "@/stores/transcriptStore";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), seek: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
// The player itself needs a canvas and an audio file; its controls are real.
vi.mock("@/hooks/usePlayer", () => ({
  usePlayer: () => ({
    isPlaying: false,
    currentTime: 0,
    duration: 60,
    playbackRate: 1,
    problem: null,
    togglePlay: vi.fn(),
    seekTo: mocks.seek,
    setPlaybackRate: vi.fn(),
  }),
}));
vi.mock("@/components/transcription/PerformanceBar", () => ({ PerformanceBar: () => null }));

const DETAIL = {
  transcript: { id: "a", title: "Talk", audioPath: "/audio/a.wav", wordCount: 4 },
  segments: [0, 1].map((index) => ({
    id: `s${index}`,
    transcriptId: "a",
    indexNum: index,
    startMs: index * 4000,
    endMs: (index + 1) * 4000,
    text: `line ${index}`,
    isDeleted: false,
  })),
  speakers: [],
};

const button = (name: string) => screen.getByRole("button", { name });
const editor = () => screen.queryByRole("textbox", { name: "Edit segment text" });

/** Press Tab until `element` has the focus, as a keyboard user would. */
async function tabTo(user: UserEvent, element: Element) {
  for (let presses = 0; presses < 40 && document.activeElement !== element; presses += 1) {
    await user.tab();
  }
  expect(element).toHaveFocus();
}

async function open() {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/library/a"]}>
        <Routes>
          <Route path="/library/:id" element={<TranscriptDetail />} />
        </Routes>
      </MemoryRouter>
    );
  });
  return userEvent.setup();
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  mocks.seek.mockReset();
  mocks.invoke
    .mockReset()
    .mockImplementation(async (command: string) =>
      command === "get_transcript" ? structuredClone(DETAIL) : undefined
    );
  Element.prototype.scrollIntoView = vi.fn();
  useTranscriptStore.getState().clearCurrent();
});

describe("transcript segments from the keyboard", () => {
  it("opens the editor with Enter on a segment's Edit button, without seeking", async () => {
    const user = await open();

    await tabTo(user, button("Edit segment at 0:04"));
    await user.keyboard("{Enter}");

    expect(editor()).toHaveValue("line 1");
    expect(editor()).toHaveFocus();
    expect(mocks.seek).not.toHaveBeenCalled();
  });

  it("moves the player to a segment with its time button", async () => {
    const user = await open();

    await tabTo(user, button("Go to 0:04"));
    await user.keyboard("{Enter}");

    // Once: the row behind the button does not seek a second time.
    expect(mocks.seek.mock.calls).toEqual([[4000]]);
  });

  it("puts the focus back on the Edit button when the editor closes", async () => {
    const user = await open();
    await tabTo(user, button("Edit segment at 0:00"));

    await user.keyboard("{Enter}{Escape}");
    expect(editor()).not.toBeInTheDocument();
    expect(button("Edit segment at 0:00")).toHaveFocus();

    await user.keyboard("{Enter}");
    await user.keyboard(" more{Enter}");
    expect(mocks.invoke).toHaveBeenCalledWith("update_segment", {
      segmentId: "s0",
      text: "line 0 more",
    });
    expect(button("Edit segment at 0:00")).toHaveFocus();
  });

  it("leaves the focus where the user put it when another row takes the editor", async () => {
    const user = await open();
    await user.click(button("Edit segment at 0:00"));

    await user.dblClick(screen.getByText("line 1"));

    expect(editor()).toHaveValue("line 1");
    expect(editor()).toHaveFocus();
  });

  it("keeps both controls when the timestamps are hidden", async () => {
    const user = await open();
    await user.click(screen.getByTitle("Hide timestamps"));

    await tabTo(user, button("Go to 0:04"));
    await user.keyboard("{Enter}");

    expect(mocks.seek).toHaveBeenCalledWith(4000);
    expect(button("Edit segment at 0:04")).toBeInTheDocument();
  });

  it("keeps what the mouse did: a click seeks and a double-click edits", async () => {
    const user = await open();

    await user.click(screen.getByText("line 1"));
    expect(mocks.seek.mock.calls).toEqual([[4000]]);
    expect(editor()).not.toBeInTheDocument();

    await user.dblClick(screen.getByRole("button", { name: "Go to 0:00" }));
    expect(editor()).toHaveValue("line 0");
  });
});
