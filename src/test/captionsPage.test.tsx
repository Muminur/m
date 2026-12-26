import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import CaptionsPage from "@/pages/CaptionsPage";
import i18n from "@/i18n";

describe("CaptionsPage", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("captions_start_is_unavailable", () => {
    render(<CaptionsPage />);

    expect(
      screen.getByText("Live captions are not available in this version.")
    ).toBeInTheDocument();
    // No provider can produce a caption, so nothing offers to open the microphone.
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText(/start or stop/i)).not.toBeInTheDocument();
  });
});
