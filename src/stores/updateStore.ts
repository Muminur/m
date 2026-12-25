import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { formatError } from "@/lib/formatError";

export interface UpdateInfo {
  version: string;
  body?: string;
  date?: string;
}

interface UpdateState {
  appVersion: string | null;
  update: UpdateInfo | null;
  /** The last check completed without error and found nothing. */
  upToDate: boolean;
  checking: boolean;
  installing: boolean;
  error: string | null;

  loadVersion: () => Promise<void>;
  checkForUpdate: () => Promise<void>;
  installUpdate: () => Promise<void>;
}

/** Counts the checks started, so that only the latest one is listened to. */
let latestCheck = 0;

export const useUpdateStore = create<UpdateState>((set) => ({
  appVersion: null,
  update: null,
  upToDate: false,
  checking: false,
  installing: false,
  error: null,

  loadVersion: async () => {
    try {
      const version = await invoke<string>("get_app_version");
      set({ appVersion: version });
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  checkForUpdate: async () => {
    const check = ++latestCheck;
    set({ checking: true, error: null, upToDate: false });
    // An earlier check that answers after a later one was started is ignored:
    // its failure or success says nothing about how things stand now.
    try {
      const update = await invoke<UpdateInfo | null>("check_for_update");
      if (check === latestCheck) set({ update, upToDate: !update, checking: false });
    } catch (err) {
      if (check === latestCheck) set({ error: formatError(err), checking: false });
    }
  },

  installUpdate: async () => {
    set({ installing: true, error: null });
    try {
      await invoke("download_and_install_update");
      set({ installing: false });
    } catch (err) {
      set({ error: formatError(err), installing: false });
    }
  },
}));
