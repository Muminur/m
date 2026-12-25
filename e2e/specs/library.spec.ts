import type { Locator, Page } from "@playwright/test";
import { expect, test, transcript } from "../fixtures/tauri";

const rows = (page: Page) => page.getByRole("listitem");
const titles = (page: Page) => rows(page).getByRole("link");
const sidebar = (page: Page) => page.locator("aside");

/** Drags the right edge of the list's pane `by` pixels. */
async function dragListEdge(page: Page, by: number) {
  const edge = (await page.locator(".cursor-col-resize").nth(1).boundingBox())!;
  const [x, y] = [edge.x + edge.width / 2, edge.y + edge.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + by, y);
  await page.mouse.up();
}

type Box = NonNullable<Awaited<ReturnType<Locator["boundingBox"]>>>;

/** The middle of what two boxes share, unless that is too little to aim at. */
function shared(a: Box, b: Box) {
  const left = Math.max(a.x, b.x);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const top = Math.max(a.y, b.y);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right - left < 4 || bottom - top < 4) return undefined;
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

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
    message: "Permanently delete “Memo”? This cannot be undone.",
    confirm: "Delete",
    cancel: "Cancel",
  },
  {
    language: "de",
    remove: "Memo endgültig löschen",
    title: "Endgültig löschen",
    message: "„Memo“ endgültig löschen? Dies kann nicht rückgängig gemacht werden.",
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

// The question covers the list, so it has to say which row it was asked from.
for (const [language, remove, message] of [
  ["en", "Permanently delete Note", "Permanently delete “Note”? This cannot be undone."],
  [
    "de",
    "Note endgültig löschen",
    "„Note“ endgültig löschen? Dies kann nicht rückgängig gemacht werden.",
  ],
  [
    "nl",
    "Note definitief verwijderen",
    "“Note” definitief verwijderen? Dit kan niet ongedaan worden gemaakt.",
  ],
]) {
  test(`the delete question names the second row, in ${language}`, async ({ page, tauri }) => {
    tauri.data.settings.language = language;
    tauri.data.transcripts = [
      transcript("memo", { title: "Memo", isDeleted: true, createdAt: 2_000 }),
      transcript("note", { title: "Note", isDeleted: true, createdAt: 1_000 }),
    ];
    await page.goto("/library?filter=trash");

    await page.getByRole("button", { name: remove }).click();

    await expect(page.getByRole("alertdialog")).toHaveAccessibleDescription(message);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(rows(page)).toContainText(["Memo"]);
    await expect(rows(page)).toHaveCount(1);
    expect(tauri.callsTo("permanently_delete_transcript")).toEqual([{ transcriptId: "note" }]);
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

// The answer to a key puts the focus back on the bin, which Enter presses, and
// the key may still be down. A second `down` of a key that is down is a repeat.
test("an Enter held on Cancel does not ask again", async ({ page, tauri }) => {
  tauri.data.transcripts = [transcript("memo", { title: "Memo", isDeleted: true })];
  await page.goto("/library?filter=trash");
  const remove = page.getByRole("button", { name: "Permanently delete Memo" });
  const question = page.getByRole("alertdialog");
  await remove.click();
  await expect(question.getByRole("button", { name: "Cancel" })).toBeFocused();

  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");

  await expect(question).toBeHidden();
  await expect(remove).toBeFocused();
  // Released, it is a key like any other.
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  await expect(question).toBeVisible();
  expect(tauri.callsTo("permanently_delete_transcript")).toEqual([]);
});

test("an Enter held on the confirming button asks nothing more", async ({ page, tauri }) => {
  tauri.data.transcripts = [transcript("memo", { title: "Memo", isDeleted: true })];
  // Held back, so the row is still there, with the focus on its bin again.
  let finish = () => {};
  tauri.on(
    "permanently_delete_transcript",
    () =>
      new Promise<null>((resolve) => {
        finish = () => {
          tauri.data.transcripts = [];
          resolve(null);
        };
      })
  );
  await page.goto("/library?filter=trash");
  const remove = page.getByRole("button", { name: "Permanently delete Memo" });
  const question = page.getByRole("alertdialog");
  await remove.click();
  await page.keyboard.press("Tab");
  await expect(question.getByRole("button", { name: "Delete" })).toBeFocused();

  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");

  await expect(question).toBeHidden();
  await expect(remove).toBeFocused();
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  await expect(question).toBeVisible();
  await page.keyboard.press("Escape");

  finish();
  await expect(rows(page)).toHaveCount(0);
  expect(tauri.callsTo("permanently_delete_transcript")).toEqual([{ transcriptId: "memo" }]);
});

// A double click that asks ends on the question, and one that answers ends on
// the page behind it. Neither may leave a word selected.
test("no double click on the delete question selects any text", async ({ page, tauri }) => {
  tauri.data.transcripts = [transcript("memo", { title: "Memo", isDeleted: true })];
  await page.goto("/library?filter=trash");
  const remove = page.getByRole("button", { name: "Permanently delete Memo" });
  const question = page.getByRole("alertdialog");
  const button = (name: string) => question.getByRole("button", { name });
  const selected = () => page.evaluate(() => window.getSelection()!.toString());

  await remove.dblclick();
  expect(await selected()).toBe("");
  await question.getByText(/cannot be undone/).dblclick();
  expect(await selected()).toBe("");

  await button("Cancel").dblclick();
  await expect(question).toBeHidden();
  expect(await selected()).toBe("");

  // Around it: a no as well, here over the heading of the list.
  await remove.click();
  const heading = await page.getByRole("heading", { name: "Library" }).boundingBox();
  await page.mouse.dblclick(heading!.x + 5, heading!.y + 5);
  await expect(question).toBeHidden();
  expect(await selected()).toBe("");

  await remove.click();
  await button("Delete").dblclick();
  await expect(rows(page)).toHaveCount(0);
  expect(await selected()).toBe("");
  expect(tauri.callsTo("permanently_delete_transcript")).toEqual([{ transcriptId: "memo" }]);

  // A double click of its own selects a word as ever.
  await page.getByText("Select a transcript to view").dblclick();
  expect(await selected()).not.toBe("");
});

// The click that answers closes the question, so the second one of a double click
// lands on the page behind, on whatever is under the button. A row's own control
// is put there first.
for (const [answer, behind, name, deleted] of [
  ["Cancel", "bin", /^Permanently delete /, []],
  ["Delete", "bin", /^Permanently delete /, [{ transcriptId: "row-1" }]],
  ["Cancel", "restore button", /^Restore /, []],
  ["Delete", "restore button", /^Restore /, [{ transcriptId: "row-1" }]],
] as const) {
  test(`a double click on ${answer} leaves the ${behind} behind it alone`, async ({
    page,
    tauri,
  }) => {
    tauri.data.transcripts = Array.from({ length: 8 }, (_, i) =>
      transcript(`row-${i + 1}`, { title: `Row ${i + 1}`, isDeleted: true, createdAt: 8_000 - i })
    );
    // The smallest window the app allows.
    await page.setViewportSize({ width: 900, height: 600 });
    await page.goto("/library?filter=trash");
    const question = page.getByRole("alertdialog");
    const button = question.getByRole("button", { name: answer });
    const ask = page.getByRole("button", { name: "Permanently delete Row 1" });
    const controls = rows(page).getByRole("button", { name });

    await ask.click();
    const aim = (await button.boundingBox())!;
    await page.keyboard.press("Escape");
    const first = (await controls.first().boundingBox())!;
    await dragListEdge(page, aim.x + aim.width / 2 - (first.x + first.width / 2));
    const boxes = await Promise.all(
      (await controls.all()).map(async (control) => (await control.boundingBox())!)
    );
    await ask.click();
    const over = (await button.boundingBox())!;
    const spot = boxes.map((box) => shared(box, over)).find(Boolean);
    expect(spot, `a ${behind} lies behind the ${answer} button`).toBeDefined();
    const { x, y } = spot!;

    await button.dblclick({ position: { x: x - over.x, y: y - over.y } });

    await expect(question).toBeHidden();
    await expect(rows(page)).toHaveCount(8 - deleted.length);
    expect(tauri.callsTo("permanently_delete_transcript")).toEqual(deleted);
    expect(tauri.callsTo("restore_transcript")).toEqual([]);
    // There was still one there for the second click to land on.
    const under = await page.evaluate(
      ([px, py]) =>
        document.elementFromPoint(px, py)?.closest("button")?.getAttribute("aria-label"),
      [x, y]
    );
    expect(under).toMatch(name);
    // Nor did that click move the focus from where the answer put it.
    await expect(answer === "Cancel" ? ask : rows(page).locator("xpath=..")).toBeFocused();
    // A click of its own works as ever.
    await page.getByRole("button", { name: "Permanently delete Row 8" }).click();
    await expect(question).toHaveAccessibleDescription(/Row 8/);
  });
}

test("a double click around the delete question follows no link behind it", async ({
  page,
  tauri,
}) => {
  tauri.data.transcripts = [transcript("memo", { title: "Memo", isDeleted: true })];
  await page.goto("/library?filter=trash");
  const link = (await sidebar(page).getByRole("link", { name: "Settings" }).boundingBox())!;
  const [x, y] = [link.x + link.width / 2, link.y + link.height / 2];
  await page.getByRole("button", { name: "Permanently delete Memo" }).click();

  await page.mouse.dblclick(x, y);

  await expect(page.getByRole("alertdialog")).toBeHidden();
  await expect(page).toHaveURL(/\/library\?filter=trash$/);
  // A click of its own follows it.
  await page.mouse.click(x, y);
  await expect(page).toHaveURL(/\/settings/);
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
