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

test("segments can be sought and edited with the keyboard alone", async ({ page, tauri }) => {
  tauri.data.transcripts = [
    transcript("meeting", { title: "Team meeting", audioPath: "C:/audio/meeting.wav" }),
  ];
  tauri.data.segments = { meeting: segments("meeting", "Good morning.", "Let us begin.") };
  await page.goto("/library/meeting");
  const main = page.getByRole("main");
  await expect(main.getByText("0:00 / 0:02")).toBeVisible();

  // The time button moves the player; the audio ends before 0:04.
  await main.getByRole("button", { name: "Go to 0:04" }).focus();
  await page.keyboard.press("Enter");
  await expect(main.getByText("0:02 / 0:02")).toBeVisible();

  // The next stop is the Edit button of the same row, which only shows on focus or hover.
  const edit = main.getByRole("button", { name: "Edit segment at 0:04" });
  await page.keyboard.press("Tab");
  await expect(edit).toBeFocused();
  await expect(edit).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");

  const field = main.getByRole("textbox", { name: "Edit segment text" });
  await expect(field).toBeFocused();
  await field.fill("Let us start.");
  await page.keyboard.press("Enter");

  await expect(field).toHaveCount(0);
  await expect(edit).toBeFocused();
  await expect(main.locator("[data-segment-id]").nth(1)).toContainText("Let us start.");
  expect(tauri.callsTo("update_segment")).toContainEqual({
    segmentId: "meeting-s1",
    text: "Let us start.",
  });
});

test("a transcript that no longer exists leads back to the library", async ({ page }) => {
  await page.goto("/library/gone");

  await expect(
    page.getByText("This transcript is in the trash or has been deleted.")
  ).toBeVisible();
  await expect(page).toHaveURL(/\/library$/);
});

test("moving the open transcript to the Trash leaves its page", async ({ page, tauri }) => {
  tauri.data.transcripts = [transcript("memo", { title: "Memo", audioPath: "C:/audio/memo.wav" })];
  await page.goto("/library/memo");
  const main = page.getByRole("main");
  const transcribe = main.getByRole("button", { name: "Transcribe" });
  await expect(transcribe).toBeVisible();

  await page.getByRole("button", { name: "Move Memo to Trash" }).click();

  await expect(page).toHaveURL(/\/library$/);
  await expect(main.getByText("Select a transcript to view")).toBeVisible();
  await expect(transcribe).toHaveCount(0);
});

test("shows a few seconds of audio in seconds, in the list and on the page", async ({
  page,
  tauri,
}) => {
  tauri.data.transcripts = [transcript("memo", { title: "Memo", durationMs: 4_200 })];

  await page.goto("/library/memo");

  await expect(page.getByRole("listitem").filter({ hasText: "Memo" })).toContainText("4 s·");
  await expect(page.getByRole("main").getByText("0 segments · 4 s")).toBeVisible();
});
