import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { osName, PLATFORM_ANSWER_TIMEOUT_MS, usePlatformStore } from "@/stores/platformStore";

const mockInvoke = vi.mocked(invoke);
const initialState = usePlatformStore.getState();

const WINDOWS = {
  os: "windows",
  transcription: false,
  translation: false,
  secureStorage: false,
};
const EVERYTHING = { os: null, transcription: true, translation: true, secureStorage: true };

const support = () => {
  const { os, transcription, translation, secureStorage } = usePlatformStore.getState();
  return { os, transcription, translation, secureStorage };
};
const load = () => usePlatformStore.getState().load();
const asked = () =>
  mockInvoke.mock.calls.filter(([command]) => command === "get_platform_support").length;

describe("platform support store", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    usePlatformStore.setState(initialState, true);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("treats everything as supported until the answer arrives", () => {
    mockInvoke.mockReturnValue(new Promise(() => {}));

    void load();

    expect(mockInvoke).toHaveBeenCalledWith("get_platform_support");
    expect(support()).toEqual(EVERYTHING);
  });

  it("takes the backend's answer", async () => {
    mockInvoke.mockResolvedValue(WINDOWS);

    await load();

    expect(support()).toEqual(WINDOWS);
  });

  it("asks once however often and however early it is loaded", async () => {
    mockInvoke.mockResolvedValue(WINDOWS);

    // As under React StrictMode, which runs the loading effect twice.
    await Promise.all([load(), load()]);
    await load();

    expect(asked()).toBe(1);
  });

  it("keeps everything supported when the command fails, and does not ask again", async () => {
    // An older backend does not know the command.
    mockInvoke.mockRejectedValue("Command get_platform_support not found");

    await expect(load()).resolves.toBeUndefined();
    await load();

    expect(support()).toEqual(EVERYTHING);
    expect(asked()).toBe(1);
  });

  it.each([
    ["nothing", undefined],
    ["a number", 0],
    ["a list", []],
    ["an incomplete object", { transcription: false }],
    ["an unknown system", { ...WINDOWS, os: "beos" }],
  ])("keeps everything supported when the answer is %s", async (_name, answer) => {
    mockInvoke.mockResolvedValue(answer);

    await load();

    expect(support()).toEqual(EVERYTHING);
  });

  describe("an answer that is slow to come", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("is waited for a few seconds and no longer", async () => {
      mockInvoke.mockReturnValue(new Promise(() => {}));
      const done = vi.fn();

      void load().then(done);
      await vi.advanceTimersByTimeAsync(PLATFORM_ANSWER_TIMEOUT_MS - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(done).toHaveBeenCalled();
      expect(support()).toEqual(EVERYTHING);
    });

    it("is still applied after the wait, and is not asked for again", async () => {
      let answer!: (value: unknown) => void;
      mockInvoke.mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        })
      );
      const first = load();
      await vi.advanceTimersByTimeAsync(PLATFORM_ANSWER_TIMEOUT_MS);
      await first;

      await load(); // no second wait
      answer(WINDOWS);
      await vi.advanceTimersByTimeAsync(0);

      expect(support()).toEqual(WINDOWS);
      expect(asked()).toBe(1);
    });

    it("leaves no timer behind once it has come", async () => {
      mockInvoke.mockResolvedValue(WINDOWS);

      await load();

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("writes the operating system as its proper name", () => {
    expect(["macos", "windows", "linux"].map((os) => osName(os as "macos"))).toEqual([
      "macOS",
      "Windows",
      "Linux",
    ]);
  });
});
