import type { Page } from "@playwright/test";
import { expect, test, transcript } from "../fixtures/tauri";

const rows = (page: Page) => page.getByRole("listitem");
const titles = (page: Page) => rows(page).getByRole("link");
const sidebar = (page: Page) => page.locator("aside");

test("lists transcripts newest first and sorts by title", async ({ page, tauri }) => {
  tauri.data.transcripts = [
    transcript("a", { title: "Alpha", createdAt: 3_000, durationMs: 65_000, language: "en" }),
    transcript("b", { title: "Bravo", createdAt: 1_000 }),
    transcript("c", { title: "Charlie", createdAt: 2_000 }),
  ];
  await page.goto("/library");

  await expect(titles(page)).toHaveText(["Alpha", "Charlie", "Bravo"]);
  await expect(rows(page).first()).toContainText("1:05");
  await expect(rows(page).first()).toContainText("en");

  await page.getByRole("button", { name: "Title" }).click();
  await expect(titles(page)).toHaveText(["Charlie", "Bravo", "Alpha"]);
  await page.getByRole("button", { name: "Title" }).click();
  await expect(titles(page)).toHaveText(["Alpha", "Bravo", "Charlie"]);
  expect(tauri.callsTo("list_transcripts").at(-1)).toMatchObject({
    sort: { field: "title", direction: "asc" },
  });
});

test("loads further rows with Load more", async ({ page, tauri }) => {
  tauri.data.transcripts = Array.from({ length: 60 }, (_, i) =>
    transcript(`t${i}`, { title: `Transcript ${i + 1}`, createdAt: 10_000 - i })
  );
  await page.goto("/library");
  await expect(titles(page)).toHaveCount(50);

  await page.getByRole("button", { name: "Load more" }).click();

  await expect(titles(page)).toHaveCount(60);
  await expect(titles(page).last()).toHaveText("Transcript 60");
  await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);
  expect(tauri.callsTo("list_transcripts").at(-1)).toMatchObject({ page: 1, pageSize: 50 });
});

test("stars, trashes and restores a transcript", async ({ page, tauri }) => {
  tauri.data.transcripts = [transcript("memo", { title: "Memo" })];
  await page.goto("/library");

  await page.getByRole("button", { name: "Star Memo" }).click();
  await expect(page.getByRole("button", { name: "Unstar Memo" })).toBeVisible();
  await sidebar(page).getByRole("link", { name: "Starred" }).click();
  await expect(titles(page)).toHaveText(["Memo"]);

  await page.getByRole("button", { name: "Move Memo to Trash" }).click();
  await expect(page.getByText("No transcripts yet")).toBeVisible();
  await sidebar(page).getByRole("link", { name: "Trash" }).click();
  await page.getByRole("button", { name: "Restore Memo" }).click();
  await expect(page.getByText("No transcripts yet")).toBeVisible();

  await sidebar(page).getByRole("link", { name: "Library", exact: true }).click();
  await expect(titles(page)).toHaveText(["Memo"]);
  expect(tauri.callsTo("toggle_star")).toEqual([{ transcriptId: "memo" }]);
  expect(tauri.callsTo("trash_transcript")).toEqual([{ transcriptId: "memo" }]);
  expect(tauri.callsTo("restore_transcript")).toEqual([{ transcriptId: "memo" }]);
});

/** The question before deleting for good, as two of the languages word it. */
const QUESTIONS = [
  {
    language: "en",
    remove: "Permanently delete Memo",
    title: "Delete permanently",
    message: "Permanently delete this transcript? This cannot be undone.",
    confirm: "Delete",
    cancel: "Cancel",
  },
  {
    language: "de",
    remove: "Memo endgültig löschen",
    title: "Endgültig löschen",
    message: "Dieses Transkript endgültig löschen? Dies kann nicht rückgängig gemacht werden.",
    confirm: "Löschen",
    cancel: "Abbrechen",
  },
];

