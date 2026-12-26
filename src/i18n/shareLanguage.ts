import { emit } from "@tauri-apps/api/event";
import type { i18n as I18n } from "i18next";
import { isTauri, safeListen } from "@/lib/tauri";

/*
 * The main window and the floating recorder each have a translator of their own.
 * A language picked in one has to reach the other, and neither way of telling it
 * is certain: the browser's `storage` event may not cross two native webviews,
 * and the app's event channel may refuse. So both are used.
 */

const EVENT = "app:language-changed";
/** Where the language detector keeps the choice. */
const STORAGE_KEY = "i18nextLng";

interface Announcement {
  language: string;
  /** The window that sent it: an event also reaches its own sender. */
  sender: string;
}

/** Announce this window's language changes, and take over those of the others. */
export function shareLanguage(i18n: I18n): void {
  const sender = Math.random().toString(36).slice(2);
  /** The language the other windows already know of. Changing to it is not news. */
  let known = i18n.language;

  const follow = (language: string) => {
    if (!language || language === i18n.language) return;
    known = language;
    void i18n.changeLanguage(language);
  };

  i18n.on("languageChanged", (language: string) => {
    if (language === known) return;
    known = language;
    if (isTauri()) void quietly(() => emit(EVENT, { language, sender }));
  });

  window.addEventListener("storage", ({ key, newValue, storageArea }) => {
    if (key !== STORAGE_KEY || !newValue) return;
    // A value that has since been replaced is left alone: applying it would
    // store it again, and two windows could pass old and new back and forth.
    if (storageArea && storageArea.getItem(key) !== newValue) return;
    follow(newValue);
  });

  void quietly(() =>
    safeListen<Announcement>(EVENT, ({ payload }) => {
      if (payload.sender !== sender) follow(payload.language);
    })
  );
}

/** Failing to tell or to hear must not get in the way of the change itself. */
async function quietly(reach: () => Promise<unknown>): Promise<void> {
  try {
    await reach();
  } catch (error) {
    // As it is: formatError translates, and this is part of the translator.
    console.warn("[i18n] could not reach the other windows:", error);
  }
}
