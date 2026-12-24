import { confirm } from "@tauri-apps/plugin-dialog";
import { isTauri } from "@/lib/tauri";

/**
 * Ask the user before something that cannot be undone. Resolves to true only
 * for an explicit yes: a dialog that fails counts as a no.
 *
 * Never test `window.confirm(...)` directly. In the app the dialog plugin
 * replaces it with an async function, so the result is a Promise, which reads as
 * true before the user has answered.
 */
export async function confirmDestructive(message: string, title: string): Promise<boolean> {
  try {
    const answer = isTauri()
      ? await confirm(message, { title, kind: "warning" })
      : // A plain browser has no dialog plugin, and its own dialog takes no title.
        await window.confirm(message);
    return answer === true;
  } catch (err) {
    console.error("[confirm] could not ask:", err);
    return false;
  }
}
