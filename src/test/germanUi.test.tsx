// With German selected, the places that used to stay English.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { TranscriptView } from "@/components/editor/TranscriptView";
import { LibraryList } from "@/components/library/LibraryList";
import { FloatingRecorder } from "@/components/recording/FloatingRecorder";
import { AccelerationSettings } from "@/components/settings/AccelerationSettings";
import { ApiKeySettings } from "@/components/settings/ApiKeySettings";
import { DefaultModelSettings } from "@/components/settings/DefaultModelSettings";
import { TranslationSettings } from "@/components/settings/TranslationSettings";
import { useLibraryStore } from "@/stores/libraryStore";
import type { Transcript } from "@/lib/types";
import i18n from "@/i18n";

/** The browser's notice that another window changed what is stored. */
function storedByAnotherWindow(key: string, newValue: string) {
  window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
}

beforeEach(async () => {
  await i18n.changeLanguage("de");
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((command) => {
    if (command === "get_recording_level") return Promise.resolve({ status: "idle" });
    if (command === "check_api_key_set") return Promise.resolve(false);
    if (command === "is_metal_available") return Promise.resolve(false);
    if (command === "list_models" || command === "list_translation_models") {
      return Promise.resolve([]);
    }
    if (command === "list_transcripts") return new Promise(() => {});
    return Promise.resolve(undefined);
  });
});

describe("floating recorder", () => {
  it("shows its status in German", async () => {
    await act(async () => {
      render(<FloatingRecorder />);
    });

    expect(screen.getByText("Bereit")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Inaktiv" })).toBeInTheDocument();
  });

  it("follows a language chosen in another window", async () => {
    await i18n.changeLanguage("en");
    await act(async () => {
      render(<FloatingRecorder />);
    });
    expect(screen.getByText("Ready")).toBeInTheDocument();

    await act(async () => storedByAnotherWindow("i18nextLng", "de"));

    expect(screen.getByText("Bereit")).toBeInTheDocument();
  });
});

describe("transcript text", () => {
  it("names the timestamp toggle and the segment editor in German", () => {
    render(
      <TranscriptView
        segments={[
          {
            id: "s1",
            transcriptId: "t1",
            indexNum: 0,
            startMs: 0,
            endMs: 1000,
            text: "Hallo",
            isDeleted: false,
          },
        ]}
        currentTimeMs={0}
        onSeek={() => {}}
        onSaveSegment={async () => {}}
      />
    );
    expect(screen.getByTitle("Zeitstempel ausblenden")).toBeInTheDocument();

    fireEvent.doubleClick(screen.getByText("Hallo"));

    expect(screen.getByRole("textbox", { name: "Segmenttext bearbeiten" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Speichern" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Abbrechen" })).toBeInTheDocument();
  });
});

describe("library", () => {
  it("words how old a transcript is in German", () => {
    const transcript: Transcript = {
      id: "t1",
      title: "Besprechung",
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
      wordCount: 1,
      speakerCount: 0,
      isStarred: false,
      isDeleted: false,
      metadata: {},
    };
    useLibraryStore.setState({
      transcripts: [transcript],
      isLoading: false,
      loadTranscripts: async () => {},
    });

    render(
      <MemoryRouter>
        <LibraryList />
      </MemoryRouter>
    );

    expect(screen.getByText(/^vor /)).toBeInTheDocument();
  });
});

describe("settings", () => {
  it("heads its sections in German", async () => {
    await act(async () => {
      render(
        <MemoryRouter>
          <AccelerationSettings />
          <DefaultModelSettings />
          <ApiKeySettings />
          <TranslationSettings />
        </MemoryRouter>
      );
    });

    for (const heading of [
      "Beschleunigungs-Backend",
      "Standard-Transkriptionsmodell",
      "API-Schlüssel",
      "Übersetzung",
    ]) {
      expect(screen.getByRole("heading", { name: heading })).toBeInTheDocument();
    }
  });
});
