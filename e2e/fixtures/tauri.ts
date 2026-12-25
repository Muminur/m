// The shared `test`: every page gets a Tauri IPC stand-in before any app code
// runs. Commands are answered in Node by the fake backend; events are delivered
// in the page, and those the app emits also to the other pages of the browser
// context. A command nothing answers is rejected AND fails the test.
import { test as base, expect, type Page } from "@playwright/test";
import { fakeBackend, TauriError, type Args, type Handler } from "./backend";
import { freshInstall, type BackendData } from "./data";

export { expect };
export { appError, TauriError } from "./backend";
export * from "./data";

type Reply = { ok: true; value: unknown } | { ok: false; error: unknown };

/** An event the app emitted. */
interface Emitted {
  event: string;
  payload: unknown;
}

interface ShimWindow extends Window {
  __wdInvoke(cmd: string, args: Args): Promise<Reply>;
  __wdListenerCount(event: string): number;
  __wdEmit(event: string, payload: unknown): void;
  __wdEmitted: Emitted[];
  __TAURI_INTERNALS__: unknown;
  __TAURI_EVENT_PLUGIN_INTERNALS__: unknown;
}

/**
 * Runs in the page, so it must be self-contained: the globals that
 * `@tauri-apps/api` calls into.
 */
function installShim() {
  const shim = window as unknown as ShimWindow;
  let nextId = 0;
  const callbacks = new Map<number, (data: unknown) => void>();
  /** Event name to the callback ids listening for it. */
  const listeners = new Map<string, Set<number>>();
  const listenersOf = (event: string) => {
    const ids = listeners.get(event) ?? new Set<number>();
    listeners.set(event, ids);
    return ids;
  };

  // The other pages of the context stand in for the app's other windows.
  const windows = new BroadcastChannel("wd-tauri-events");
  windows.onmessage = ({ data }) => shim.__wdEmit(data.event, data.payload);
  shim.__wdEmitted = [];

  const invoke = async (cmd: string, args: Args = {}) => {
    // The event plugin lives in the page. `listen` resolves to the id that
    // `unlisten` passes back, so the callback id serves as both.
    if (cmd === "plugin:event|listen") {
      listenersOf(String(args.event)).add(Number(args.handler));
      return args.handler;
    }
    if (cmd === "plugin:event|unlisten") return null;
    // Every window hears an emitted event, the one that sent it included.
    if (cmd === "plugin:event|emit") {
      const message = JSON.parse(JSON.stringify({ event: args.event, payload: args.payload }));
      shim.__wdEmitted.push(message);
      windows.postMessage(message);
      setTimeout(() => shim.__wdEmit(message.event, message.payload));
      return null;
    }
    // As over the real IPC, arguments travel as JSON.
    const reply = await shim.__wdInvoke(cmd, JSON.parse(JSON.stringify(args)));
    if (reply.ok) return reply.value;
    throw reply.error;
  };

  // As the dialog plugin's init script does in the app: `window.confirm` is an
  // async function there, so its result is a Promise, whatever the user says.
  Object.assign(window, {
    confirm: (message: unknown) => invoke("plugin:dialog|confirm", { message: String(message) }),
  });

  shim.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { windowLabel: "main", label: "main" },
    },
    transformCallback(callback: ((data: unknown) => void) | undefined, once = false) {
      const id = ++nextId;
      callbacks.set(id, (data) => {
        if (once) callbacks.delete(id);
        callback?.(data);
      });
      return id;
    },
    unregisterCallback(id: number) {
      callbacks.delete(id);
    },
    convertFileSrc(path: string, protocol = "asset") {
      return `http://${protocol}.localhost/${encodeURIComponent(path)}`;
    },
    invoke,
  };
  shim.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(event: string, id: number) {
      listenersOf(event).delete(id);
      callbacks.delete(id);
    },
  };
  shim.__wdListenerCount = (event) => listenersOf(event).size;
  shim.__wdEmit = (event, payload) => {
    for (const id of [...listenersOf(event)]) callbacks.get(id)?.({ event, id, payload });
  };
}

