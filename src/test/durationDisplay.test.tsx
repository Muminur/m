import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { LibraryList } from "@/components/library/LibraryList";
import { TranscriptDetail } from "@/components/library/TranscriptDetail";
import { CloudTranscription } from "@/components/recording/CloudTranscription";
import { useLibraryStore } from "@/stores/libraryStore";
import { useTranscriptStore } from "@/stores/transcriptStore";
import type { Transcript } from "@/lib/types";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));
vi.mock("@/components/transcription/PerformanceBar", () => ({ PerformanceBar: () => null }));

const transcript = (id: string, durationMs?: number): Transcript => ({
  id,
  title: id,
  createdAt: 1700000000,
  updatedAt: 1700000000,
  durationMs,
  isStarred: false,
  isDeleted: false,
  speakerCount: 0,
  wordCount: 0,
  metadata: {},
});

const row = (title: string) => screen.getByText(title).closest("li") as HTMLElement;

describe("durations on screen", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    mockInvoke.mockReset();
    useTranscriptStore.getState().clearCurrent();
  });

  it("lists audio of a few seconds, or of none, in seconds", () => {
    useLibraryStore.setState({
      transcripts: [transcript("short", 4_200), transcript("empty", 0), transcript("unknown")],
      total: 3,
      isLoading: false,
      error: null,
      loadTranscripts: vi.fn(),
    });

    render(
      <MemoryRouter>
        <LibraryList />
      </MemoryRouter>
    );

    expect(row("short")).toHaveTextContent("4 s·");
    expect(row("empty")).toHaveTextContent("0 s·");
    // Nothing is claimed where no duration is known.
    expect(row("unknown")).not.toHaveTextContent("·");
    expect(row("unknown").querySelector("svg.lucide-clock")).not.toBeInTheDocument();
  });

  it.each([
    [4_200, "0 segments · 4 s"],
    [0, "0 segments · 0 s"],
    [125_000, "0 segments · 2:05"],
  ])("heads a transcript of %i ms with: %s", async (durationMs, heading) => {
    mockInvoke.mockImplementation((command: string) =>
      Promise.resolve(
        command === "get_transcript"
          ? { transcript: transcript("memo", durationMs), segments: [], speakers: [] }
          : null
      )
    );

    await act(async () => {
      render(
        <MemoryRouter initialEntries={["/library/memo"]}>
          <Routes>
            <Route path="/library/:id" element={<TranscriptDetail />} />
          </Routes>
        </MemoryRouter>
      );
    });

    // The line under the title, in the page's header.
    const title = screen.getByRole("heading", { name: "memo" });
    expect(title.parentElement?.nextElementSibling?.textContent).toBe(heading);
  });

  it("estimates the cloud transcription of a short file in seconds", async () => {
    mockInvoke.mockImplementation((command: string) =>
      Promise.resolve(
        command === "estimate_cloud_cost"
          ? { provider: "openai", durationMinutes: 0.07, estimatedUsd: 0.0004 }
          : []
      )
    );

    await act(async () => {
      render(
        <CloudTranscription
          filePath="/audio/short.wav"
          enabled
          selectedProvider="openai"
          onToggle={() => {}}
          onProviderSelect={() => {}}
        />
      );
    });

    expect(screen.getByText("Est. 4 s")).toBeInTheDocument();
  });
});
