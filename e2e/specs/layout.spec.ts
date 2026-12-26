// What broke onto two lines or was cut off at the sizes the app is used at.
import type { Locator } from "@playwright/test";
import { expect, test, transcript } from "../fixtures/tauri";

/** The window as it opens, and as small as it can be made (tauri.conf.json). */
const OPENING = { width: 1280, height: 800 };
const SMALLEST = { width: 900, height: 600 };

/** How many lines an element's words are drawn on. */
const lines = (target: Locator) =>
  target.evaluate((element) => {
    const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const tops = new Set<number>();
    for (let text = texts.nextNode(); text; text = texts.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const rect of range.getClientRects()) tops.add(Math.round(rect.top));
    }
    return tops.size;
  });

/** Whether nothing of an element's words is cut away. */
const whole = (target: Locator) =>
  target.evaluate((element) => element.scrollWidth <= element.clientWidth);

/** How wide an element would be with all its words on one line. */
const oneLineWidth = (target: Locator) =>
  target.evaluate((element) => {
    const copy = element.cloneNode(true) as HTMLElement;
    copy.style.cssText = "position: absolute; white-space: nowrap";
    element.after(copy);
    const { width } = copy.getBoundingClientRect();
    copy.remove();
    return width;
  });

/**
 * The words inside an element, each with the boxes it is drawn in: one, unless it
 * is split between lines. The dots between the parts of a library row's second
 * line are not words, and hang outside it on purpose.
 */
const words = (target: Locator) =>
  target.evaluate((element) => {
    const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const found: { word: string; boxes: { left: number; right: number }[] }[] = [];
    for (let text = texts.nextNode(); text; text = texts.nextNode()) {
      for (const match of text.textContent!.matchAll(/[^\s·]+/g)) {
        const range = document.createRange();
        range.setStart(text, match.index!);
        range.setEnd(text, match.index! + match[0].length);
        const boxes = Array.from(range.getClientRects(), ({ left, right }) => ({ left, right }));
        found.push({ word: match[0], boxes });
      }
    }
    return found;
  });

test("a short duration stays on one line in the library list", async ({ page, tauri }) => {
  await page.setViewportSize(SMALLEST);
  // A long date beside it leaves the duration the least room.
  tauri.data.transcripts = [
    transcript("memo", { title: "Memo", durationMs: 4_000, language: "en", createdAt: 1e9 }),
  ];
  await page.goto("/library");

  const duration = page.getByText("4 s", { exact: true });
  await expect(duration).toBeVisible();
  expect(await lines(duration)).toBe(1);
});

for (const [language, name] of [
  ["de", "Ordner hinzufügen"],
  ["nl", "Map toevoegen"],
]) {
  test(`the Add Folder button stays on one line in ${language}`, async ({ page, tauri }) => {
    await page.setViewportSize(OPENING);
    tauri.data.settings.language = language;
    await page.goto("/settings");

    const add = page.getByRole("button", { name });
    await expect(add).toBeVisible();
    expect(await lines(add)).toBe(1);
    // And stays inside its section.
    const section = add.locator("xpath=ancestor::section[1]");
    expect(await whole(section)).toBe(true);
    const [button, around] = [await add.boundingBox(), await section.boundingBox()];
    expect(button!.x + button!.width).toBeLessThanOrEqual(around!.x + around!.width);
  });
}

const MODELS = ["Tiny (English)", "Base (English)", "Small (English)"];

test("model names can be read in the smallest window", async ({ page }) => {
  await page.setViewportSize(SMALLEST);
  await page.goto("/models");

  for (const model of MODELS) {
    const name = page.getByRole("main").getByText(model, { exact: true });
    await expect(name).toBeVisible();
    expect(await whole(name), model).toBe(true);
  }
});

test("model cards sit side by side in the window as it opens", async ({ page }) => {
  await page.setViewportSize(OPENING);
  await page.goto("/models");

  const names = MODELS.map((model) => page.getByRole("main").getByText(model, { exact: true }));
  await expect(names[2]).toBeVisible();
  const tops = await Promise.all(names.map(async (name) => (await name.boundingBox())!.y));
  expect(new Set(tops).size).toBe(1);
  for (const [index, name] of names.entries()) {
    expect(await whole(name), MODELS[index]).toBe(true);
  }
});

// The system's font differs from one system to the next, so the row is also drawn
// wider than any of those, and narrower. `change` is what a style does to the
// width of the words, checked so that one without effect cannot pass for a test.
const FONTS = [
  { font: "the system's font", change: 0, css: "" },
  {
    font: "a wider font",
    change: 1,
    // Named twice: Chromium draws a lone `monospace` smaller, and all sizes in rem with it.
    css: "* { font-family: monospace, monospace !important; letter-spacing: 0.05em !important }",
  },
  {
    font: "a narrower font",
    change: -1,
    // Arial Narrow where it is installed; the closer letters narrow the rest.
    css: '* { font-family: "Arial Narrow", system-ui !important; letter-spacing: -0.03em !important }',
  },
];

