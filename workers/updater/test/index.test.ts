import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";

const env = { GITHUB_REPO: "owner/repo" };
const RELEASE_URL = "https://api.github.com/repos/owner/repo/releases/latest";

const asset = (name: string) => ({ name, browser_download_url: `https://downloads.test/${name}` });

/** A release with the files the release workflow publishes, arm64 ones first. */
const release = (overrides: Record<string, unknown> = {}) => ({
  tag_name: "v1.2.0",
  published_at: "2026-01-02T03:04:05Z",
  body: "Fixes.",
  assets: [
    "WhisperDesk_aarch64.app.tar.gz",
    "WhisperDesk_aarch64.app.tar.gz.sig",
    "WhisperDesk_x64.app.tar.gz",
    "WhisperDesk_x64.app.tar.gz.sig",
    "WhisperDesk_1.2.0_aarch64.dmg",
    "WhisperDesk_1.2.0_x64.dmg",
    "WhisperDesk_1.2.0_x64-setup.exe",
    "WhisperDesk_1.2.0_x64-setup.exe.sig",
  ].map(asset),
  ...overrides,
});

const upstream = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

/**
 * GitHub answers the release request with `body` (a string is sent as it is) and
 * every signature download with that file's name.
 */
function github(body: unknown = release(), status = 200) {
  upstream.mockImplementation(async (url) => {
    if (url !== RELEASE_URL) return new Response(`signature-of ${url.split("/").pop()}\n`);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  });
}

const call = (path: string, init?: RequestInit, bindings: typeof env = env) =>
  worker.fetch(new Request(`https://updater.test${path}`, init), bindings);

