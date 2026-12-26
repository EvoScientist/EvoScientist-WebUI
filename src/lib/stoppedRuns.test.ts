// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { noteStoppedRuns, stoppedRuns, type RunRef } from "./stoppedRuns";

const KEY = "evoscientist-stopped-runs";

describe("stoppedRuns", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("lists the latest first, by id and by what they were sent", () => {
    expect(stoppedRuns()).toEqual([]);
    noteStoppedRuns([{ id: "run-1", sent: "message-1" }]);
    noteStoppedRuns([{ sent: "message-2" }, { id: "run-0" }]);
    expect(stoppedRuns()).toEqual([
      { sent: "message-2" },
      { id: "run-0" },
      { id: "run-1", sent: "message-1" },
    ]);
  });

  it("stores nothing of what a message says", () => {
    const run = { id: "run-1", sent: "message-1", text: "a secret" };
    noteStoppedRuns([run]);
    expect(localStorage.getItem(KEY)).not.toContain("secret");
  });

  it("forgets the oldest", () => {
    const runs: RunRef[] = Array.from({ length: 600 }, (_, i) => ({
      id: `run-${i}`,
    }));
    noteStoppedRuns([{ id: "the oldest" }]);
    noteStoppedRuns(runs);
    expect(stoppedRuns()).toHaveLength(601);
    noteStoppedRuns(runs);
    expect(stoppedRuns()).toHaveLength(1000);
    expect(stoppedRuns()).not.toContainEqual({ id: "the oldest" });
  });

  it.each(["{nope", "null", '{"id":"run-1"}'])(
    "lists none when the storage holds %s",
    (stored) => {
      localStorage.setItem(KEY, stored);
      expect(stoppedRuns()).toEqual([]);
    }
  );

  it("does without storage", () => {
    const refuse = () => {
      throw new Error("denied");
    };
    vi.stubGlobal("localStorage", { getItem: refuse, setItem: refuse });
    noteStoppedRuns([{ id: "run-1" }]);
    expect(stoppedRuns()).toEqual([]);
  });
});
