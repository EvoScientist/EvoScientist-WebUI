import { describe, expect, it, vi } from "vitest";
import { cancelActiveRuns, stopChatRuns } from "@/lib/threadLifecycle";

function fakeClient(byStatus: Record<string, Array<{ run_id: string }>>) {
  return {
    runs: {
      list: vi.fn(
        async (_threadId: string, options?: { status?: string }) =>
          byStatus[options?.status ?? ""] ?? []
      ),
      cancel: vi.fn(async () => {}),
      get: vi.fn(async () => ({ status: "interrupted" })),
    },
  };
}

describe("stopChatRuns", () => {
  it.each(["pending", "running"])(
    "waits at most three seconds for a %s run",
    async (status) => {
      vi.useFakeTimers();
      try {
        const client = fakeClient({ running: [{ run_id: "other" }] });
        client.runs.get.mockResolvedValue({ status });
        const stopped = stopChatRuns(client, "t1", "mine", () => false);
        await vi.advanceTimersByTimeAsync(3000);
        expect(await stopped).toBe(false);
        expect(client.runs.cancel.mock.calls).toEqual([["t1", "mine"]]);
        expect(client.runs.get).toHaveBeenLastCalledWith("t1", "mine", {
          signal: expect.objectContaining({
            reason: expect.objectContaining({ message: "AbortError" }),
          }),
        });
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("checks a matching run discovered before its ID arrived and ignores a newer turn", async () => {
    const client = fakeClient({
      running: [{ run_id: "mine" }, { run_id: "other" }],
    });
    expect(
      await stopChatRuns(client, "t1", undefined, (r) => r.run_id === "mine")
    ).toBe(true);
    expect(client.runs.get).toHaveBeenCalledWith(
      "t1",
      "mine",
      expect.anything()
    );
    expect(client.runs.get).toHaveBeenCalledTimes(1);
  });
});

describe("cancelActiveRuns", () => {
  it("cancels every pending and running run", async () => {
    const client = fakeClient({
      pending: [{ run_id: "r1" }],
      running: [{ run_id: "r2" }, { run_id: "r3" }],
    });
    await cancelActiveRuns(client, "t1");
    expect(client.runs.cancel).toHaveBeenCalledTimes(3);
    expect(client.runs.cancel).toHaveBeenCalledWith("t1", "r2");
  });

  it("cancels only the runs it is given", async () => {
    const client = fakeClient({
      pending: [{ run_id: "r1" }],
      running: [{ run_id: "r2" }],
    });
    await cancelActiveRuns(client, "t1", ({ run_id }) => run_id === "r1");
    expect(client.runs.cancel.mock.calls).toEqual([["t1", "r1"]]);
  });

  it("does nothing when there are no active runs", async () => {
    const client = fakeClient({});
    await cancelActiveRuns(client, "t1");
    expect(client.runs.cancel).not.toHaveBeenCalled();
  });

  it("reports a cancel that failed", async () => {
    const client = fakeClient({ running: [{ run_id: "r1" }] });
    client.runs.cancel.mockRejectedValueOnce(new Error("boom"));
    await expect(cancelActiveRuns(client, "t1")).resolves.toBe(false);
  });

  it("counts a run already gone as stopped", async () => {
    const client = fakeClient({ running: [{ run_id: "r1" }] });
    client.runs.cancel.mockRejectedValueOnce(
      Object.assign(new Error("HTTP 404"), { status: 404 })
    );
    await expect(cancelActiveRuns(client, "t1")).resolves.toBe(true);
  });

  it("reports runs it couldn't read as not stopped", async () => {
    const client = fakeClient({});
    client.runs.list.mockRejectedValueOnce(
      Object.assign(new Error("HTTP 500"), { status: 500 })
    );
    await expect(cancelActiveRuns(client, "t1")).resolves.toBe(false);
  });

  it("counts a thread already gone as stopped", async () => {
    const client = fakeClient({});
    client.runs.list.mockRejectedValue(
      Object.assign(new Error("HTTP 404"), { status: 404 })
    );
    await expect(cancelActiveRuns(client, "t1")).resolves.toBe(true);
  });
});
