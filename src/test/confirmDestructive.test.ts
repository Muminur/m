import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirm } from "@tauri-apps/plugin-dialog";
import { confirmDestructive } from "@/lib/confirmDestructive";

vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: vi.fn() }));

const ask = () => confirmDestructive("Delete it?", "Delete", { confirm: "Wipe", cancel: "Keep" });

describe("confirmDestructive", () => {
  beforeEach(() => vi.mocked(confirm).mockReset());

  afterEach(() => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    vi.restoreAllMocks();
  });

  describe("in the app", () => {
    beforeEach(() => Object.assign(window, { __TAURI_INTERNALS__: {} }));

    it("asks the dialog plugin, with the title, a warning and its own buttons", async () => {
      vi.mocked(confirm).mockResolvedValue(true);

      await expect(ask()).resolves.toBe(true);

      expect(confirm).toHaveBeenCalledExactlyOnceWith("Delete it?", {
        title: "Delete",
        kind: "warning",
        okLabel: "Wipe",
        cancelLabel: "Keep",
      });
    });

    it("is a no when the answer is no", async () => {
      vi.mocked(confirm).mockResolvedValue(false);

      await expect(ask()).resolves.toBe(false);
    });

    it("is a no when the dialog cannot be shown", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(confirm).mockRejectedValue("dialog.confirm not allowed");

      await expect(ask()).resolves.toBe(false);
    });
  });

  describe("in a plain browser", () => {
    it.each([true, false])("returns the answer of the browser's own dialog: %s", async (answer) => {
      const browserDialog = vi.spyOn(window, "confirm").mockReturnValue(answer);

      await expect(ask()).resolves.toBe(answer);

      expect(browserDialog).toHaveBeenCalledExactlyOnceWith("Delete it?");
      expect(confirm).not.toHaveBeenCalled();
    });
  });
});
