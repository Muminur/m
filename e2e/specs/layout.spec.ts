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
