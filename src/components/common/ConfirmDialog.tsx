import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useConfirmStore, type Question } from "@/stores/confirmStore";

/**
 * Shows the questions `confirmDestructive` puts. Mounted once, in the main
 * window's shell.
 */
export function ConfirmDialogHost() {
  const question = useConfirmStore((s) => s.question);

  useEffect(() => {
    useConfirmStore.setState({ hosted: true });
    return () => {
      // A question nobody can see any more is answered no.
      useConfirmStore.getState().question?.answer(false);
      useConfirmStore.setState({ hosted: false });
    };
  }, []);

  return question && createPortal(<ConfirmDialog question={question} />, document.body);
}

/**
 * A plain element rather than <dialog>. Tab would have to be handled here all
 * the same (a modal <dialog> lets it leave the page, and WebKit need not Tab to
 * buttons at all), and jsdom cannot open one, so it could not be tested.
 */
function ConfirmDialog({ question }: { question: Question }) {
  const { title, message, labels, opener, answer } = question;
  const overlayRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const messageId = useId();

  useLayoutEffect(() => {
    const returnFocus = rememberFocus(opener);
    // The rest of the page cannot be clicked, focused or read while this is up.
    const behind = Array.from(document.body.children).filter(
      (element) => element !== overlayRef.current && !element.hasAttribute("inert")
    );
    behind.forEach((element) => element.setAttribute("inert", ""));
    cancelRef.current?.focus();

    // The key that went down last and has not come up, as far as is heard here.
    let keyDown: string | null = null;
    const handleRelease = (event: KeyboardEvent) => {
      if (event.key === keyDown) keyDown = null;
    };
    const forgetKey = () => {
      keyDown = null;
    };
    // Keys stop here, so that no shortcut of the page behind acts on one.
    const handleKey = (event: KeyboardEvent) => {
      keyDown = event.key;
      event.stopPropagation();
      if (event.key === "Enter" && event.repeat) {
        // Held down since before it opened, or held on a button: not a press of one.
        event.preventDefault();
      } else if (event.key === "Escape") {
        event.preventDefault();
        answer(false);
      } else if (event.key === "Tab") {
        event.preventDefault();
        // With two buttons, forwards and backwards both lead to the other one.
        (document.activeElement === cancelRef.current ? confirmRef : cancelRef).current?.focus();
      }
    };
    window.addEventListener("keydown", handleKey, true);
    window.addEventListener("keyup", handleRelease, true);
    window.addEventListener("blur", forgetKey);

    return () => {
      window.removeEventListener("keydown", handleKey, true);
      window.removeEventListener("keyup", handleRelease, true);
      window.removeEventListener("blur", forgetKey);
      behind.forEach((element) => element.removeAttribute("inert"));
      returnFocus();
      // Still down, a key would now repeat onto the page, and onto that control.
      if (keyDown !== null) ignoreRepeats(keyDown);
    };
  }, [opener, answer]);

  const answerByClick = (confirmed: boolean, { detail }: { detail: number }) => {
    // The click a key makes has no count, and no second one to follow it.
    if (detail > 0) ignoreRestOfClickRun();
    answer(confirmed);
  };

  return (
    <div
      ref={overlayRef}
      className="fixed inset-0 z-50 flex select-none items-center justify-center bg-black/50"
      onClickCapture={(event) => {
        // The second click of the double click that asked lands somewhere on this
        // dialog, maybe on a button. It is no answer.
        if (event.detail > 1) event.stopPropagation();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) answerByClick(false, event);
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={messageId}
        className="w-96 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-background p-5 shadow-lg"
      >
        <h2 id={titleId} className="text-base font-semibold">
          {title}
        </h2>
        {/* It can name a transcript, whose title may be one long word. */}
        <p id={messageId} className="mt-2 text-sm text-muted-foreground wrap-anywhere">
          {message}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={(event) => answerByClick(false, event)}
            className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {labels.cancel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            onClick={(event) => answerByClick(true, event)}
            className="rounded-md bg-destructive px-3 py-1.5 text-sm font-medium text-destructive-foreground hover:bg-red-700 dark:hover:bg-red-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {labels.confirm}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Call when the dialog closes with `key` still down, as it is when it answered.
 * Until it is let go its repeats do nothing: they press no control and reach no
 * shortcut. Only repeats are held back, so a new press works even when the
 * release was never heard. The window losing the focus, where a release goes
 * unheard, ends the guard too.
 */
function ignoreRepeats(key: string) {
  const stop = () => {
    window.removeEventListener("keydown", handleKey, true);
    window.removeEventListener("keyup", handleRelease, true);
    window.removeEventListener("blur", stop);
  };
  const handleKey = (event: KeyboardEvent) => {
    if (event.key !== key) return;
    if (!event.repeat) return stop();
    event.preventDefault();
    event.stopPropagation();
  };
  const handleRelease = (event: KeyboardEvent) => {
    if (event.key === key) stop();
  };
  window.addEventListener("keydown", handleKey, true);
  window.addEventListener("keyup", handleRelease, true);
  window.addEventListener("blur", stop);
}

/** What the mouse sends with the count of the run of clicks it belongs to. */
const COUNTED_EVENTS = ["mousedown", "mouseup", "click", "dblclick"] as const;

/**
 * Call when a click answers. It may be the first of a double click, and the rest
 * of that run lands on the page behind, on whatever is under the pointer: another
 * row's bin, a link, a word. Until a press that starts a run of its own, the
 * page hears none of it and none of it does what it would by default: no control
 * is worked, no link followed, nothing selected and the focus is not moved.
 */
function ignoreRestOfClickRun() {
  const handle = (event: MouseEvent) => {
    // The count of clicks in this run of them: 1 starts a new run.
    if (event.detail > 1) {
      event.preventDefault();
      event.stopPropagation();
    } else if (event.type === "mousedown") {
      COUNTED_EVENTS.forEach((type) => window.removeEventListener(type, handle, true));
    }
  };
  COUNTED_EVENTS.forEach((type) => window.addEventListener(type, handle, true));
}

/**
 * Call when the dialog opens. The function returned, called when it closes,
 * gives the focus back to `opener`. If that control leaves the page, as a
 * deleted row's button does shortly after a yes, the nearest part of the page
 * around it that is still there takes the focus.
 */
function rememberFocus(opener: Element | null): () => void {
  if (!(opener instanceof HTMLElement) || opener === document.body) return () => {};
  const around: HTMLElement[] = [];
  for (let at = opener.parentElement; at && at !== document.body; at = at.parentElement) {
    around.push(at);
  }

  const focusAround = () => {
    const place = around.find((element) => element.isConnected);
    if (!place) return;
    if (!place.hasAttribute("tabindex")) {
      // It is no control: focusable only while it has the focus, and without
      // the ring, which would frame a whole part of the page.
      place.setAttribute("tabindex", "-1");
      place.style.outline = "none";
      const restore = () => {
        place.removeAttribute("tabindex");
        place.style.outline = "";
      };
      place.addEventListener("blur", restore, { once: true });
    }
    place.focus({ preventScroll: true });
  };

  return () => {
    if (!opener.isConnected) return focusAround();
    opener.focus();

    // Watch for the control leaving, until the user turns to something else: the
    // focus moves, or the mouse is pressed. Not heard as a pointer event, which
    // has no count: the later presses of a double click would pass for turning.
    const stop = () => {
      watcher.disconnect();
      document.removeEventListener("focusin", handleTurn, true);
      document.removeEventListener("mousedown", handleTurn, true);
    };
    const handleTurn = (event: Event) => {
      if (event.target !== opener) stop();
    };
    const watcher = new MutationObserver(() => {
      if (opener.isConnected) return;
      stop();
      // Removing the focused control leaves the focus on nothing.
      if (document.activeElement === document.body) focusAround();
    });
    watcher.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("focusin", handleTurn, true);
    document.addEventListener("mousedown", handleTurn, true);
  };
}
