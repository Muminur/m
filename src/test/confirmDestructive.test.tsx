import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { confirm } from "@tauri-apps/plugin-dialog";
import { ConfirmDialogHost } from "@/components/common/ConfirmDialog";
import { confirmDestructive } from "@/lib/confirmDestructive";
import { useConfirmStore } from "@/stores/confirmStore";

vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: vi.fn() }));

const answers = vi.fn<(confirmed: boolean) => void>();

// "Wipe" and "Keep", so that it is plain whose words the buttons carry.
const ask = (message = "Delete it for good?") =>
  confirmDestructive(message, "Delete permanently", { confirm: "Wipe", cancel: "Keep" });

/** A page with controls that ask, and one that does not. */
function Page({ rows = ["a"] }: { rows?: string[] }) {
  return (
    <>
      <button type="button">elsewhere</button>
      <ul aria-label="Rows">
        {rows.map((row) => (
          <li key={row}>
            <button type="button" onClick={() => void ask().then(answers)}>
              Delete {row}
            </button>
          </li>
        ))}
      </ul>
      <ConfirmDialogHost />
    </>
  );
}

const opener = () => screen.getByRole("button", { name: "Delete a" });
const dialog = () => screen.getByRole("alertdialog");
const button = (name: string) => within(dialog()).getByRole("button", { name });
/** What lies around the dialog's panel: a click there is a click outside. */
const outside = () => dialog().parentElement!;
const isClosed = () => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

/** Render the page and ask the question from its control. */
async function open(rows?: string[]) {
  const user = userEvent.setup();
  const view = render(<Page rows={rows} />);
  await user.click(opener());
  return { user, view };
}

