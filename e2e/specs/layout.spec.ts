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

// The longest phrase a language has for a date, beside a long duration.
for (const [language, justNow] of [
  ["en", "less than a minute ago"],
  ["de", "vor weniger als 1 Minute"],
  ["nl", "minder dan een minuut geleden"],
]) {
  test(`a library row's date stays on one line in ${language}`, async ({ page, tauri }) => {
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
    expect(await lines(date)).toBe(1);
    // The words themselves: whole, clear of the buttons, and where the date has
    // moved down, starting where the title does.
    const words = await date.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const { left, right } = range.getBoundingClientRect();
      return { left, right };
    });
    const title = row.getByRole("link", { name: "Weekly planning notes" });
    const buttons = await row.locator(":scope > div").last().boundingBox();
    expect(words.right).toBeLessThanOrEqual(buttons!.x);
    expect(Math.abs(words.left - (await title.boundingBox())!.x)).toBeLessThan(1);
    expect(await whole(title)).toBe(true);
  });
}
