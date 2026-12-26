// The app's windows each have a translator of their own. A language picked in one
// reaches the others over the app's event channel as well as through the
// browser's storage event, which two native webviews may not pass on.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { listen } from "@tauri-apps/api/event";
import { createInstance } from "i18next";
import { FloatingRecorder } from "@/components/recording/FloatingRecorder";
import i18n from "@/i18n";

type Handler = (event: { payload: unknown }) => void;

const mocks = vi.hoisted(() => {
  // Windows reach each other through Tauri, so only inside it.
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  return { handlers: new Map<string, Handler>(), emit: vi.fn() };
});
vi.mock("@tauri-apps/api/event", () => ({
  emit: mocks.emit,
  listen: vi.fn((event: string, handler: Handler) => {
    mocks.handlers.set(event, handler);
    return Promise.resolve(() => {});
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve({ status: "idle" })),
}));

const EVENT = "app:language-changed";

/** An announcement arriving over the app's event channel. */
const deliver = (payload: unknown) => act(async () => mocks.handlers.get(EVENT)?.({ payload }));
const fromAnotherWindow = (language: string) => deliver({ language, sender: "another" });

/** The browser's notice that another window stored `newValue`. */
function storageEvent(newValue: string) {
  const event = new StorageEvent("storage", { key: "i18nextLng", newValue });
  Object.defineProperty(event, "storageArea", { value: localStorage });
  return act(async () => void window.dispatchEvent(event));
}

const renderFloat = () => act(async () => void render(<FloatingRecorder />));

beforeEach(async () => {
  await i18n.changeLanguage("en");
  mocks.emit.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the language across windows", () => {
  it("is announced when it changes here", async () => {
    await i18n.changeLanguage("de");

    expect(mocks.emit).toHaveBeenCalledExactlyOnceWith(EVENT, {
      language: "de",
      sender: expect.any(String),
    });
  });

  it("is taken from another window's announcement, which is not repeated", async () => {
    await renderFloat();
    expect(screen.getByText("Ready")).toBeInTheDocument();

    await fromAnotherWindow("de");

    expect(screen.getByText("Bereit")).toBeInTheDocument();
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it("is not taken from its own announcement, which reaches this window too", async () => {
    await i18n.changeLanguage("nl");
    const own = mocks.emit.mock.calls[0]?.[1];
    expect(own).toBeDefined();
    await i18n.changeLanguage("de");

    await deliver(own); // late

    expect(i18n.language).toBe("de");
  });

  it("is taken from storage, without an announcement", async () => {
    localStorage.setItem("i18nextLng", "de");

    await storageEvent("de");

    expect(i18n.language).toBe("de");
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  // Applying it would store it again, and the windows could then pass the old
  // and the new language back and forth for ever.
  it("is not taken from a stored value that has since been replaced", async () => {
    await renderFloat();
    localStorage.setItem("i18nextLng", "nl");

    await storageEvent("de");

    expect(i18n.language).toBe("en");
  });

  it("still changes when the other windows cannot be told", async () => {
    mocks.emit.mockRejectedValue("event.emit not allowed");
    await i18n.changeLanguage("de");
    expect(i18n.language).toBe("de");

    mocks.emit.mockImplementation(() => {
      throw new TypeError("no IPC");
    });
    await i18n.changeLanguage("nl");
    expect(i18n.language).toBe("nl");

    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledTimes(2));
  });

  it("still changes when this window may not listen", async () => {
    const { shareLanguage } = await import("@/i18n/shareLanguage");
    const other = createInstance();
    await other.init({ lng: "en", resources: {} });
    vi.mocked(listen).mockRejectedValueOnce("event.listen not allowed");

    shareLanguage(other);
    await other.changeLanguage("de");

    expect(other.language).toBe("de");
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
  });

  it("is not announced outside the app, where there is nobody to tell", async () => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    try {
      await i18n.changeLanguage("de");

      expect(mocks.emit).not.toHaveBeenCalled();
    } finally {
      Object.assign(window, { __TAURI_INTERNALS__: {} });
    }
  });
});
