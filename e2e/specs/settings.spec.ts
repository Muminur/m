import type { Page } from "@playwright/test";
import { appError, expect, test, whisperModel } from "../fixtures/tauri";

const main = (page: Page) => page.getByRole("main");
const networkPolicy = (page: Page) => main(page).getByRole("combobox", { name: "Network Policy" });

test("shows the saved settings", async ({ page, tauri }) => {
  tauri.data.settings.network_policy = "local_only";
  tauri.data.settings.acceleration_backend = "cpu";
  tauri.data.settings.watch_folders = [
    { path: "C:/Users/test/Inbox", model_id: null, language: null, enabled: true },
  ];

  await page.goto("/settings");

  await expect(main(page).getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(networkPolicy(page)).toHaveValue("local_only");
  await expect(main(page).getByRole("radio", { name: /CPU Only/ })).toBeChecked();
  await expect(main(page).getByRole("radio", { name: /Metal/ })).toBeDisabled();
  await expect(main(page).getByTestId("watch-folder")).toContainText("C:/Users/test/Inbox");
  await expect(main(page).getByText("Current version: 1.0.2")).toBeVisible();
});

test("changing the network policy saves it", async ({ page, tauri }) => {
  await page.goto("/settings");
  await expect(networkPolicy(page)).toHaveValue("allow_all");

  await networkPolicy(page).selectOption("offline");

  await expect(page.getByText("Network policy updated for new requests")).toBeVisible();
  await expect(networkPolicy(page)).toHaveValue("offline");
  expect(tauri.callsTo("update_settings")).toEqual([{ updates: { network_policy: "offline" } }]);
});

test("adding a watch folder starts watching it and saves it", async ({ page, tauri }) => {
  tauri.on("plugin:dialog|open", () => "C:/Users/test/Inbox");
  await page.goto("/settings");
  await expect(main(page).getByText("No watch folders configured")).toBeVisible();

  await main(page).getByRole("button", { name: "Add Folder" }).click();

  await expect(main(page).getByTestId("watch-folder")).toContainText("C:/Users/test/Inbox");
  expect(tauri.callsTo("add_watch_folder")).toEqual([{ folderPath: "C:/Users/test/Inbox" }]);
  expect(tauri.callsTo("update_settings")).toEqual([
    { updates: { watch_folders: [{ path: "C:/Users/test/Inbox", enabled: true }] } },
  ]);
});

test("the sidebar theme button saves and applies the next theme", async ({ page, tauri }) => {
  await page.goto("/library");
  const theme = page.getByTitle("Theme");
  await expect(theme).toHaveText("System");

  await theme.click();
  await expect(theme).toHaveText("Light");
  await theme.click();
  await expect(theme).toHaveText("Dark");

  await expect(page.locator("html")).toHaveClass(/dark/);
  expect(tauri.callsTo("update_settings")).toEqual([
    { updates: { theme: "light" } },
    { updates: { theme: "dark" } },
  ]);
});

test("says it is up to date only after an update check that worked", async ({ page, tauri }) => {
  const offline = "Network is disabled (offline mode)";
  tauri.on("check_for_update", () => {
    throw appError("NetworkError", "Offline", offline);
  });
  await page.goto("/settings");
  const upToDate = main(page).getByText("WhisperDesk is up to date");

  // The check the app runs at start-up failed.
  await expect(main(page).getByText(offline)).toBeVisible();
  await expect(upToDate).toHaveCount(0);

  tauri.on("check_for_update", () => null);
  await main(page).getByRole("button", { name: "Check for Updates" }).click();

  await expect(upToDate).toBeVisible();
  await expect(main(page).getByText(offline)).toHaveCount(0);
});

test("a setting that cannot be saved is said once, and the old value stays", async ({
  page,
  tauri,
}) => {
  const held = "The settings file is being used by another program.";
  tauri.on("update_settings", () => {
    throw appError("StorageError", "IoError", held);
  });
  await page.goto("/settings");
  const notices = page.locator("[data-sonner-toast]");
  const theme = page.getByTitle("Theme");
  const language = main(page).getByRole("combobox", { name: "Interface language" });

  await theme.click();

  await expect(notices).toHaveText([`Your change could not be saved: ${held}`]);
  await expect(theme).toHaveText("System");

  // Trying again, with another control, does not pile up notices.
  await language.selectOption("de");
  await expect.poll(() => tauri.callsTo("update_settings").length).toBe(2);
  await expect(language).toHaveValue("en");
  await expect(notices).toHaveCount(1);
});

test("a default model that cannot be saved is said once, and the old one stays", async ({
  page,
  tauri,
}) => {
  tauri.data.models = ["Base", "Small"].map((name) =>
    whisperModel(name.toLowerCase(), name, 100, { isDownloaded: true, isDefault: name === "Base" })
  );
  let reason = "The database is locked.";
  tauri.on("set_default_model", () => {
    throw appError("StorageError", "DatabaseError", reason);
  });
  await page.goto("/settings");
  const notices = page.locator("[data-sonner-toast]");
  const base = main(page).getByRole("radio", { name: /Base/ });
  const small = main(page).getByRole("radio", { name: /Small/ });
  await expect(base).toBeChecked();

  await small.click();

  await expect(notices).toHaveText([`Your change could not be saved: ${reason}`]);
  await expect(base).toBeChecked();
  await expect(small).not.toBeChecked();

  // Trying again does not pile up notices: the one there takes the new reason.
  reason = "The disk is full.";
  await small.click();
  await expect(notices).toHaveText([`Your change could not be saved: ${reason}`]);
  await expect(base).toBeChecked();
});
