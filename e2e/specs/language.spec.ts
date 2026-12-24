// A language picked in Settings reaches the pages and the floating recorder,
// which is a second window with a translator of its own.
import { asFloatingWindow, expect, test, TauriStub } from "../fixtures/tauri";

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
