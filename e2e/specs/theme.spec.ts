// The app's theme setting decides how things look, also when the system
// disagrees: dark: styles and toasts alike.
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/tauri";

// "Configured" is text-green-700 dark:text-green-400: the palette's lightness.
const GREEN_700 = /^oklch\(0\.527 /;
const GREEN_400 = /^oklch\(0\.792 /;

const toaster = (page: Page) => page.locator("[data-sonner-toaster]");
const configured = (page: Page) => page.getByRole("main").getByText("Configured").first();

/** Open Settings with a saved theme and provoke a toast. */
async function openSettings(page: Page) {
  await page.goto("/settings");
  await page.getByRole("combobox", { name: "Network Policy" }).selectOption("offline");
  await expect(page.getByText("Network policy updated for new requests")).toBeVisible();
}

test.beforeEach(({ tauri }) => {
  tauri.on("check_api_key_set", () => true);
});

for (const [theme, system, shown] of [
  ["dark", "light", "dark"],
  ["light", "dark", "light"],
] as const) {
  test(`the ${theme} theme holds on a ${system} system`, async ({ page, tauri }) => {
    tauri.data.settings.theme = theme;
    await page.emulateMedia({ colorScheme: system });

    await openSettings(page);

    await expect(toaster(page)).toHaveAttribute("data-theme", shown);
    await expect(configured(page)).toHaveCSS("color", shown === "dark" ? GREEN_400 : GREEN_700);
  });
}

test("the system theme follows the system, also when it changes", async ({ page, tauri }) => {
  tauri.data.settings.theme = "system";
  await page.emulateMedia({ colorScheme: "dark" });

  await openSettings(page);

  await expect(toaster(page)).toHaveAttribute("data-theme", "dark");
  await expect(configured(page)).toHaveCSS("color", GREEN_400);

  await page.emulateMedia({ colorScheme: "light" });

  await expect(toaster(page)).toHaveAttribute("data-theme", "light");
  await expect(configured(page)).toHaveCSS("color", GREEN_700);
});
