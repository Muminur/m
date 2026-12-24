// Features that have a page but do not work yet must say so, and not offer them.
import { expect, test } from "../fixtures/tauri";

const PAGES = [
  {
    path: "/batch",
    notice: "Batch transcription is not available in this version.",
    link: "Open transcribe page",
    target: /\/transcribe$/,
  },
  {
    path: "/ai",
    notice: "Summaries and prompts are not available in this version.",
    link: "Open Library",
    target: /\/library$/,
  },
];

for (const { path, notice, link, target } of PAGES) {
  test(`${path} says it is not available and leads elsewhere`, async ({ page }) => {
    await page.goto(path);
    const main = page.getByRole("main");
    await expect(main.getByText(notice)).toBeVisible();

    await main.getByRole("link", { name: link }).click();

    await expect(page).toHaveURL(target);
  });
}

test("/captions says it is not available and has no start control", async ({ page }) => {
  await page.goto("/captions");
  const main = page.getByRole("main");

  await expect(main.getByText("Live captions are not available in this version.")).toBeVisible();
  await expect(main.getByRole("button")).toHaveCount(0);
});

test("integrations say that nothing can be sent yet", async ({ page }) => {
  await page.goto("/integrations");
  const main = page.getByRole("main");
  await expect(main.getByText(/Sending a transcript .* is not available/)).toBeVisible();

  await main.getByRole("button", { name: "Open Integration Setup" }).click();

  const dialog = page.getByRole("dialog");
  for (const [tab, action] of [
    ["Notion", "Test Connection (not available in this version)"],
    ["Obsidian", "Test Export (not available in this version)"],
    ["Webhook", "Test Webhook (not available in this version)"],
  ]) {
    await dialog.getByRole("button", { name: tab, exact: true }).click();
    await expect(dialog.getByRole("button", { name: action })).toBeDisabled();
  }
});
