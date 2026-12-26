import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AiPage from "@/pages/AiPage";
import BatchPage from "@/pages/BatchPage";
import IntegrationsPage from "@/pages/IntegrationsPage";
import i18n from "@/i18n";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.resolve([])) }));

async function renderPage(page: React.ReactNode) {
  await act(async () => {
    render(<MemoryRouter>{page}</MemoryRouter>);
  });
}

/** These pages must not send anyone to a control the app does not have. */
describe("pages for features without controls", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("the AI page does not tell the user to use AI actions on a transcript", async () => {
    await renderPage(<AiPage />);

    expect(
      screen.getByText("Summaries and prompts are not available in this version.")
    ).toBeInTheDocument();
    expect(screen.queryByText(/AI action controls/)).not.toBeInTheDocument();
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
  });

  it("the batch page does not ask the user to add files to a batch", async () => {
    await renderPage(<BatchPage />);

    expect(
      screen.getByText("Batch transcription is not available in this version.")
    ).toBeInTheDocument();
    expect(screen.getByText("No batch jobs yet.")).toBeInTheDocument();
    expect(screen.queryByText(/add files to start|then track progress/i)).not.toBeInTheDocument();
  });

  it("the integrations page and wizard say that transcripts cannot be sent", async () => {
    await renderPage(<IntegrationsPage />);
    expect(screen.getByText(/is not available in this version/)).toBeInTheDocument();
    expect(screen.queryByText(/when a transcript is open/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open Integration Setup" }));
    fireEvent.change(screen.getByPlaceholderText("e.g. 8a2b3c4d5e6f..."), {
      target: { value: "database" },
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Test Connection (not available in this version)" })
      );
    });

    expect(
      screen.getByText("Sending transcripts to Notion is not available in this version.")
    ).toBeInTheDocument();
  });
});
