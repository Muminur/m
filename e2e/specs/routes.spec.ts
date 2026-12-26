// Boot, every route and the floating recorder window: none of them may log an
// error, throw, or fail a request to the dev server.
import type { Page } from "@playwright/test";
import {
  asFloatingWindow,
  expect,
  readyModel,
  segments,
  test,
  transcript,
  type TauriStub,
} from "../fixtures/tauri";

/** Collects everything that must not happen on any screen. */
function collectFailures(page: Page, origin: string) {
  const failures: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") failures.push(`console.error: ${message.text()}`);
  });
  page.on("pageerror", (error) => failures.push(`uncaught: ${error.message}`));
  page.on("requestfailed", (request) => {
    if (request.url().startsWith(origin)) {
      failures.push(`request failed: ${request.url()} ${request.failure()?.errorText}`);
    }
  });
  page.on("response", (response) => {
    if (response.url().startsWith(origin) && response.status() >= 400) {
      failures.push(`HTTP ${response.status()}: ${response.url()}`);
    }
  });
  return failures;
}

/** One row for each list view, and a model, so that no page is merely empty. */
function seed(tauri: TauriStub) {
  tauri.data.models = [readyModel()];
  tauri.data.transcripts = [
    transcript("meeting", { title: "Team meeting", audioPath: "C:/audio/meeting.wav" }),
    transcript("interview", { title: "Interview", isStarred: true }),
    transcript("memo", { title: "Old memo", isDeleted: true }),
  ];
  tauri.data.segments = { meeting: segments("meeting", "Good morning.", "Let us begin.") };
}

const main = (page: Page) => page.getByRole("main");
const heading = (page: Page, name: string) => main(page).getByRole("heading", { level: 1, name });
const navLink = (page: Page, name: string) =>
  page.locator("aside").getByRole("link", { name, exact: true });
const row = (page: Page, title: string) => page.getByRole("link", { name: title, exact: true });

/** Each route with something that appears only once it has loaded. */
const ROUTES: [path: string, loaded: (page: Page) => ReturnType<Page["locator"]>][] = [
  ["/library", (page) => row(page, "Team meeting")],
  ["/library?filter=starred", (page) => row(page, "Interview")],
  ["/library?filter=trash", (page) => page.getByText("Old memo")],
  // The duration shows that the audio was fetched and decoded.
  ["/library/meeting", (page) => main(page).getByText("0:00 / 0:02")],
  ["/recording", (page) => main(page).getByRole("combobox").filter({ hasText: "Microphone" })],
  ["/models", (page) => main(page).getByText("Base (English)")],
  ["/transcribe", (page) => main(page).getByText(/YouTube import requires/)],
  ["/batch", (page) => main(page).getByText("No batch jobs yet.")],
  ["/ai", (page) => heading(page, "AI Assistant")],
  ["/captions", (page) => heading(page, "Captions")],
  ["/integrations", (page) => heading(page, "Integrations")],
  ["/settings", (page) => main(page).getByText("Current version: 1.0.2")],
  ["/no-such-page", (page) => main(page).getByText("Page not found")],
];

test.describe("loads cleanly", () => {
  for (const [path, loaded] of ROUTES) {
    test(path, async ({ page, tauri, baseURL }) => {
      const failures = collectFailures(page, baseURL!);
      seed(tauri);

      await page.goto(path);
      await expect(loaded(page)).toBeVisible();
      // Late failures: lazy chunks, listeners and replies still in flight.
      await page.waitForLoadState("networkidle");

      expect(failures).toEqual([]);
    });
  }

  test("floating recorder window", async ({ page, tauri, baseURL }) => {
    const failures = collectFailures(page, baseURL!);
    await asFloatingWindow(page);

    await page.goto("/");
    await expect(page.getByRole("button", { name: "Start recording" })).toBeVisible();
    await expect(page.locator("aside")).toHaveCount(0);
    await expect.poll(() => tauri.callsTo("float_ready")).toContainEqual({ isFloat: true });
    await page.waitForLoadState("networkidle");

    expect(failures).toEqual([]);
  });
});

test("boots into the empty library", async ({ page, tauri }) => {
  await page.goto("/");

  await expect(page).toHaveURL(/\/library$/);
  await expect(page.getByText("No transcripts yet")).toBeVisible();
  await expect(main(page).getByText("Select a transcript to view")).toBeVisible();
  await expect(navLink(page, "Library")).toBeVisible();
  expect(tauri.callsTo("get_settings")).not.toEqual([]);
});

test("boots in the saved language", async ({ page, tauri }) => {
  tauri.data.settings.language = "nl";

  await page.goto("/");

  await expect(page.getByText("Nog geen transcripties")).toBeVisible();
  await expect(navLink(page, "Instellingen")).toBeVisible();
});

test("the sidebar reaches every page", async ({ page, tauri, baseURL }) => {
  const failures = collectFailures(page, baseURL!);
  seed(tauri);
  await page.goto("/library");

  for (const [link, path, title] of [
    ["Recording", "/recording", "Recording"],
    ["Transcribe File", "/transcribe", "Transcribe"],
    ["Models", "/models", "Models"],
    ["Batch Jobs", "/batch", "Batch Transcription"],
    ["AI Assistant", "/ai", "AI Assistant"],
    ["Captions", "/captions", "Captions"],
    ["Integrations", "/integrations", "Integrations"],
    ["Settings", "/settings", "Settings"],
  ]) {
    await navLink(page, link).click();
    await expect(page).toHaveURL(`${baseURL}${path}`);
    await expect(heading(page, title)).toBeVisible();
  }

  await navLink(page, "Starred").click();
  await expect(row(page, "Interview")).toBeVisible();
  await expect(row(page, "Team meeting")).toHaveCount(0);
  await navLink(page, "Trash").click();
  await expect(page.getByRole("button", { name: "Restore Old memo" })).toBeVisible();
  await navLink(page, "Library").click();
  await expect(row(page, "Team meeting")).toBeVisible();

  expect(failures).toEqual([]);
});

test("an unknown address offers the way back", async ({ page }) => {
  await page.goto("/no-such-page");
  await expect(main(page).getByText("404")).toBeVisible();

  await main(page).getByRole("link", { name: "Back to Library" }).click();

  await expect(page).toHaveURL(/\/library$/);
});
