import { describe, expect, it } from "vitest";
import { isTranscriptionBusyError } from "../transcriptionErrors";

const BUSY = "A transcription job is already running";
const typed = (message: string) => ({
  kind: "TranscriptionError",
  detail: { code: "InferenceFailure", message },
});

describe("isTranscriptionBusyError", () => {
  it.each([
    ["a plain string", BUSY],
    ["the stringified backend error", `Transcription error: ${BUSY}`],
    ["an Error", new Error(BUSY)],
    ["the typed command error", typed(BUSY)],
    ["a wrapped typed error", { error: typed(BUSY) }],
  ])("recognises %s", (_shape, error) => {
    expect(isTranscriptionBusyError(error)).toBe(true);
  });

  it.each([
    ["another typed failure", typed("Inference failed")],
    ["another message", "Model 'base' is not downloaded"],
    ["an empty object", {}],
    ["undefined", undefined],
    ["null", null],
  ])("rejects %s", (_shape, error) => {
    expect(isTranscriptionBusyError(error)).toBe(false);
  });
});
