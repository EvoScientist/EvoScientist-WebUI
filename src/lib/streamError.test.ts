import { describe, expect, it } from "vitest";
import {
  formatStreamError,
  isRunFolderMismatchError,
  isStoppedRunError,
} from "@/lib/streamError";

describe("isRunFolderMismatchError", () => {
  it.each([
    "RunFolderMismatchError",
    "ProjectNotServedError",
    "NoProjectError",
  ])("matches a %s by name and in a runs.wait message", (name) => {
    expect(
      isRunFolderMismatchError(Object.assign(new Error("refused"), { name }))
    ).toBe(true);
    expect(isRunFolderMismatchError(new Error(`${name}: refused`))).toBe(true);
  });

  it("does not match other run errors", () => {
    expect(
      isRunFolderMismatchError(
        Object.assign(new Error("boom"), { name: "GraphRecursionError" })
      )
    ).toBe(false);
    expect(isRunFolderMismatchError(new Error("Run failed."))).toBe(false);
  });
});

describe("isStoppedRunError", () => {
  it("matches a stop by name and in a runs.wait message", () => {
    const message = "interrupt requested via POST /runs/cancel";
    expect(
      isStoppedRunError(
        Object.assign(new Error(message), { name: "UserInterrupt" })
      )
    ).toBe(true);
    expect(isStoppedRunError(new Error(`UserInterrupt: ${message}`))).toBe(
      true
    );
  });

  it("does not match a run that failed", () => {
    expect(
      isStoppedRunError(
        Object.assign(new Error("run timed out"), { name: "UserTimeout" })
      )
    ).toBe(false);
    // Failures that only quote the name.
    expect(
      isStoppedRunError(new Error("ToolError: the job raised UserInterrupt: x"))
    ).toBe(false);
    expect(
      isStoppedRunError(
        Object.assign(new Error("UserInterrupt: bad output"), {
          name: "ValueError",
        })
      )
    ).toBe(false);
    // The server leaves a run it can't roll back running.
    expect(
      isStoppedRunError(Object.assign(new Error("x"), { name: "UserRollback" }))
    ).toBe(false);
    expect(isStoppedRunError(undefined)).toBe(false);
  });
});

describe("formatStreamError", () => {
  it("renders the provider error envelope with status and code", () => {
    expect(
      formatStreamError({
        error: "RateLimitError",
        class: "openai.RateLimitError",
        message: "You exceeded your current quota",
        provider: "openai",
        status_code: 429,
        code: "insufficient_quota",
        request_id: "req_123",
      })
    ).toBe(
      "RateLimitError: You exceeded your current quota (openai · 429 · insufficient_quota) [req_123]"
    );
  });

  it("renders a minimal envelope without optional fields", () => {
    expect(
      formatStreamError({
        error: "APIConnectionError",
        message: "Connection refused",
        provider: "anthropic",
      })
    ).toBe("APIConnectionError: Connection refused (anthropic)");
  });

  it("keeps legacy StreamError handling", () => {
    expect(formatStreamError({ name: "GraphError", message: "boom" })).toBe(
      "GraphError: boom"
    );
    expect(formatStreamError("raw failure")).toBe("raw failure");
    expect(formatStreamError(undefined)).toBe("Run failed.");
  });

  it("cuts a long message at 300 characters", () => {
    const text = formatStreamError(new Error("x".repeat(1000)));
    expect(text).toHaveLength(300);
    expect(text.endsWith("x...")).toBe(true);
  });

  // As the core words it (`_format_resolution_error`): the way out comes last.
  const FIX =
    "The background server reads its own environment, not this shell's: save " +
    "the setting in config.yaml (`EvoSci config set …` or `EvoSci onboard`) " +
    "and restart the background server, or restart it from a shell with the " +
    "required environment variable set. Use `EvoSci server stop` before " +
    "restarting.";
  const unbuilt = (cause: string) =>
    Object.assign(
      new Error(
        `Failed to initialize requested model 'openai:gpt-6-astra': ${cause}. ${FIX}`
      ),
      { name: "ModelResolutionError" }
    );

  it("shows a model the server can't build whole, its fix included", () => {
    const error = unbuilt(
      "The api_key client option must be set either by passing api_key to " +
        "the client or by setting the OPENAI_API_KEY environment variable"
    );
    expect(formatStreamError(error)).toBe(
      `ModelResolutionError: ${error.message}`
    );
  });

  it("cuts a long cause in the middle and keeps the model and the fix", () => {
    const text = formatStreamError(unbuilt("dump ".repeat(400)));
    expect(text.length).toBeLessThanOrEqual(800);
    expect(text).toContain("requested model 'openai:gpt-6-astra': dump");
    expect(text).toContain("...");
    expect(text.endsWith(FIX)).toBe(true);
  });
});
