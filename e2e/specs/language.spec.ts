// A language picked in Settings reaches the pages and the floating recorder,
// which is a second window with a translator of its own.
import type { Page } from "@playwright/test";
import { asFloatingWindow, expect, test, TauriStub } from "../fixtures/tauri";

const ANNOUNCEMENT = "app:language-changed";

/** A webview that is not told when another one changes what is stored. */
const deafToStorage = (page: Page) =>
  page.addInitScript(() =>
    window.addEventListener("storage", (event) => event.stopImmediatePropagation())
  );

const chooseGerman = async (page: Page) => {
  await page.goto("/settings");
  await page.getByRole("combobox", { name: "Interface language" }).selectOption("de");
};

/** The languages a page's app has told the other windows about. */
const announced = async (stub: TauriStub) =>
  (await stub.emitted()).map(({ event, payload }) => {
    expect(event).toBe(ANNOUNCEMENT);
    return (payload as { language: string }).language;
  });

test("German chosen in Settings reaches the pages and the floating recorder", async ({
  context,
  page,
}) => {
  // The float window is opened with the app, before any language is picked.
  const float = await context.newPage();
  const floatBackend = new TauriStub(float);
  await floatBackend.install();
  await asFloatingWindow(float);
  await float.goto("/");
  await expect(float.getByText("Ready")).toBeVisible();

  await page.goto("/settings");
  await page.getByRole("combobox", { name: "Interface language" }).selectOption("de");

  await expect(float.getByText("Bereit")).toBeVisible();
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Beschleunigungs-Backend" })).toBeVisible();

  for (const [link, shown] of [
    ["Modelle", "Whisper-Modelle für die Transkription herunterladen und verwalten"],
    ["Datei transkribieren", "Audiodatei hierher ziehen oder zum Auswählen klicken"],
    ["Aufnahme", "Ton vom Mikrofon oder vom System aufnehmen"],
  ]) {
    await page.locator("aside").getByRole("link", { name: link, exact: true }).click();
    await expect(main.getByText(shown)).toBeVisible();
  }

  expect(floatBackend.problems).toEqual([]);
});

test("German reaches a floating recorder that gets no storage events", async ({
  context,
  page,
  tauri,
}) => {
  const float = await context.newPage();
  const floatBackend = new TauriStub(float);
  await floatBackend.install();
  await asFloatingWindow(float);
  await deafToStorage(float);
  await float.goto("/");
  await expect(float.getByText("Ready")).toBeVisible();

  await chooseGerman(page);

  await expect(float.getByText("Bereit")).toBeVisible();
  // Said once, by the window where it changed, and not answered.
  expect((await announced(tauri)).filter((language) => language === "de")).toEqual(["de"]);
  expect(await announced(floatBackend)).toEqual([]);
  expect(floatBackend.problems).toEqual([]);
});

test("German also reaches a main window that gets no storage events", async ({
  context,
  page,
  tauri,
}) => {
  const other = await context.newPage();
  const otherBackend = new TauriStub(other);
  await otherBackend.install();
  await deafToStorage(other);
  await other.goto("/models");
  await expect(
    other.getByText("Download and manage Whisper models for transcription")
  ).toBeVisible();

  await chooseGerman(page);

  await expect(
    other.getByText("Whisper-Modelle für die Transkription herunterladen und verwalten")
  ).toBeVisible();
  expect((await announced(tauri)).filter((language) => language === "de")).toEqual(["de"]);
  expect(await announced(otherBackend)).not.toContain("de");
  expect(otherBackend.problems).toEqual([]);
});
