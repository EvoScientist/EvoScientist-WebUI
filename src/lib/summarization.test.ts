import { describe, expect, it } from "vitest";
import { extractSummaryBody, parseSummarizationEvent } from "./summarization";

describe("extractSummaryBody", () => {
  it("returns the inside of a <summary> region trimmed", () => {
    expect(
      extractSummaryBody("wrap\n<summary>\n\nthe body\n\n</summary>\nafter")
    ).toBe("the body");
  });

  it("extracts body after 'Here is a summary of the conversation to date:'", () => {
    expect(
      extractSummaryBody(
        "Here is a summary of the conversation to date:\n\n## SESSION INTENT\nfoo"
      )
    ).toBe("## SESSION INTENT\nfoo");
  });

  // Both wrappers as the backend writes them, around a summary that quotes the
  // words of each.
  it.each([
    (body: string) =>
      `You are in the middle of a conversation that has been summarized.\n\nA condensed summary follows:\n\n<summary>\n${body}\n</summary>`,
    (body: string) =>
      `Here is a summary of the conversation to date:\n\n${body}`,
  ])("keeps a summary whole that quotes the wrappers (%#)", (wrap) => {
    const body =
      "`<summary>Title</summary>` comes first.\nHere is a summary of the conversation to date: none.\nThen `</summary>`.";
    expect(extractSummaryBody(wrap(body))).toBe(body);
  });

  it("falls back to trimmed input when no wrapper is present", () => {
    expect(extractSummaryBody("  hello  ")).toBe("hello");
  });

  it("returns '' for empty input", () => {
    expect(extractSummaryBody("")).toBe("");
  });
});

describe("parseSummarizationEvent", () => {
  it("returns null for non-object input", () => {
    expect(parseSummarizationEvent(null)).toBeNull();
    expect(parseSummarizationEvent(undefined)).toBeNull();
    expect(parseSummarizationEvent("string")).toBeNull();
  });

  it("returns null when summary_message content is missing or non-string", () => {
    expect(parseSummarizationEvent({ cutoff_index: 2 })).toBeNull();
    expect(
      parseSummarizationEvent({ summary_message: { content: 42 } })
    ).toBeNull();
    expect(
      parseSummarizationEvent({ summary_message: { content: "" } })
    ).toBeNull();
  });

  it("normalizes cutoff_index (missing/invalid -> 0)", () => {
    const ev = parseSummarizationEvent({
      summary_message: { content: "body" },
    });
    expect(ev).toEqual({ cutoffIndex: 0, content: "body", filePath: null });
  });

  it("clamps a negative cutoff_index to 0", () => {
    const ev = parseSummarizationEvent({
      summary_message: { content: "body" },
      cutoff_index: -3,
    });
    expect(ev?.cutoffIndex).toBe(0);
  });

  it("passes through file_path when it is a string", () => {
    const ev = parseSummarizationEvent({
      cutoff_index: 5,
      summary_message: { content: "body" },
      file_path: "/conversation_history/tid.md",
    });
    expect(ev).toEqual({
      cutoffIndex: 5,
      content: "body",
      filePath: "/conversation_history/tid.md",
    });
  });

  it("coerces non-string file_path to null", () => {
    const ev = parseSummarizationEvent({
      cutoff_index: 1,
      summary_message: { content: "body" },
      file_path: 42,
    });
    expect(ev?.filePath).toBeNull();
  });
});
