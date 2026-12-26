// The app's theme setting decides how things look, also when the system
// disagrees: dark: styles and toasts alike.
import type { Locator, Page } from "@playwright/test";
import { expect, test, TauriError } from "../fixtures/tauri";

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

/** The contrast of an element's text on its own background, as the browser draws it. */
const contrast = (target: Locator) =>
  target.evaluate((element) => {
    const luminance = (colour: string) => {
      const [r, g, b] = colour
        .match(/[\d.]+/g)!
        .slice(0, 3)
        .map((channel) => Number(channel) / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const style = getComputedStyle(element);
    const [high, low] = [luminance(style.color), luminance(style.backgroundColor)].sort(
      (a, b) => b - a
    );
    return (high + 0.05) / (low + 0.05);
  });

// sonner brings its own stylesheet: only a browser shows whose colours win.
for (const theme of ["light", "dark"] as const) {
  test(`every kind of toast can be read in the ${theme} theme`, async ({ page, tauri }) => {
    tauri.data.settings.theme = theme;
    await page.goto("/settings");
    const detect = page.getByRole("button", { name: "Detect" });
    const toast = (kind: string) => page.locator(`[data-sonner-toast][data-type="${kind}"]`);

    await detect.click(); // no models found
    await expect(toast("info")).toBeVisible();
    tauri.on("list_ollama_models", () => ["llama3"]);
    await detect.click();
    await expect(toast("success")).toBeVisible();
    tauri.on("list_ollama_models", () => {
      throw new TauriError("unreachable");
    });
    await detect.click();
    await expect(toast("error")).toBeVisible();
    await tauri.emit("translation:model-missing", {});
    await expect(toast("warning")).toBeVisible();

    for (const kind of ["success", "info", "warning", "error"]) {
      expect(await contrast(toast(kind)), kind).toBeGreaterThanOrEqual(4.5);
    }
  });
}

test("the toasts' region is named in the app's language", async ({ page, tauri }) => {
  tauri.data.settings.language = "de";
  await page.goto("/library");

  // "alt+T" is the key that moves to it.
  await expect(page.getByRole("region", { name: "Benachrichtigungen alt+T" })).toBeAttached();
});
