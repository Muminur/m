import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBatchStore } from "@/stores/batchStore";
import type { BatchJob, BatchJobItem } from "@/lib/batchTypes";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

const ITEM: BatchJobItem = {
  id: "item-1",
  filePath: "/audio/a.wav",
  status: "Pending",
  progress: 0,
  error: null,
  processingMs: null,
};

/** A job as `list_batch_jobs` returns it: the items are read separately. */
const JOB: BatchJob = {
  id: "job-1",
  status: "Pending",
  items: [],
  createdAt: "2026-01-01T00:00:00Z",
  startedAt: null,
  completedAt: null,
};

const failure = { kind: "BatchError", detail: { message: "Job not found" } };

const store = () => useBatchStore.getState();
const commands = () => mockInvoke.mock.calls.map(([command]) => command);

/** The backend with one job; `command` fails with `failure`. */
function backend(failing?: string) {
  mockInvoke.mockImplementation((command: string) => {
    if (command === failing) return Promise.reject(failure);
    if (command === "create_batch_job") return Promise.resolve(JOB);
    if (command === "list_batch_jobs") return Promise.resolve([JOB]);
    if (command === "get_batch_job_items") return Promise.resolve([ITEM]);
    return Promise.resolve();
  });
}

describe("batchStore", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    store().reset();
  });

  it("creates a job, then reads the jobs and their items", async () => {
    backend();

    await expect(store().createJob(["/audio/a.wav"])).resolves.toBe("job-1");

    expect(mockInvoke).toHaveBeenCalledWith("create_batch_job", {
      files: ["/audio/a.wav"],
      concurrency: 2,
    });
    expect(commands()).toEqual(["create_batch_job", "list_batch_jobs", "get_batch_job_items"]);
    expect(mockInvoke).toHaveBeenCalledWith("get_batch_job_items", { jobId: "job-1" });
    expect(store().jobs).toEqual([{ ...JOB, items: [ITEM] }]);
  });

  it("passes on a failure to create a job and keeps its message", async () => {
    backend("create_batch_job");

    await expect(store().createJob(["/audio/a.wav"], 4)).rejects.toBe(failure);

    expect(mockInvoke).toHaveBeenCalledWith("create_batch_job", {
      files: ["/audio/a.wav"],
      concurrency: 4,
    });
    expect(store().error).toBe("Job not found");
  });

  describe.each([
    ["startJob", "start_batch_job"],
    ["pauseJob", "pause_batch_job"],
    ["resumeJob", "resume_batch_job"],
    ["cancelJob", "cancel_batch_job"],
  ] as const)("%s", (action, command) => {
    it(`invokes ${command}, then reads the jobs again`, async () => {
      backend();
      useBatchStore.setState({ error: "an earlier failure" });

      await store()[action]("job-1");

      expect(mockInvoke).toHaveBeenCalledWith(command, { jobId: "job-1" });
      expect(commands()).toEqual([command, "list_batch_jobs", "get_batch_job_items"]);
      expect(store().jobs).toEqual([{ ...JOB, items: [ITEM] }]);
      expect(store().error).toBeNull();
    });

    it("says why it failed, without rejecting", async () => {
      backend(command);

      await store()[action]("job-1");

      expect(store().error).toBe("Job not found");
      expect(commands()).toEqual([command]);
    });
  });

  it("says why the jobs could not be read and keeps those it has", async () => {
    useBatchStore.setState({ jobs: [JOB] });
    backend("list_batch_jobs");

    await store().refreshJobs();

    expect(store().error).toBe("Job not found");
    expect(store().jobs).toEqual([JOB]);
  });
});
