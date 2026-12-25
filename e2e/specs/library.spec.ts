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

/** What the app asks before deleting for good. */
const DELETE_QUESTION = {
  message: "Permanently delete this transcript? This cannot be undone.",
  title: "Delete permanently",
  kind: "warning",
  okButtonLabel: "Delete",
  cancelButtonLabel: "Cancel",
};

test("keeps a trashed transcript when the permanent delete is cancelled", async ({
  page,
  tauri,
}) => {
  tauri.data.transcripts = [transcript("memo", { title: "Memo", isDeleted: true })];
  let answer!: (yes: boolean) => void;
  tauri.on("plugin:dialog|confirm", () => new Promise<boolean>((resolve) => (answer = resolve)));
  await page.goto("/library?filter=trash");
  const remove = page.getByRole("button", { name: "Permanently delete Memo" });

  await remove.click();
  await expect.poll(() => tauri.callsTo("plugin:dialog|confirm").length).toBe(1);
  answer(false);
  // A second question is only put once the first answer has been dealt with.
  await remove.click();
  await expect.poll(() => tauri.callsTo("plugin:dialog|confirm").length).toBe(2);

  await expect(rows(page)).toContainText(["Memo"]);
  expect(tauri.callsTo("permanently_delete_transcript")).toEqual([]);
});

test("removes a trashed transcript once the permanent delete is confirmed", async ({
  page,
  tauri,
}) => {
  tauri.data.transcripts = [transcript("memo", { title: "Memo", isDeleted: true })];
  tauri.on("plugin:dialog|confirm", () => true);
  await page.goto("/library?filter=trash");

  await page.getByRole("button", { name: "Permanently delete Memo" }).click();

  await expect(page.getByText("No transcripts yet")).toBeVisible();
  expect(tauri.callsTo("plugin:dialog|confirm")).toEqual([DELETE_QUESTION]);
  expect(tauri.callsTo("permanently_delete_transcript")).toEqual([{ transcriptId: "memo" }]);
});