/** 2.5 seconds of silence: what every `convertFileSrc` URL serves. */
function silentWav(): Buffer {
  const rate = 8000;
  const data = rate * 2.5 * 2; // 16-bit mono
  const wav = Buffer.alloc(44 + data);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + data, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); // fmt chunk size
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28); // bytes per second
  wav.writeUInt16LE(2, 32); // bytes per sample frame
  wav.writeUInt16LE(16, 34); // bits per sample
  wav.write("data", 36);
  wav.writeUInt32LE(data, 40);
  return wav;
}

/** Make the page the floating recorder window, as the backend does: a global set first. */
export const asFloatingWindow = (page: Page) =>
  page.addInitScript(() => Object.assign(window, { __WD_FLOAT__: true }));

export class TauriStub {
  /** What the fake backend answers from. Seed it before `page.goto`. */
  readonly data: BackendData = freshInstall();
  /** Every command the app invoked, in order (the event plugin's excluded). */
  readonly calls: { cmd: string; args: Args }[] = [];
  /** Unanswered commands and handlers that crashed. The test fails if any. */
  readonly problems: string[] = [];

  private readonly defaults = fakeBackend(this.data);
  private readonly overrides = new Map<string, Handler>();

  constructor(private readonly page: Page) {}

  async install() {
    await this.page.exposeFunction("__wdInvoke", (cmd: string, args: Args) =>
      this.answer(cmd, args)
    );
    await this.page.addInitScript(installShim);
    await this.page.route("http://asset.localhost/**", (route) =>
      route.fulfill({
        contentType: "audio/wav",
        headers: { "Access-Control-Allow-Origin": "*" },
        body: silentWav(),
      })
    );
  }

  /** Answer `cmd` with `handler`: return the result, or throw a `TauriError`. */
  on(cmd: string, handler: Handler) {
    this.overrides.set(cmd, handler);
  }

  /** The arguments of each call to `cmd` so far. */
  callsTo(cmd: string): Args[] {
    return this.calls.filter((call) => call.cmd === cmd).map((call) => call.args);
  }

  /** The events the app in this page has emitted, in order. */
  emitted(): Promise<Emitted[]> {
    return this.page.evaluate(() => (window as unknown as ShimWindow).__wdEmitted);
  }

  /** Deliver a backend event, once the app is listening for it. */
  async emit(event: string, payload: unknown) {
    await this.page.waitForFunction(
      (name) => (window as unknown as ShimWindow).__wdListenerCount(name) > 0,
      event,
      { timeout: 5_000 }
    );
    await this.page.evaluate(
      ([name, data]) => (window as unknown as ShimWindow).__wdEmit(name as string, data),
      [event, payload]
    );
  }

  private async answer(cmd: string, args: Args): Promise<Reply> {
    this.calls.push({ cmd, args });
    const handler = this.overrides.get(cmd) ?? this.defaults[cmd];
    if (!handler) {
      this.problems.push(`no stub for command "${cmd}" ${JSON.stringify(args)}`);
      return { ok: false, error: `Command ${cmd} not found` };
    }
    try {
      const value = await handler(args);
      return { ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value)) };
    } catch (error) {
      if (error instanceof TauriError) return { ok: false, error: error.payload };
      this.problems.push(`the stub for "${cmd}" crashed: ${String(error)}`);
      return { ok: false, error: String(error) };
    }
  }
}

export const test = base.extend<{ tauri: TauriStub }>({
  tauri: [
    async ({ page }, provide) => {
      const tauri = new TauriStub(page);
      await tauri.install();
      await provide(tauri);
      expect(tauri.problems, "the Tauri stand-in could not answer the app").toEqual([]);
    },
    // Installed for every test, whether or not it asks for it.
    { auto: true },
  ],
});