beforeEach(() => {
  upstream.mockReset();
  github();
  vi.stubGlobal("fetch", upstream);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("routing and parameters", () => {
  it.each(["/", "/darwin", "/darwin/aarch64", "/darwin/aarch64/1.0.0/extra"])(
    "answers 400 with the usage for %s",
    async (path) => {
      const response = await call(path);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Usage: /:target/:arch/:current_version" });
      expect(upstream).not.toHaveBeenCalled();
    }
  );

  it("answers 404 for a target it has no bundles for", async () => {
    const response = await call("/linux/x86_64/1.0.0");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Unsupported target: linux" });
    expect(upstream).not.toHaveBeenCalled();
  });

  // "app" and "setup" occur in asset names, which must not make them architectures.
  it.each(["/darwin/app/1.0.0", "/windows/setup/1.0.0", "/darwin/i686/1.0.0"])(
    "answers 404 for an unknown architecture: %s",
    async (path) => {
      const response = await call(path);

      expect(response.status).toBe(404);
      expect(upstream).not.toHaveBeenCalled();
    }
  );

  it.each(["banana", "1.0", "1.0.0.0", "%E0%A4%A"])(
    "answers 400 for a current version that is not SemVer: %s",
    async (version) => {
      const response = await call(`/darwin/aarch64/${version}`);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid current version" });
      expect(upstream).not.toHaveBeenCalled();
    }
  );

  // Tauri's updater sends the "+" of build metadata percent-encoded.
  it("reads a percent-encoded current version", async () => {
    const response = await call("/darwin/aarch64/1.2.0%2B7");

    expect(response.status).toBe(204);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])("answers 405 to %s", async (method) => {
    const response = await call("/darwin/aarch64/1.0.0", { method });

    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, HEAD");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("answers HEAD as it answers GET", async () => {
    const response = await call("/darwin/aarch64/1.0.0", { method: "HEAD" });

    expect(response.status).toBe(200);
  });

  it("asks GitHub for the configured repository, with the token if there is one", async () => {
    await call("/darwin/aarch64/1.0.0");
    await call("/darwin/aarch64/1.0.0", undefined, { ...env, GITHUB_TOKEN: "t0ken" } as typeof env);

    const releaseCalls = upstream.mock.calls.filter(([url]) => url === RELEASE_URL);
    expect(releaseCalls).toHaveLength(2);
    expect(releaseCalls[0][1]?.headers).not.toHaveProperty("Authorization");
    expect(releaseCalls[1][1]?.headers).toHaveProperty("Authorization", "Bearer t0ken");
  });
});

describe("an update is available", () => {
  it("returns the manifest the Tauri updater expects", async () => {
    const response = await call("/darwin/aarch64/1.0.0");

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await response.json()).toEqual({
      version: "1.2.0",
      notes: "Fixes.",
      pub_date: "2026-01-02T03:04:05Z",
      platforms: {
        "darwin-aarch64": {
          signature: "signature-of WhisperDesk_aarch64.app.tar.gz.sig",
          url: "https://downloads.test/WhisperDesk_aarch64.app.tar.gz",
        },
      },
    });
  });

  it.each([
    ["darwin", "x86_64", "WhisperDesk_x64.app.tar.gz"],
    ["windows", "x86_64", "WhisperDesk_1.2.0_x64-setup.exe"],
  ])("gives %s %s its own build and signature", async (target, arch, file) => {
    const response = await call(`/${target}/${arch}/1.0.0`);

    expect(await response.json()).toMatchObject({
      platforms: {
        [`${target}-${arch}`]: {
          signature: `signature-of ${file}.sig`,
          url: `https://downloads.test/${file}`,
        },
      },
    });
  });

  it("sends empty notes when the release has no description", async () => {
    github(release({ body: null }));

    const response = await call("/darwin/aarch64/1.0.0");

    expect(await response.json()).toMatchObject({ notes: "" });
  });

  it.each(["1.1.9", "0.99.0", "1.2.0-beta.1"])("offers 1.2.0 to %s", async (version) => {
    const response = await call(`/darwin/aarch64/${version}`);

    expect(response.status).toBe(200);
  });
});

describe("no update available", () => {
  it.each(["1.2.0", "v1.2.0", "1.2.1-alpha", "1.10.0", "2.0.0"])(
    "answers 204 to a client on %s",
    async (version) => {
      const response = await call(`/darwin/aarch64/${version}`);

      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
    }
  );

  it("answers 204 when nothing has been released", async () => {
    github({ message: "Not Found" }, 404);

    const response = await call("/darwin/aarch64/1.0.0");

    expect(response.status).toBe(204);
  });

  it.each([
    ["has no build for the architecture", "/windows/aarch64/1.0.0", release()],
    [
      "has a build without its signature",
      "/darwin/aarch64/1.0.0",
      release({ assets: [asset("WhisperDesk_aarch64.app.tar.gz")] }),
    ],
  ])("answers 204 and logs it when the release %s", async (_case, path, body) => {
    github(body);

    const response = await call(path);

    expect(response.status).toBe(204);
    expect(console.error).toHaveBeenCalled();
  });
});

describe("upstream failures", () => {
  /** A 502 with this body and nothing else: no upstream detail gets through. */
  async function expectBadGateway(response: Response, error = "Failed to fetch release info") {
    expect(response.status).toBe(502);
    expect(await response.text()).toBe(JSON.stringify({ error }));
  }

  it.each([403, 500, 503])("answers 502 when GitHub answers %i", async (status) => {
    github({ message: "API rate limit exceeded for 203.0.113.7" }, status);

    await expectBadGateway(await call("/darwin/aarch64/1.0.0"));
  });

  it("answers 502 when GitHub cannot be reached", async () => {
    upstream.mockRejectedValue(new TypeError("connect ECONNREFUSED 203.0.113.7:443"));

    await expectBadGateway(await call("/darwin/aarch64/1.0.0"));
  });

  it.each([
    ["is not JSON", "<html>Unicorn!</html>"],
    ["is null", "null"],
    ["is empty", {}],
    ["has no assets", { tag_name: "v1.2.0" }],
    ["has no tag", { assets: [] }],
    ["has a tag that is not a version", release({ tag_name: "nightly" })],
    ["lists something that is not an asset", release({ assets: [null] })],
    ["lists an asset without a download URL", release({ assets: [{ name: "a.app.tar.gz" }] })],
  ])("answers 502 when the release %s", async (_case, body) => {
    github(body);

    await expectBadGateway(await call("/darwin/aarch64/1.0.0"));
  });

  it.each([
    ["answers 404", async () => new Response("gone", { status: 404 })],
    ["cannot be reached", async () => Promise.reject(new TypeError("socket hang up"))],
    ["is empty", async () => new Response("\n")],
  ])("answers 502 when the signature download %s", async (_case, download) => {
    const answerRelease = upstream.getMockImplementation()!;
    upstream.mockImplementation((url, init) =>
      url === RELEASE_URL ? answerRelease(url, init) : download()
    );

    await expectBadGateway(
      await call("/darwin/aarch64/1.0.0"),
      "Failed to fetch update signature for darwin/aarch64"
    );
  });
});
