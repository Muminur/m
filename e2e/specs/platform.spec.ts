// A build without the speech engine, the translation engine and secure storage
// (Windows and Linux) says so and offers none of them.
import type { Locator, Page } from "@playwright/test";
import {
  asFloatingWindow,
  expect,
  readyModel,
  segments,
  test,
  transcript,
} from "../fixtures/tauri";

const NO_TRANSCRIPTION = "Transcription is not available on Windows in this version.";
const NO_TRANSLATION = "Offline translation is not available on Windows in this version.";
const NO_KEYS = "Saving keys is not available on Windows in this version.";

test.beforeEach(({ tauri }) => {
  tauri.on("get_platform_support", () => ({
    os: "windows",
    transcription: false,
    translation: false,
    secureStorage: false,
  }));
});

const main = (page: Page) => page.getByRole("main");

/** Disabled, with the reason available to assistive technology. */
async function expectRuledOut(control: Locator, reason: string) {
  await expect(control).toBeDisabled();
  await expect(control).toHaveAccessibleDescription(reason);
}

test("Models says why and offers no download", async ({ page }) => {
  await page.goto("/models");

  await expect(main(page).getByRole("status")).toHaveText(NO_TRANSCRIPTION);
  const downloads = main(page).getByRole("button", { name: "Download" });
  await expect(downloads).toHaveCount(3);
  for (const download of await downloads.all()) await expectRuledOut(download, NO_TRANSCRIPTION);
});

test("Transcribe says why, takes no file and invites no download", async ({ page, tauri }) => {
  tauri.data.models = [readyModel()];
  await page.goto("/transcribe");

  await expect(main(page).getByRole("status")).toHaveText(NO_TRANSCRIPTION);
  const dropArea = main(page).getByRole("button", { name: /Drop audio file/ });
  await expectRuledOut(dropArea, NO_TRANSCRIPTION);
  await dropArea.click({ force: true });
  await dropArea.press("Enter");
  expect(tauri.callsTo("plugin:dialog|open")).toEqual([]);
  await expectRuledOut(
    main(page).getByRole("button", { name: "Transcribe", exact: true }),
    NO_TRANSCRIPTION
  );

  // The tools are missing here, and installing them would not help.
  await expect(main(page).getByPlaceholder(/youtube\.com/)).toBeDisabled();
  await expect(main(page).getByText(/yt-dlp|brew/)).toHaveCount(0);
});

test("Transcribe offers no YouTube import, although the tools are there", async ({
  page,
  tauri,
}) => {
  tauri.on("check_youtube_import_status", () => ({
    available: true,
    ytDlp: { status: "available" },
    ffmpegAvailable: true,
  }));
  await page.goto("/transcribe");

  await expect(main(page).getByRole("status")).toHaveText(NO_TRANSCRIPTION);
  await expectRuledOut(main(page).getByPlaceholder(/youtube\.com/), NO_TRANSCRIPTION);
  const start = main(page).getByRole("button", { name: "Import" });
  await expectRuledOut(start, NO_TRANSCRIPTION);
  await start.click({ force: true });
  expect(tauri.callsTo("import_youtube")).toEqual([]);
});

test("a fresh install is not invited to download a model", async ({ page }) => {
  await page.goto("/transcribe");

  await expect(main(page).getByRole("status")).toHaveText(NO_TRANSCRIPTION);
  await expect(main(page).getByText("Download a model")).toHaveCount(0);
});