// The longest phrase a language has for a date, beside a long duration.
for (const [language, justNow] of [
  ["en", "less than a minute ago"],
  ["de", "vor weniger als 1 Minute"],
  ["nl", "minder dan een minuut geleden"],
]) {
  for (const { font, change, css } of FONTS) {
    // No comma in the name: a CI annotation's title ends at the first one.
    test(`a library row shows its date whole in ${language} with ${font}`, async ({
      page,
      tauri,
    }) => {
      await page.setViewportSize(OPENING);
      tauri.data.settings.language = language;
      tauri.data.transcripts = [
        transcript("memo", {
          title: "Weekly planning notes",
          durationMs: 3_725_000,
          language: "en",
          createdAt: Math.floor(Date.now() / 1000),
        }),
      ];
      await page.goto("/library");
      const row = page.getByRole("listitem");
      const date = row.getByText(justNow);
      await expect(date).toBeVisible();
      const asItComes = await oneLineWidth(date);
      if (css) await page.addStyleTag({ content: css });
      expect(Math.sign((await oneLineWidth(date)) - asItComes)).toBe(change);
      const title = row.getByRole("link", { name: "Weekly planning notes" });
      const column = (await title.locator("xpath=../..").boundingBox())!;
      const buttons = (await row.locator(":scope > div").last().boundingBox())!;
      expect(column.x + column.width).toBeLessThanOrEqual(buttons.x);

      // Each word of the second line is in one piece and inside the row's column:
      // not split, not cut off, not under the buttons.
      for (const { word, boxes } of await words(title.locator("xpath=../following-sibling::div"))) {
        expect(boxes, word).toHaveLength(1);
        expect(boxes[0].left, word).toBeGreaterThanOrEqual(column.x);
        expect(boxes[0].right, word).toBeLessThanOrEqual(column.x + column.width);
      }
      // The date takes one line wherever a line is wide enough for it. There is no
      // room for it beside the duration, so it starts where the title does.
      if ((await oneLineWidth(date)) <= column.width) expect(await lines(date)).toBe(1);
      const [first] = await words(date);
      expect(Math.abs(first.boxes[0].left - (await title.boundingBox())!.x)).toBeLessThan(1);
      // The title has the whole column: only one longer than that is cut.
      if ((await oneLineWidth(title)) <= column.width) expect(await whole(title)).toBe(true);
    });
  }
}

// The delete question names the transcript, so its title decides how big it is.
const LONG_TITLES = [
  "Notes from the planning meeting about the next quarter ".repeat(6).slice(0, 300),
  "Donaudampfschifffahrtsgesellschaft".repeat(9).slice(0, 300),
];

for (const [window, size] of [
  ["the window as it opens", OPENING],
  ["the smallest window", SMALLEST],
] as const) {
  for (const { font, change, css } of FONTS) {
    test(`the delete question holds long titles in ${window} with ${font}`, async ({
      page,
      tauri,
    }) => {
      await page.setViewportSize(size);
      // German has the longest words around the title.
      tauri.data.settings.language = "de";
      tauri.data.transcripts = LONG_TITLES.map((title, index) =>
        transcript(`long-${index}`, { title, isDeleted: true, createdAt: 2_000 - index })
      );
      await page.goto("/library?filter=trash");
      const heading = page.getByRole("heading", { name: "Bibliothek" });
      await expect(page.getByRole("listitem")).toHaveCount(LONG_TITLES.length);
      const asItComes = await oneLineWidth(heading);
      if (css) await page.addStyleTag({ content: css });
      expect(Math.sign((await oneLineWidth(heading)) - asItComes)).toBe(change);

      for (const [index, title] of LONG_TITLES.entries()) {
        await page.getByRole("listitem").nth(index).getByTitle("Endgültig löschen").click();
        const question = page.getByRole("alertdialog");
        await expect(question).toContainText(title.slice(0, 100));

        // All of it in the window, and no word sticking out of its side.
        await expect(question).toBeInViewport({ ratio: 1 });
        const panel = (await question.boundingBox())!;
        expect(panel.width).toBeLessThanOrEqual(384);
        expect(await whole(question.locator("p"))).toBe(true);
        for (const name of ["Abbrechen", "Löschen"]) {
          const button = question.getByRole("button", { name, exact: true });
          await expect(button).toBeInViewport({ ratio: 1 });
          // Neither covered nor pushed off: a click would land on it.
          await button.click({ trial: true });
          const box = (await button.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(panel.x);
          expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width);
        }
        await question.getByRole("button", { name: "Abbrechen" }).click();
        await expect(question).toBeHidden();
      }
      expect(tauri.callsTo("permanently_delete_transcript")).toEqual([]);
    });
  }
}
