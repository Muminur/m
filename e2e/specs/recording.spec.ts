import type { Page } from "@playwright/test";
import { appError, asFloatingWindow, expect, readyModel, segments, test } from "../fixtures/tauri";

const main = (page: Page) => page.getByRole("main");
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });

test("is ready to record from the default microphone", async ({ page }) => {
  await page.goto("/recording");

  const device = main(page).getByRole("combobox");
  await expect(device.locator("option")).toHaveText([
    "Default device",
    "Built-in Microphone (Default)",
  ]);
  await expect(device).toHaveValue("");
  for (const source of ["Microphone", "System", "Both"]) {
    await expect(button(page, source)).toBeEnabled();
  }
  await expect(main(page).getByText("-60.0 dB")).toBeVisible();
  await expect(main(page).getByText("0 s", { exact: true })).toBeVisible();
  await expect(button(page, "Start Recording")).toBeEnabled();
  await expect(button(page, "Stop")).toHaveCount(0);
});

test("offers only the microphone where system audio cannot be captured", async ({
  page,
  tauri,
}) => {
  tauri.data.systemAudioAvailable = false;
  await page.goto("/recording");

  await expect(
    main(page).getByText("System and combined audio capture are unavailable on this platform.")
  ).toBeVisible();
  await expect(button(page, "Microphone")).toBeEnabled();
  await expect(button(page, "System")).toBeDisabled();
  await expect(button(page, "Both")).toBeDisabled();
});

test("records, pauses, stops and transcribes the recording", async ({ page, tauri }) => {
  tauri.data.models = [readyModel()];
  await page.goto("/recording");

  await button(page, "Start Recording").click();
  await expect(main(page).getByText("Recording...")).toBeVisible();
  expect(tauri.callsTo("start_recording")).toEqual([{ source: "Microphone", deviceId: null }]);
  // The page reads the level and the elapsed time while it records.
  tauri.data.recorder.durationMs = 65_000;
  await expect(main(page).getByText("-20.0 dB")).toBeVisible();
  await expect(main(page).getByText("1:05", { exact: true })).toBeVisible();

  await button(page, "Pause").click();
  await expect(main(page).getByText("Paused")).toBeVisible();
  await button(page, "Resume").click();
  await expect(main(page).getByText("Recording...")).toBeVisible();
  await button(page, "Stop").click();

  await expect(page).toHaveURL(/\/library\/transcript-rec-1$/);
  await expect(main(page).getByRole("heading", { name: "Recording 1" })).toBeVisible();
  await expect
    .poll(() => tauri.callsTo("transcribe_file"))
    .toEqual([
      {
        audioPath: "C:/Users/test/recordings/rec-1.wav",
        modelId: "base.en",
        params: null,
        existingTranscriptId: "transcript-rec-1",
      },
    ]);

  await tauri.emit("transcription:progress", { jobId: "job-1", progress: 0.5 });
  await expect(
    main(page).getByRole("progressbar", { name: "Transcription progress" })
  ).toHaveAttribute("aria-valuenow", "50");
  tauri.data.segments["transcript-rec-1"] = segments("transcript-rec-1", "Testing, one two.");
  await tauri.emit("transcription:complete", {
    jobId: "job-1",
    transcriptId: "transcript-rec-1",
    segmentCount: 1,
    durationMs: 4000,
    backendUsed: "CPU",
    realtimeFactor: 4,
    wallTimeMs: 1000,
  });
  await expect(main(page).locator("[data-segment-id]")).toContainText(["Testing, one two."]);
});

test("says why a recording could not start", async ({ page, tauri }) => {
  tauri.on("start_recording", () => {
    throw appError("AudioError", "CaptureFailure", "The microphone is in use");
  });
  await page.goto("/recording");

  await button(page, "Start Recording").click();

  await expect(main(page).getByText("The microphone is in use")).toBeVisible();
  await expect(button(page, "Start Recording")).toBeEnabled();
});

test("the floating recorder window starts and stops a recording", async ({ page, tauri }) => {
  await asFloatingWindow(page);
  await page.goto("/");
  await expect(page.getByText("Ready")).toBeVisible();

  await page.getByRole("button", { name: "Start recording" }).click();
  tauri.data.recorder.durationMs = 3_000;
  await expect(page.getByText("3 s", { exact: true })).toBeVisible();
  await expect(page.getByRole("img", { name: "Audio input level" })).toBeVisible();
  await page.getByRole("button", { name: "Stop recording and transcribe" }).click();

  await expect(page.getByText("Ready")).toBeVisible();
  expect(tauri.callsTo("start_recording")).toEqual([{ source: "Microphone", deviceId: null }]);
  expect(tauri.callsTo("float_stop_recording")).toEqual([{}]);
});
