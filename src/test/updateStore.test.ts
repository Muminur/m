import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUpdateStore } from "@/stores/updateStore";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

const store = () => useUpdateStore.getState();

/** A command that is still running until the test settles it. */
function pending() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  mockInvoke.mockImplementationOnce(
    () =>
      new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      })
  );
  return { resolve: (v: unknown) => resolve(v), reject: (e: unknown) => reject(e) };
}

const failure = { kind: "UpdateError", detail: { message: "No network" } };

describe("updateStore", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    useUpdateStore.setState({
      appVersion: null,
      update: null,
      checking: false,
      installing: false,
      error: null,
    });
  });

  it("reads the app version", async () => {
    mockInvoke.mockResolvedValue("9.8.7");

    await store().loadVersion();

    expect(mockInvoke).toHaveBeenCalledWith("get_app_version");
    expect(store().appVersion).toBe("9.8.7");
  });

  it("says why the version could not be read", async () => {
    mockInvoke.mockRejectedValue(failure);

    await store().loadVersion();

    expect(store().error).toBe("No network");
    expect(store().appVersion).toBeNull();
  });

  it("keeps checking until the answer arrives, then holds the update found", async () => {
    useUpdateStore.setState({ error: "an earlier failure" });
    const answer = pending();

    const check = store().checkForUpdate();
    expect(store()).toMatchObject({ checking: true, error: null });
    answer.resolve({ version: "10.0.0", body: "Fixes" });
    await check;

    expect(mockInvoke).toHaveBeenCalledWith("check_for_update");
    expect(store()).toMatchObject({
      update: { version: "10.0.0", body: "Fixes" },
      checking: false,
    });
  });

  it("clears an update that is no longer offered", async () => {
    useUpdateStore.setState({ update: { version: "10.0.0" } });
    mockInvoke.mockResolvedValue(null);

    await store().checkForUpdate();

    expect(store().update).toBeNull();
  });

  it("stops checking and says why the check failed", async () => {
    mockInvoke.mockRejectedValue(failure);

    await store().checkForUpdate();

    expect(store()).toMatchObject({ checking: false, error: "No network", update: null });
  });

  it("is installing until the install command returns", async () => {
    const answer = pending();

    const install = store().installUpdate();
    expect(store().installing).toBe(true);
    answer.resolve(null);
    await install;

    expect(mockInvoke).toHaveBeenCalledWith("download_and_install_update");
    expect(store()).toMatchObject({ installing: false, error: null });
  });

  it("stops installing and says why the install failed", async () => {
    mockInvoke.mockRejectedValue(failure);

    await store().installUpdate();

    expect(store()).toMatchObject({ installing: false, error: "No network" });
  });
});
