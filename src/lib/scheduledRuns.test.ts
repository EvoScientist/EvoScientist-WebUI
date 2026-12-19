import { describe, expect, it } from "vitest";
import { canStillProduceSteps, runMatchesTask } from "./scheduledRuns";

describe("canStillProduceSteps", () => {
  it("is false only once a scheduled run has clearly ended", () => {
    expect(canStillProduceSteps("success")).toBe(false);
    expect(canStillProduceSteps("error")).toBe(false);
    expect(canStillProduceSteps("timeout")).toBe(false);
  });

  it("stays true while a run is going or waiting on the user", () => {
    expect(canStillProduceSteps("pending")).toBe(true);
    expect(canStillProduceSteps("running")).toBe(true);
    // An interrupted scheduled run may be paused on an approval ("Open
    // conversation to respond") — its steps are not dead.
    expect(canStillProduceSteps("interrupted")).toBe(true);
  });
});

const task = { cron_id: "cron-1", prompt: "Brief me" };

/** A "Run now" run as langgraph-api 0.18 keeps it: without any `cron_id`. */
const manual = (metadata: Record<string, unknown>) => ({
  metadata: { run_kind: "scheduled_task", prompt: "Brief me", ...metadata },
  kwargs: { config: { configurable: {} } },
});

describe("runMatchesTask", () => {
  it("keeps a manual run on its task after the prompt is edited", () => {
    const run = manual({ scheduled_task_id: "cron-1" });
    expect(
      runMatchesTask(run, {}, { cron_id: "cron-1", prompt: "Brief me better" })
    ).toBe(true);
  });

  it("leaves a manual run off another task with the same prompt", () => {
    const run = manual({ scheduled_task_id: "cron-1" });
    expect(runMatchesTask(run, {}, { ...task, cron_id: "cron-2" })).toBe(false);
  });

  it("still matches the runs an older WebUI or the schedule made", () => {
    // By prompt: a manual run whose id the server dropped.
    expect(runMatchesTask(manual({}), {}, task)).toBe(true);
    expect(runMatchesTask(manual({ prompt: "Else" }), {}, task)).toBe(false);
    // By `configurable`: a run the schedule fired, or a manual one kept by
    // langgraph-api before 0.18.
    const configured = {
      metadata: {},
      kwargs: { config: { configurable: { cron_id: "cron-1" } } },
    };
    expect(runMatchesTask(configured, {}, task)).toBe(true);
    // By metadata, should a server keep it there.
    expect(runMatchesTask({}, { cron_id: "cron-1" }, task)).toBe(true);
    expect(runMatchesTask({ metadata: { cron_id: "cron-1" } }, {}, task)).toBe(
      true
    );
    expect(runMatchesTask({}, {}, task)).toBe(false);
  });
});
