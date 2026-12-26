import type { Page } from "@playwright/test";
import { expect, readyModel, segments, test, type TauriStub } from "../fixtures/tauri";

const main = (page: Page) => page.getByRole("main");
const startButton = (page: Page) =>
  main(page).getByRole("button", { name: "Transcribe", exact: true });

/** Pick a file on the Transcribe page and start it: job-1, transcript-job-1. */
async function startJob(page: Page, tauri: TauriStub) {
  tauri.data.models = [readyModel()];
  tauri.on("plugin:dialog|open", () => "C:/audio/interview.mp3");
  await page.goto("/transcribe");
  await expect(startButton(page)).toBeDisabled();

  await main(page)
    .getByRole("button", { name: /Drop audio file here/ })
    .click();
  await expect(main(page).getByText("interview.mp3")).toBeVisible();
  await startButton(page).click();
  await expect(main(page).getByRole("button", { name: "Cancel" })).toBeVisible();
}

test("shows a job's progress and opens the result when it ends", async ({ page, tauri }) => {
  await startJob(page, tauri);
  expect(tauri.callsTo("transcribe_file")).toEqual([
    expect.objectContaining({ audioPath: "C:/audio/interview.mp3", modelId: "base.en" }),
  ]);

  await tauri.emit("transcription:progress", { jobId: "job-1", progress: 0.42 });
  await expect(main(page).getByText("42%")).toBeVisible();

  tauri.data.segments["transcript-job-1"] = segments("transcript-job-1", "Hello from the tape.");
  await tauri.emit("transcription:complete", {
    jobId: "job-1",
    transcriptId: "transcript-job-1",
    segmentCount: 1,
    durationMs: 4000,
    backendUsed: "CPU",
    realtimeFactor: 4,
    wallTimeMs: 1000,
  });

  await expect(page).toHaveURL(/\/library\/transcript-job-1$/);
  await expect(main(page).locator("[data-segment-id]")).toContainText(["Hello from the tape."]);
});

test("cancels a running job", async ({ page, tauri }) => {
  await startJob(page, tauri);

  await main(page).getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => tauri.callsTo("cancel_transcription")).toEqual([{ jobId: "job-1" }]);
  await tauri.emit("transcription:cancelled", {
    jobId: "job-1",
    transcriptId: "transcript-job-1",
  });

  await expect(main(page).getByText("Transcription was cancelled.")).toBeVisible();
  await expect(startButton(page)).toBeEnabled();
});

test("cannot start before a model is downloaded", async ({ page, tauri }) => {
  tauri.on("plugin:dialog|open", () => "C:/audio/interview.mp3");
  await page.goto("/transcribe");

  await main(page)
    .getByRole("button", { name: /Drop audio file here/ })
    .click();

  await expect(main(page).getByText("interview.mp3")).toBeVisible();
  await expect(main(page).getByText("No models downloaded.")).toBeVisible();
  await expect(startButton(page)).toBeDisabled();
});