test("the transcript page offers neither transcription nor translation", async ({
  page,
  tauri,
}) => {
  tauri.data.transcripts = [
    transcript("untranscribed", { title: "New audio", audioPath: "C:/audio/new.wav" }),
    transcript("old", { title: "Old notes", audioPath: "C:/audio/old.wav" }),
  ];
  tauri.data.segments = { old: segments("old", "Good morning.") };
  await page.goto("/library/untranscribed");

  await expectRuledOut(
    main(page).getByRole("button", { name: "Transcribe", exact: true }),
    NO_TRANSCRIPTION
  );
  await expect(main(page).getByText(NO_TRANSCRIPTION)).toBeVisible();

  await page.getByRole("link", { name: "Old notes" }).click();
  await main(page).getByRole("button", { name: "Translated" }).click();

  await expect(main(page).getByRole("status")).toHaveText(NO_TRANSLATION);
  await expectRuledOut(
    main(page).getByRole("button", { name: "Translate", exact: true }),
    NO_TRANSLATION
  );
  await expectRuledOut(main(page).getByRole("combobox"), NO_TRANSLATION);
});

test("recording works, and the audio is kept without a transcription", async ({ page, tauri }) => {
  await page.goto("/recording");

  await main(page).getByRole("button", { name: "Start Recording" }).click();
  await expect(main(page).getByText("Recording...")).toBeVisible();
  await main(page).getByRole("button", { name: "Stop", exact: true }).click();

  await expect(page).toHaveURL(/\/library\/transcript-rec-1$/);
  await expect(main(page).getByRole("heading", { name: "Recording 1" })).toBeVisible();
  await expect(
    page.getByText(
      "The audio was saved. Transcription is not available on Windows in this version."
    )
  ).toBeVisible();
  expect(tauri.callsTo("transcribe_file")).toEqual([]);
});

test("a file in a watched folder is left alone and said so once", async ({ page, tauri }) => {
  await page.goto("/library");

  for (const name of ["one.wav", "two.wav"]) {
    await tauri.emit("watch:file-detected", {
      folderPath: "C:/Users/test/Inbox",
      filePath: `C:/Users/test/Inbox/${name}`,
      fileName: name,
      status: "detected",
    });
  }

  await expect(
    page.getByText(
      "one.wav was not transcribed. Watch folders cannot transcribe on Windows in this version."
    )
  ).toBeVisible();
  await expect(page.getByText(/two\.wav/)).toHaveCount(0);
  expect(tauri.callsTo("transcribe_file")).toEqual([]);
});

test("the library still works", async ({ page, tauri }) => {
  tauri.data.transcripts = [
    transcript("meeting", { title: "Team meeting", audioPath: "C:/audio/meeting.wav" }),
  ];
  tauri.data.segments = { meeting: segments("meeting", "Good morning.") };
  await page.goto("/library");

  await page.getByRole("button", { name: "Star Team meeting" }).click();
  await expect(page.getByRole("button", { name: "Unstar Team meeting" })).toBeVisible();
  await page.getByRole("link", { name: "Team meeting" }).click();
  // The audio plays and the text can be edited.
  await expect(main(page).getByText("0:00 / 0:02")).toBeVisible();
  await main(page).getByRole("button", { name: "Edit segment at 0:00" }).click();
  const field = main(page).getByRole("textbox", { name: "Edit segment text" });
  await field.fill("Good evening.");
  await field.press("Enter");

  await expect(main(page).locator("[data-segment-id]")).toContainText(["Good evening."]);
  expect(tauri.callsTo("update_segment")).toContainEqual({
    segmentId: "meeting-s0",
    text: "Good evening.",
  });
});

test("an empty library invites a recording, not a file", async ({ page }) => {
  await page.goto("/library");

  await expect(page.getByText("Start a recording", { exact: true })).toBeVisible();
  await expect(page.getByText(/Drop an audio file/)).toHaveCount(0);
});