for (const words of QUESTIONS) {
  test.describe(`deleting for good, asked in ${words.language}`, () => {
    const remove = (page: Page) => page.getByRole("button", { name: words.remove });
    const question = (page: Page) => page.getByRole("alertdialog", { name: words.title });
    const answer = (page: Page, name: string) =>
      question(page).getByRole("button", { name, exact: true });

    test.beforeEach(async ({ page, tauri }) => {
      tauri.data.settings.language = words.language;
      tauri.data.transcripts = [transcript("memo", { title: "Memo", isDeleted: true })];
      await page.goto("/library?filter=trash");
    });

    test("Enter, Enter on the delete button deletes nothing", async ({ page, tauri }) => {
      await remove(page).focus();
      await page.keyboard.press("Enter");
      await expect(question(page)).toHaveAccessibleDescription(words.message);
      await expect(answer(page, words.cancel)).toBeFocused();
      await page.keyboard.press("Enter");

      await expect(question(page)).toBeHidden();
      await expect(remove(page)).toBeFocused();
      // Space presses Cancel just the same.
      await page.keyboard.press("Enter");
      await expect(answer(page, words.cancel)).toBeFocused();
      await page.keyboard.press("Space");
      await expect(question(page)).toBeHidden();
      await expect(rows(page)).toContainText(["Memo"]);
      expect(tauri.callsTo("permanently_delete_transcript")).toEqual([]);
    });

    test("Cancel and Escape keep the row", async ({ page, tauri }) => {
      await remove(page).click();
      await answer(page, words.cancel).click();
      await expect(question(page)).toBeHidden();

      await remove(page).click();
      await expect(question(page)).toBeVisible();
      await page.keyboard.press("Escape");

      await expect(question(page)).toBeHidden();
      await expect(rows(page)).toContainText(["Memo"]);
      expect(tauri.callsTo("permanently_delete_transcript")).toEqual([]);
    });

    test("the confirming button removes the row", async ({ page, tauri }) => {
      await remove(page).click();
      await answer(page, words.confirm).click();

      await expect(question(page)).toBeHidden();
      await expect(rows(page)).toHaveCount(0);
      expect(tauri.callsTo("permanently_delete_transcript")).toEqual([{ transcriptId: "memo" }]);
    });

    test("a double click asks once and answers nothing", async ({ page, tauri }) => {
      await remove(page).dblclick();

      await expect(question(page)).toBeVisible();
      await expect(page.getByRole("alertdialog")).toHaveCount(1);
      await expect(rows(page)).toContainText(["Memo"]);
      expect(tauri.callsTo("permanently_delete_transcript")).toEqual([]);
    });
  });
}

test("nothing behind the delete question can be clicked or tabbed to", async ({ page, tauri }) => {
  tauri.data.transcripts = [transcript("memo", { title: "Memo", isDeleted: true })];
  await page.goto("/library?filter=trash");
  const question = page.getByRole("alertdialog");

  await page.getByRole("button", { name: "Permanently delete Memo" }).click();
  for (const key of ["Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab"]) {
    await page.keyboard.press(key);
    await expect(question.locator("button:focus")).toHaveCount(1);
  }
  // A click where a link of the sidebar is meets the question instead: a no.
  const link = await sidebar(page).getByRole("link", { name: "Settings" }).boundingBox();
  await page.mouse.click(link!.x + 5, link!.y + 5);

  await expect(question).toBeHidden();
  await expect(page).toHaveURL(/\/library\?filter=trash/);
  expect(tauri.callsTo("permanently_delete_transcript")).toEqual([]);
});

test("after a delete the focus stays in the list", async ({ page, tauri }) => {
  tauri.data.transcripts = [
    transcript("memo", { title: "Memo", isDeleted: true, createdAt: 2_000 }),
    transcript("note", { title: "Note", isDeleted: true, createdAt: 1_000 }),
  ];
  await page.goto("/library?filter=trash");

  await page.getByRole("button", { name: "Permanently delete Memo" }).focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");

  await expect(rows(page)).toContainText(["Note"]);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).locator("xpath=..")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(rows(page).locator(":focus")).toHaveCount(1);
  expect(tauri.callsTo("permanently_delete_transcript")).toEqual([{ transcriptId: "memo" }]);
});
