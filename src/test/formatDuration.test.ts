import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import en from "@/i18n/en.json";
import nl from "@/i18n/nl.json";
import de from "@/i18n/de.json";
import { formatDuration } from "@/lib/formatDuration";

describe("formatDuration", () => {
  it.each([
    [0, "0 s"],
    [999, "0 s"],
    [4_200, "4 s"],
    [59_999, "59 s"],
    [60_000, "1:00"],
    [65_000, "1:05"],
    [3_599_000, "59:59"],
    [3_600_000, "1:00:00"],
    [3_723_000, "1:02:03"],
  ])("shows %i ms as %s", (ms, shown) => {
    expect(formatDuration(ms, i18n.getFixedT("en"))).toBe(shown);
  });

  it("takes the seconds unit from the language", () => {
    for (const locale of [en, nl, de]) {
      expect((locale.common as Record<string, string>).duration_seconds).toContain("{{seconds}}");
    }
  });
});
