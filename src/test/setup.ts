import "@testing-library/jest-dom";
import { vi } from "vitest";

// Global mocks for Tauri APIs — provides safe defaults so individual tests
// don't need to mock these unless they need custom behavior.
// Per-file vi.mock() calls override these when present.

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
  emit: vi.fn(() => Promise.resolve()),
}));

function createMemoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear() {
      items.clear();
    },
    getItem(key) {
      return items.get(String(key)) ?? null;
    },
    key(index) {
      return [...items.keys()][index] ?? null;
    },
    removeItem(key) {
      items.delete(String(key));
    },
    setItem(key, value) {
      items.set(String(key), String(value));
    },
  };
}

// Node 25+ defines its own `localStorage` global, which is undefined without
// `--localstorage-file` and keeps Vitest from exposing the jsdom one. Fill the
// gap only where no working storage exists, so older Node keeps jsdom's.
for (const name of ["localStorage", "sessionStorage"] as const) {
  if (typeof globalThis[name]?.setItem === "function") continue;

  const storage = createMemoryStorage();
  const targets = typeof window === "undefined" ? [globalThis] : [globalThis, window];
  for (const target of targets) {
    Object.defineProperty(target, name, { configurable: true, writable: true, value: storage });
  }
}
