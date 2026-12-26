import { useConfirmStore } from "@/stores/confirmStore";

/**
 * Ask the user before something that cannot be undone. Resolves to true only
 * for a press of the confirming button. All else is a no: Cancel, Escape, a
 * click outside, a second question while one is open, nothing mounted to show
 * it, the dialog going away, or a failure.
 *
 * The app draws the question itself (components/common/ConfirmDialog.tsx), with
 * Cancel focused. The system's dialog had the destructive button as its default,
 * which the dialog plugin cannot change, so Enter twice deleted for good.
 *
 * Never test `window.confirm(...)` directly. In the app the dialog plugin
 * replaces it with an async function, so the result is a Promise, which reads as
 * true before the user has answered.
 */
export async function confirmDestructive(
  message: string,
  title: string,
  labels: { confirm: string; cancel: string }
): Promise<boolean> {
  try {
    const { hosted, question } = useConfirmStore.getState();
    if (!hosted || question) return false;

    return await new Promise<boolean>((resolve) => {
      const answer = (confirmed: boolean) => {
        // Only the question on screen can be answered.
        if (useConfirmStore.getState().question?.answer !== answer) return;
        useConfirmStore.setState({ question: null });
        resolve(confirmed);
      };
      useConfirmStore.setState({
        question: { message, title, labels, opener: document.activeElement, answer },
      });
    });
  } catch (err) {
    console.error("[confirm] could not ask:", err);
    return false;
  }
}
