import { beforeEach, describe, expect, it } from "vitest";
import { useTranscribingStore } from "@/stores/transcribingStore";

const store = () => useTranscribingStore.getState();

describe("transcribingStore", () => {
  beforeEach(() => {
    useTranscribingStore.setState({ pending: {} });
  });

  it("marks a transcript as transcribing with the model's name", () => {
    store().start("rec-1", "Medium");

    expect(store().isTranscribing("rec-1")).toBe(true);
    expect(store().modelFor("rec-1")).toBe("Medium");
    expect(store().isTranscribing("rec-2")).toBe(false);
    expect(store().modelFor("rec-2")).toBeUndefined();
  });

  it("finishes one transcript and keeps the others", () => {
    store().start("rec-1", "Medium");
    store().start("rec-2", "Base");
    expect(store().pending).toEqual({ "rec-1": "Medium", "rec-2": "Base" });

    store().finish("rec-1");

    expect(store().pending).toEqual({ "rec-2": "Base" });
    expect(store().isTranscribing("rec-1")).toBe(false);
  });

  it("changes nothing when a transcript that is not listed finishes", () => {
    store().start("rec-1", "Medium");
    const before = store().pending;

    store().finish("rec-9");

    // The same object, so nothing that watches it renders again.
    expect(store().pending).toBe(before);
  });
});