test("Settings disables keys, translation and watch folders, and still saves", async ({
  page,
  tauri,
}) => {
  const noWatching = "Watch folders cannot transcribe on Windows in this version.";
  tauri.data.settings.watch_folders = [
    { path: "C:/Users/test/Inbox", enabled: true, model_id: null, language: null },
  ];
  await page.goto("/settings");

  await expect(main(page).getByRole("status")).toHaveText([
    NO_TRANSCRIPTION,
    NO_KEYS,
    NO_TRANSLATION,
    noWatching,
  ]);
  // One notice about transcription, for the default model and the acceleration.
  for (const name of [/^Auto Use/, /^CPU Only/]) {
    await expectRuledOut(main(page).getByRole("radio", { name }), NO_TRANSCRIPTION);
  }
  await expect(main(page).getByText("No models downloaded yet.")).toHaveCount(0);
  for (const name of ["Language for C:/Users/test/Inbox", "Model for C:/Users/test/Inbox"]) {
    await expectRuledOut(main(page).getByRole("combobox", { name }), noWatching);
  }
  // What is being watched can still be switched off or taken away.
  await expect(main(page).getByRole("button", { name: "Disable" })).toBeEnabled();
  await expect(main(page).getByRole("button", { name: "Remove" })).toBeEnabled();
  const keys = main(page).locator('input[type="password"]');
  await expect(keys).toHaveCount(5);
  for (const key of await keys.all()) await expectRuledOut(key, NO_KEYS);
  for (const save of await main(page).getByRole("button", { name: "Save" }).all()) {
    await expectRuledOut(save, NO_KEYS);
  }
  await expectRuledOut(main(page).getByRole("button", { name: "Download" }), NO_TRANSLATION);
  await expectRuledOut(
    main(page).getByRole("checkbox", { name: "Auto-translate after transcription" }),
    NO_TRANSLATION
  );
  await expectRuledOut(main(page).getByRole("button", { name: "Add Folder" }), noWatching);
  await expect(main(page).getByRole("link", { name: /Open Models/ })).toHaveCount(0);

  const policy = main(page).getByRole("combobox", { name: "Network Policy" });
  await policy.selectOption("offline");
  await expect(page.getByText("Network policy updated for new requests")).toBeVisible();
  expect(tauri.callsTo("update_settings")).toEqual([{ updates: { network_policy: "offline" } }]);
  expect(tauri.callsTo("set_api_key")).toEqual([]);
  expect(tauri.callsTo("check_api_key_set")).toEqual([]);
});

test("Integrations invites no key and disables every secret", async ({ page }) => {
  await page.goto("/integrations");

  await expect(main(page).getByRole("status")).toHaveText(NO_KEYS);
  await expect(main(page).getByText(/You can save keys/)).toHaveCount(0);

  await main(page).getByRole("button", { name: "Open Integration Setup" }).click();
  const dialog = page.getByRole("dialog");
  for (const [tab, actions] of [
    ["Notion", ["Save Key"]],
    ["Webhook", ["Save Secret"]],
    ["DeepL", ["Save Key", "Test Translation"]],
  ] as const) {
    await dialog.getByRole("button", { name: tab, exact: true }).click();
    await expect(dialog.getByRole("status")).toHaveText(NO_KEYS);
    // Every field and every action, the database ID and the address included.
    for (const field of await dialog.locator("input, select").all()) {
      await expectRuledOut(field, NO_KEYS);
    }
    for (const action of actions) {
      await expectRuledOut(dialog.getByRole("button", { name: action }), NO_KEYS);
    }
  }
});

for (const [path, line] of [
  ["/batch", "Batch transcription is not available in this version."],
  ["/captions", "Live captions are not available in this version."],
]) {
  test(`${path} says once that it is missing and sends nobody on`, async ({ page }) => {
    await page.goto(path);

    // The line the page has everywhere; one about Windows would add nothing.
    await expect(main(page).getByText(/not available/)).toHaveText([line]);
    await expect(main(page).getByText(/Transcribe File/)).toHaveCount(0);
    await expect(main(page).getByRole("link")).toHaveCount(0);
  });
}

test("the floating recorder does not promise a transcription", async ({ page, tauri }) => {
  await asFloatingWindow(page);
  await page.goto("/");

  await page.getByRole("button", { name: "Start recording" }).click();
  await page.getByRole("button", { name: "Stop recording", exact: true }).click();

  await expect(page.getByText("Ready")).toBeVisible();
  expect(tauri.callsTo("float_stop_recording")).toEqual([{}]);
});
