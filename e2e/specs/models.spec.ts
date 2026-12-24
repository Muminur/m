import type { Page } from "@playwright/test";
import { appError, expect, readyModel, test, whisperModel } from "../fixtures/tauri";

const card = (page: Page, name: string) =>
  page.getByRole("main").locator(".grid > div").filter({ hasText: name });

test("lists the models and what can be done with each", async ({ page, tauri }) => {
  tauri.data.models = [readyModel(), whisperModel("small", "Small", 466)];

  await page.goto("/models");

  const downloaded = card(page, "Base (English)");
  await expect(downloaded).toContainText("142 MB");
  await expect(downloaded.getByText("Downloaded", { exact: true })).toBeVisible();
  await expect(downloaded.getByRole("button", { name: "Default model" })).toBeDisabled();
  await expect(downloaded.getByRole("button", { name: "Delete" })).toBeVisible();

  const available = card(page, "Small");
  await expect(available.getByText("Not downloaded")).toBeVisible();
  await expect(available.getByRole("button", { name: "Set as default" })).toBeDisabled();
  await expect(available.getByRole("button", { name: "Download" })).toBeVisible();
});

test("downloads a model, showing progress, and makes it the default", async ({ page, tauri }) => {
  await page.goto("/models");
  const tiny = card(page, "Tiny (English)");

  await tiny.getByRole("button", { name: "Download" }).click();
  await expect.poll(() => tauri.callsTo("download_model")).toEqual([{ modelId: "tiny.en" }]);
  await tauri.emit("model:download-progress", {
    modelId: "tiny.en",
    bytesDownloaded: 25 * 1024 * 1024,
    totalBytes: 75 * 1024 * 1024,
    percentage: 1 / 3,
  });
  await expect(tiny).toContainText("33%");
  await expect(tiny).toContainText("25.0 MB / 75.0 MB");

  tauri.data.models[0].isDownloaded = true;
  await tauri.emit("model:download-complete", { modelId: "tiny.en" });
  await expect(tiny.getByText("Downloaded", { exact: true })).toBeVisible();
  await tiny.getByRole("button", { name: "Set as default" }).click();

  await expect(tiny.getByRole("button", { name: "Default model" })).toBeDisabled();
  expect(tauri.callsTo("set_default_model")).toEqual([{ modelId: "tiny.en" }]);
});

test("cancelling a download twice in a row shows no error", async ({ page, tauri }) => {
  // The first cancel answers once the download has stopped; the second finds none.
  let stopped: (() => void) | undefined;
  tauri.on("cancel_model_download", () => {
    if (stopped) {
      throw appError("ModelError", "NotFound", "No active download for model 'tiny.en'");
    }
    return new Promise<null>((resolve) => (stopped = () => resolve(null)));
  });
  await page.goto("/models");
  const tiny = card(page, "Tiny (English)");
  await tiny.getByRole("button", { name: "Download" }).click();
  await tauri.emit("model:download-progress", {
    modelId: "tiny.en",
    bytesDownloaded: 1,
    totalBytes: 2,
    percentage: 0.5,
  });

  const cancel = tiny.getByRole("button", { name: "Cancel" });
  await cancel.click();
  await cancel.click();
  await expect.poll(() => tauri.callsTo("cancel_model_download").length).toBe(2);
  stopped!();

  await expect(tiny.getByRole("button", { name: "Download" })).toBeVisible();
  await expect(page.getByText(/No active download/)).toHaveCount(0);
});