describe("confirmDestructive", () => {
  let browserDialog: MockInstance<typeof window.confirm>;

  beforeEach(() => {
    answers.mockClear();
    vi.mocked(confirm).mockReset();
    browserDialog = vi.spyOn(window, "confirm").mockReturnValue(true);
  });

  // The system's dialog has the destructive button as its default.
  afterEach(() => {
    expect(confirm).not.toHaveBeenCalled();
    expect(browserDialog).not.toHaveBeenCalled();
    browserDialog.mockRestore();
  });

  it("puts the caller's words in an alert dialog of the app's own", async () => {
    await open();

    expect(dialog()).toHaveAccessibleName("Delete permanently");
    expect(dialog()).toHaveAccessibleDescription("Delete it for good?");
    expect(dialog()).toHaveAttribute("aria-modal", "true");
    expect(within(dialog()).getAllByRole("button")).toEqual([button("Keep"), button("Wipe")]);
    expect(answers).not.toHaveBeenCalled();
  });

  it("is a yes for the confirming button", async () => {
    const { user } = await open();

    await user.click(button("Wipe"));

    expect(answers).toHaveBeenCalledExactlyOnceWith(true);
    isClosed();
  });

  it.each<[string, (user: UserEvent) => Promise<void>]>([
    ["Cancel", (user) => user.click(button("Keep"))],
    ["Escape", (user) => user.keyboard("{Escape}")],
    ["a click outside", (user) => user.click(outside())],
    ["Enter right after it opened", (user) => user.keyboard("{Enter}")],
    ["Space right after it opened", (user) => user.keyboard(" ")],
  ])("is a no for %s", async (_way, answerThatWay) => {
    const { user } = await open();

    await answerThatWay(user);

    expect(answers).toHaveBeenCalledExactlyOnceWith(false);
    isClosed();
  });

  it("stays open for a click inside it", async () => {
    const { user } = await open();

    await user.click(within(dialog()).getByText("Delete it for good?"));

    expect(dialog()).toBeInTheDocument();
    expect(answers).not.toHaveBeenCalled();
  });

  // The double click that asked must not also answer.
  it("takes the second click of a double click for no answer", async () => {
    await open();

    for (const target of [outside(), button("Wipe"), button("Keep")]) {
      fireEvent.click(target, { detail: 2 });
    }

    expect(dialog()).toBeInTheDocument();
    expect(answers).not.toHaveBeenCalled();
  });

  // And the one that answers does nothing more. Its first click closes the
  // question, so the rest of that run of clicks lands on the page behind, on
  // whatever is under the pointer: another row's bin, a link, a word.
  describe("a double click that answered", () => {
    /** A control behind the question, one that would ask another. */
    const behind = () => screen.getByRole("button", { name: "Delete b" });
    /**
     * A press and release with their count, as the mouse sends them. False for
     * each whose default, such as selecting text, was called off.
     */
    const press = (detail: number, on: Element = document.body) => [
      fireEvent.mouseDown(on, { detail }),
      fireEvent.mouseUp(on, { detail }),
      fireEvent.click(on, { detail }),
      ...(detail === 2 ? [fireEvent.dblClick(on, { detail })] : []),
    ];

    it.each<[string, () => HTMLElement]>([
      ["Cancel", () => button("Keep")],
      ["the confirming button", () => button("Wipe")],
      ["the page around it", outside],
    ])("does nothing with its later clicks, after one on %s", async (_on, target) => {
      const { user } = await open(["a", "b"]);
      const control = behind();
      const heard = vi.fn((event: Event) => event.type);
      ["mousedown", "mouseup", "click", "dblclick"].forEach((type) =>
        control.addEventListener(type, heard)
      );

      await user.click(target());

      expect([...press(2, control), ...press(3, control)]).not.toContain(true);
      expect(heard).not.toHaveBeenCalled();
      isClosed();

      // A click of its own works, and nothing is held back after it.
      expect(press(1, control)).toEqual([true, true, true]);
      expect(heard.mock.results.map((call) => call.value)).toEqual([
        "mousedown",
        "mouseup",
        "click",
      ]);
      expect(dialog()).toBeInTheDocument();
      expect(press(2)).toEqual([true, true, true, true]);
    });

    // A key's click has no count, and no second one follows it.
    it.each<[string, string]>([
      ["Escape", "{Escape}"],
      ["Enter on Cancel", "{Enter}"],
      ["Space on Cancel", " "],
    ])("holds nothing back after %s", async (_way, keys) => {
      const { user } = await open(["a", "b"]);
      await user.keyboard(keys);
      isClosed();

      expect(press(2, behind())).toEqual([true, true, true, true]);
      expect(dialog()).toBeInTheDocument();
    });
  });

  // Holding Enter on the control that asked repeats it onto Cancel.
  it("is not answered by an Enter key that is being held down", async () => {
    const { user } = await open();
    // False when the key's default, pressing the focused button, is called off.
    expect(fireEvent.keyDown(button("Keep"), { key: "Enter", repeat: true })).toBe(false);

    await user.tab();

    expect(button("Wipe")).toHaveFocus();
    expect(fireEvent.keyDown(button("Wipe"), { key: "Enter", repeat: true })).toBe(false);
    expect(answers).not.toHaveBeenCalled();
  });

  it("keeps Tab and Shift+Tab inside", async () => {
    const { user } = await open();

    for (const [shift, next] of [
      [false, "Wipe"],
      [false, "Keep"],
      [true, "Wipe"],
      [true, "Keep"],
    ] as const) {
      await user.tab({ shift });
      expect(button(next)).toHaveFocus();
    }
    // A click on the words takes the focus off both buttons.
    await user.click(within(dialog()).getByText("Delete it for good?"));
    await user.tab();
    expect(button("Keep")).toHaveFocus();
  });

  it("makes the rest of the page inert while it is open", async () => {
    const { user, view } = await open();

    expect(view.container).toHaveAttribute("inert");
    expect(dialog().closest("[inert]")).toBeNull();
    await user.click(button("Keep"));
    expect(view.container).not.toHaveAttribute("inert");
  });

  it("lets no key reach the page behind it", async () => {
    const heard = vi.fn();
    window.addEventListener("keydown", heard);
    document.addEventListener("keydown", heard);
    const { user } = await open();

    await user.keyboard("f{Tab}{Escape}");
    expect(heard).not.toHaveBeenCalled();

    // Once it is closed the page hears its keys again.
    await user.keyboard("f");
    expect(heard).toHaveBeenCalled();
    window.removeEventListener("keydown", heard);
    document.removeEventListener("keydown", heard);
  });

  it("answers a second question no while one is open, and keeps the first", async () => {
    const { user } = await open();

    await act(async () => expect(await ask("And this one?")).toBe(false));

    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
    expect(dialog()).toHaveAccessibleDescription("Delete it for good?");
    expect(answers).not.toHaveBeenCalled();
    await user.click(button("Wipe"));
    expect(answers).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("asks again once the first question is answered", async () => {
    const { user } = await open();
    await user.click(button("Keep"));

    await user.click(opener());

    expect(dialog()).toBeInTheDocument();
  });

  it("is a no when nothing is there to show the question", async () => {
    await expect(ask()).resolves.toBe(false);
  });

  it("is a no when asking fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Page />);
    const set = vi.spyOn(useConfirmStore, "setState").mockImplementationOnce(() => {
      throw new Error("no store");
    });

    await expect(ask()).resolves.toBe(false);

    set.mockRestore();
    log.mockRestore();
  });

  it("is a no when what shows it goes away with the question open", async () => {
    const { view } = await open();

    await act(async () => view.unmount());

    expect(answers).toHaveBeenCalledExactlyOnceWith(false);
  });

  // After the answer the focus is back on a control that Enter presses, and the
  // key may still be down.
  describe("a key that answered and is still held down", () => {
    /**
     * One repeat of a held key, as a browser delivers it: Enter presses the
     * focused button each time unless that is called off, which jsdom does not
     * do by itself. True when nothing called it off.
     */
    function repeat(key: string) {
      const target = document.activeElement as HTMLElement;
      const wentAhead = fireEvent.keyDown(target, { key, repeat: true });
      if (wentAhead && key === "Enter" && target.tagName === "BUTTON") fireEvent.click(target);
      return wentAhead;
    }

    it.each<[string, string, boolean]>([
      ["Enter on Cancel", "Enter", false],
      ["Enter on the confirming button", "Enter", true],
      ["Escape", "Escape", false],
    ])("does nothing with its repeats after %s", async (_way, key, confirmed) => {
      const heard = vi.fn();
      const { user } = await open();
      if (confirmed) await user.tab();
      window.addEventListener("keydown", heard);

      await user.keyboard(`{${key}>}`);
      expect(answers).toHaveBeenCalledExactlyOnceWith(confirmed);

      expect([repeat(key), repeat(key)]).toEqual([false, false]);
      // Letting go of another key does not end this one.
      fireEvent.keyUp(opener(), { key: "Shift" });
      expect(repeat(key)).toBe(false);
      isClosed();
      expect(heard).not.toHaveBeenCalled();
      expect(answers).toHaveBeenCalledOnce();

      // Released and pressed again, it is a key like any other.
      await user.keyboard(`{/${key}}{Enter}`);
      expect(dialog()).toBeInTheDocument();
      window.removeEventListener("keydown", heard);
    });

    // A release that goes to another window, or is otherwise never heard.
    it.each<[string, () => void]>([
      ["the window losing the focus", () => fireEvent.blur(window)],
      ["nothing at all", () => {}],
    ])("takes a new press with no release heard, after %s", async (_after, happen) => {
      const { user } = await open();
      await user.keyboard("{Enter>}");
      expect(repeat("Enter")).toBe(false);
      happen();

      // A press of its own, not a repeat. (user-event would release the key first.)
      expect(fireEvent.keyDown(opener(), { key: "Enter" })).toBe(true);
      fireEvent.click(opener());
      expect(dialog()).toBeInTheDocument();

      // Nor are later repeats taken for those of the old press.
      await user.click(button("Keep"));
      expect(fireEvent.keyDown(opener(), { key: "Enter", repeat: true })).toBe(true);
    });

    // Down since before the question opened, and the answer given by mouse.
    it("does nothing with a key that is still down when a click answers", async () => {
      const { user } = await open();
      expect(repeat("Enter")).toBe(false);

      await user.click(button("Keep"));

      expect(repeat("Enter")).toBe(false);
      isClosed();
      fireEvent.keyUp(opener(), { key: "Enter" });
      expect(fireEvent.keyDown(opener(), { key: "Enter", repeat: true })).toBe(true);
    });

    it("leaves no listener on the window", async () => {
      const user = userEvent.setup();
      render(<Page />);
      const add = vi.spyOn(window, "addEventListener");
      const remove = vi.spyOn(window, "removeEventListener");
      const captures = (options: unknown) =>
        options === true || !!(options as AddEventListenerOptions | undefined)?.capture;
      /** The key, focus and mouse listeners added since, and not taken away again. */
      const left = () =>
        add.mock.calls
          .filter(([type]) =>
            ["keydown", "keyup", "blur", "mousedown", "mouseup", "click", "dblclick"].includes(type)
          )
          .filter(
            ([type, listener, options]) =>
              !remove.mock.calls.some(
                (call) =>
                  call[0] === type &&
                  call[1] === listener &&
                  captures(call[2]) === captures(options)
              )
          )
          .map(([type]) => type);

      await user.click(opener());
      await user.keyboard("{Enter>}");
      expect(left()).not.toEqual([]);
      await user.keyboard("{/Enter}");
      expect(left()).toEqual([]);

      await user.click(opener());
      await user.keyboard("{Escape>}");
      expect(left()).not.toEqual([]);
      fireEvent.blur(window);
      expect(left()).toEqual([]);

      // With no key down there is no release to wait for. A click that answered
      // may have more to come, until a press starts a run of its own.
      await user.keyboard("{/Escape}");
      await user.click(opener());
      await user.click(button("Keep"));
      expect(left().sort()).toEqual(["click", "dblclick", "mousedown", "mouseup"]);
      fireEvent.mouseDown(document.body, { detail: 1 });
      expect(left()).toEqual([]);

      add.mockRestore();
      remove.mockRestore();
    });
  });

  describe("focus", () => {
    it("starts on Cancel and goes back to the control that asked", async () => {
      const { user } = await open();
      expect(button("Keep")).toHaveFocus();

      await user.keyboard("{Escape}");

      expect(opener()).toHaveFocus();
    });

    // As a deleted row's button does: after the answer, not with it.
    it("moves to what is around the control when that leaves", async () => {
      const { user, view } = await open(["a", "b"]);
      await user.click(button("Wipe"));

      await act(async () => view.rerender(<Page rows={["b"]} />));

      const list = screen.getByRole("list", { name: "Rows" });
      expect(list).toHaveFocus();
      // No ring round a whole part of the page: it is no control.
      expect(list.style.outline).toBe("none");
      // Only for as long as it has the focus can it be focused at all.
      await user.tab();
      expect(screen.getByRole("button", { name: "Delete b" })).toHaveFocus();
      expect(list).not.toHaveAttribute("tabindex");
      expect(list.style.outline).toBe("");
    });

    it("moves there too when the control left while the question was open", async () => {
      const { user, view } = await open(["a", "b"]);
      await act(async () => view.rerender(<Page rows={["b"]} />));

      await user.click(button("Keep"));

      expect(screen.getByRole("list", { name: "Rows" })).toHaveFocus();
    });

    it("stays where the user has put it since", async () => {
      const { user, view } = await open(["a", "b"]);
      await user.click(button("Keep"));
      await user.click(screen.getByRole("button", { name: "elsewhere" }));

      await act(async () => view.rerender(<Page rows={["b"]} />));

      expect(screen.getByRole("button", { name: "elsewhere" })).toHaveFocus();
    });

    // A press on something that takes no focus is turning to it all the same.
    it("is left alone after a press on a part of the page that takes none", async () => {
      const { user, view } = await open(["a", "b"]);
      await user.click(button("Keep"));
      await user.click(screen.getByRole("list", { name: "Rows" }));

      await act(async () => view.rerender(<Page rows={["b"]} />));

      expect(document.body).toHaveFocus();
    });

    // The second press of a double click that answered is not the user turning
    // to anything: it is no press at all, as far as the page knows.
    it("moves on as before after the rest of a double click", async () => {
      const { user, view } = await open(["a", "b"]);
      await user.click(button("Wipe"));
      const behind = screen.getByRole("button", { name: "Delete b" });
      fireEvent.pointerDown(behind);
      fireEvent.mouseDown(behind, { detail: 2 });

      await act(async () => view.rerender(<Page rows={["b"]} />));

      expect(screen.getByRole("list", { name: "Rows" })).toHaveFocus();
    });
  });
});
