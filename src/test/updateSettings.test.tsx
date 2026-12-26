import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateSettings } from "@/components/settings/UpdateSettings";
import { useUpdateStore } from "@/stores/updateStore";
import i18n from "@/i18n";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

const failure = { kind: "NetworkError", detail: { message: "Network is disabled (offline mode)" } };

const upToDate = () => screen.queryByText("WhisperDesk is up to date");
const errorLine = () => screen.queryByText("Network is disabled (offline mode)");

async function check() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Check for Updates" }));
  });
}

describe("UpdateSettings", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    mockInvoke.mockReset();
    useUpdateStore.setState(useUpdateStore.getInitialState(), true);
  });

  it("claims nothing until the first check has completed", async () => {
    mockInvoke.mockReturnValue(new Promise(() => {}));
    render(<UpdateSettings />);
    expect(upToDate()).not.toBeInTheDocument();
    expect(errorLine()).not.toBeInTheDocument();

    await check();

    expect(screen.getByRole("button", { name: "Checking..." })).toBeDisabled();
    expect(upToDate()).not.toBeInTheDocument();
    expect(errorLine()).not.toBeInTheDocument();
  });

  it("is up to date after a check that found nothing, until one finds an update", async () => {
    mockInvoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ version: "10.0.0" });
    render(<UpdateSettings />);
    expect(upToDate()).not.toBeInTheDocument();

    await check();
    expect(upToDate()).toBeInTheDocument();
    expect(errorLine()).not.toBeInTheDocument();

    await check();
    expect(screen.getByText("Update available: 10.0.0")).toBeInTheDocument();
    expect(upToDate()).not.toBeInTheDocument();
  });

  it("shows only the error after a check that failed", async () => {
    mockInvoke.mockRejectedValue(failure);
    render(<UpdateSettings />);

    await check();

    expect(errorLine()).toBeInTheDocument();
    expect(upToDate()).not.toBeInTheDocument();
  });

  it("follows the latest check, after a success and then a failure and back", async () => {
    mockInvoke
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(null);
    render(<UpdateSettings />);

    await check();
    await check();
    expect(errorLine()).toBeInTheDocument();
    expect(upToDate()).not.toBeInTheDocument();

    await check();
    expect(errorLine()).not.toBeInTheDocument();
    expect(upToDate()).toBeInTheDocument();
  });
});
