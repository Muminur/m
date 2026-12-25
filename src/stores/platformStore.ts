import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { formatError } from "@/lib/formatError";

export type PlatformOs = "macos" | "windows" | "linux";

interface PlatformSupport {
  os: PlatformOs;
  transcription: boolean;
  translation: boolean;
  secureStorage: boolean;
}

interface PlatformState extends Omit<PlatformSupport, "os"> {
  os: PlatformOs | null;
  /**
   * The wait for the answer to the one request, shared by everyone who loads.
   * It ends with the answer or after PLATFORM_ANSWER_TIMEOUT_MS.
   */
  request: Promise<void> | null;
  load: () => Promise<void>;
}

const OS_NAMES: Record<PlatformOs, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
};

/**
 * How long `load` keeps its callers waiting for the answer. The command only
 * reads how the backend was built, so this is ample for a backend that answers.
 */
export const PLATFORM_ANSWER_TIMEOUT_MS = 5_000;

/** The operating system as it is written, for messages that name it. */
export function osName(os: PlatformOs | null): string {
  return os ? OS_NAMES[os] : "";
}

function isPlatformSupport(value: unknown): value is PlatformSupport {
  const answer = value as Partial<PlatformSupport> | null | undefined;
  return (
    !!answer &&
    Object.hasOwn(OS_NAMES, String(answer.os)) &&
    typeof answer.transcription === "boolean" &&
    typeof answer.translation === "boolean" &&
    typeof answer.secureStorage === "boolean"
  );
}

/**
 * What this build of the backend can do. Everything counts as supported until
 * the backend says otherwise: no notice flashes while the answer is on its way,
 * a backend without the command does not switch anything off, and one that does
 * not answer holds nobody up for long.
 */
export const usePlatformStore = create<PlatformState>((set, get) => {
  async function ask() {
    try {
      const answer = await invoke<unknown>("get_platform_support");
      if (!isPlatformSupport(answer)) return;
      const { os, transcription, translation, secureStorage } = answer;
      set({ os, transcription, translation, secureStorage });
    } catch (error) {
      console.warn("[platform] could not read what is supported:", formatError(error));
    }
  }

  /** Ask, and wait only so long. An answer that comes later is still taken. */
  function askWithinLimit() {
    return new Promise<void>((resolve) => {
      const limit = setTimeout(resolve, PLATFORM_ANSWER_TIMEOUT_MS);
      void ask().finally(() => {
        clearTimeout(limit);
        resolve();
      });
    });
  }

  return {
    os: null,
    transcription: true,
    translation: true,
    secureStorage: true,
    request: null,
    load: () => {
      let request = get().request;
      if (!request) {
        request = askWithinLimit();
        set({ request });
      }
      return request;
    },
  };
});
