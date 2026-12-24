import { expect, segments, test, transcript } from "../fixtures/tauri";

test("opening a transcript shows its segments and loads its audio", async ({ page, tauri }) => {
  tauri.data.transcripts = [
    transcript("meeting", { title: "Team meeting", audioPath: "C:/audio/meeting.wav" }),
  ];
  tauri.data.segments = { meeting: segments("meeting", "Good morning.", "Let us begin.") };
  await page.goto("/library");

  await page.getByRole("link", { name: "Team meeting" }).click();

  const main = page.getByRole("main");
  await expect(page).toHaveURL(/\/library\/meeting$/);
  await expect(main.getByRole("heading", { name: "Team meeting" })).toBeVisible();
  const rows = main.locator("[data-segment-id]");
  await expect(rows).toContainText(["Good morning.", "Let us begin."]);
  await expect(rows.nth(1)).toContainText("0:04");
  // The player got the audio: the backend was asked to allow it, and it decoded.
  await expect(main.getByText("0:00 / 0:02")).toBeVisible();
  await expect(main.getByRole("alert")).toHaveCount(0);
  expect(tauri.callsTo("allow_transcript_audio")).toContainEqual({ transcriptId: "meeting" });
});

test("a transcript that no longer exists leads back to the library", async ({ page }) => {
  await page.goto("/library/gone");

  await expect(
    page.getByText("This transcript is in the trash or has been deleted.")
  ).toBeVisible();
  await expect(page).toHaveURL(/\/library$/);
});
