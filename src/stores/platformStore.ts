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
  /** The one request for the answer, shared by everyone who loads. */
  request: Promise<void> | null;
  load: () => Promise<void>;
}

const OS_NAMES: Record<PlatformOs, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
};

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
 * and a backend without the command does not switch anything off.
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

  return {
    os: null,
    transcription: true,
    translation: true,
    secureStorage: true,
    request: null,
    load: () => {
      let request = get().request;
      if (!request) {
        request = ask();
        set({ request });
      }
      return request;
    },
  };
});
