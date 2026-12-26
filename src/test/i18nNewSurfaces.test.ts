import { describe, expect, it } from "vitest";
import en from "@/i18n/en.json";
import nl from "@/i18n/nl.json";
import de from "@/i18n/de.json";

const newSurfaceSections = [
  "nav",
  "settings",
  "ai",
  "batch",
  "captions",
  "integrations",
  "watch_folders",
  "transcription_jobs",
  "transcript",
  "auto_translate",
] as const;

describe("new-surface translations", () => {
  it("provides the same new-surface keys in English, Dutch, and German", () => {
    for (const section of newSurfaceSections) {
      expect(Object.keys(nl[section]).sort()).toEqual(Object.keys(en[section]).sort());
      expect(Object.keys(de[section]).sort()).toEqual(Object.keys(en[section]).sort());
    }
  });
});

describe("library list translations", () => {
  it("provides the Load more strings in English, Dutch, and German", () => {
    for (const key of ["load_more", "load_more_failed"] as const) {
      expect(en.library[key]).toBeTruthy();
      for (const locale of [nl, de]) {
        expect(locale.library[key]).toBeTruthy();
        expect(locale.library[key]).not.toBe(en.library[key]);
      }
    }
  });

  it("provides the permanent-delete question in English, Dutch, and German", () => {
    const library = (locale: typeof en) => locale.library as Record<string, string | undefined>;
    const keys = ["delete_confirm_title", "delete_confirm_message", "delete_confirm_message_named"];
    for (const key of keys) {
      expect(library(en)[key]).toBeTruthy();
      for (const locale of [nl, de]) {
        expect(library(locale)[key]).toBeTruthy();
        expect(library(locale)[key]).not.toBe(library(en)[key]);
      }
    }
  });
});
