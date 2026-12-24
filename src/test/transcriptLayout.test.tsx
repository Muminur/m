import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import { TranscriptDetail } from "@/components/library/TranscriptDetail";
import { useTranscriptStore } from "@/stores/transcriptStore";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
vi.mock("@/components/editor/Waveform", () => ({ Waveform: () => <div /> }));
vi.mock("@/components/transcription/PerformanceBar", () => ({ PerformanceBar: () => null }));

const DETAIL = {
  transcript: {
    id: "a",
    title: "Long recording",
    createdAt: 1,
    updatedAt: 1,
    isStarred: false,
    isDeleted: false,
    speakerCount: 0,
    wordCount: 6,
    audioPath: "/audio/a.wav",
    metadata: {},
  },
  segments: [0, 1, 2].map((index) => ({
    id: `s${index}`,
    transcriptId: "a",
    indexNum: index,
    startMs: index * 1000,
    endMs: (index + 1) * 1000,
    text: `line ${index}`,
    isDeleted: false,
  })),
  speakers: [],
};

/**
 * jsdom has no layout, so this checks what makes a box scroll in a flex column:
 * a flex item is at least as tall as its content unless its minimum height is
 * zero, so every box between the scroll container and the page must say so.
 */
function expectScrollsInsidePage(scroller: Element) {
  const page = screen.getByRole("heading", { level: 1 }).closest(".h-full")!;
  expect(page).toHaveClass("flex", "flex-col", "overflow-hidden");
  expect(scroller).toHaveClass("overflow-auto");

  let box = scroller;
  while (box.parentElement !== page) {
    box = box.parentElement!;
    expect(box).toHaveClass("flex", "flex-col", "min-h-0");
  }
  // The outermost of them takes what the header and the player leave.
  expect(box).toHaveClass("flex-1");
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
}

beforeEach(() => {
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "get_transcript") return DETAIL;
    if (command === "get_translation") return [];
    return undefined;
  });
  useTranscriptStore.getState().clearCurrent();
});

describe("transcript page layout", () => {
  it("scrolls the original view inside the page", async () => {
    await open();

    expectScrollsInsidePage(screen.getByText("line 0").closest(".overflow-auto")!);
  });

  it("scrolls the translated view inside the page", async () => {
    await open();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Translated" }));
    });

    expectScrollsInsidePage(screen.getByRole("table").parentElement!);
  });
});
