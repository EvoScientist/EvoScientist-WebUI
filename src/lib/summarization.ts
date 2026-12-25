// Conversation-compaction (context summarization) support.
//
// When the backend (deepagents SummarizationMiddleware) compacts the
// conversation to stay under the context window, it does NOT rewrite the
// persisted `messages` — the full history stays intact. Instead it records the
// summary in a private state field `_summarization_event`:
//
//   {
//     cutoff_index: number,          // summarized messages[0:cutoff_index]
//     summary_message: HumanMessage, // additional_kwargs.lc_source="summarization"
//     file_path: string | null,      // offloaded full history (e.g. /conversation_history/<tid>.md)
//   }
//
// langgraph dev exposes this underscore-prefixed key over the SDK (verified on
// the live backend), so the UI can surface the summary as a tidy collapsible
// block instead of letting it flash by mid-stream and vanish.
//
// The summary_message content is wrapped in one of two templates (deepagents
// `_build_new_messages_with_path`):
//
//   "You are in the middle of a conversation that has been summarized.\n\n
//    The full conversation history has been saved to {path} ...\n\n
//    A condensed summary follows:\n\n<summary>\n{body}\n</summary>"
//
//   or, when offload failed:
//
//   "Here is a summary of the conversation to date:\n\n{body}"
//
// `{body}` is the LLM-authored summary (## SESSION INTENT / ## SUMMARY /
// ## ARTIFACTS / ## NEXT STEPS).

export interface SummarizationEvent {
  cutoffIndex: number;
  /** The raw summary message content (wrapper + body). */
  content: string;
  /** Path where the full history was offloaded, or null. */
  filePath: string | null;
}

/**
 * Strip the wrapper templates and return just the LLM-authored summary body
 * (## SESSION INTENT …). Falls back to the trimmed input when no wrapper is
 * recognized.
 */
export function extractSummaryBody(raw: string): string {
  if (!raw) return "";
  // Prefer the explicit <summary>…</summary> region.
  const tagged = raw.match(/<summary>\s*([\s\S]*?)\s*<\/summary>/);
  if (tagged) return tagged[1].trim();
  // "Here is a summary of the conversation to date:\n\n{body}"
  const lead = raw.match(
    /Here is a summary of the conversation to date:\s*([\s\S]*)$/
  );
  if (lead) return lead[1].trim();
  return raw.trim();
}

/**
 * Validate + normalize the raw `_summarization_event` from thread state.
 * Returns null when absent or malformed.
 */
export function parseSummarizationEvent(
  raw: unknown
): SummarizationEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const ev = raw as Record<string, unknown>;
  const sm = ev["summary_message"] as
    | { content?: unknown; additional_kwargs?: Record<string, unknown> }
    | undefined;
  const content = typeof sm?.content === "string" ? sm.content : "";
  if (!content) return null;
  const cutoff = ev["cutoff_index"];
  const filePath = ev["file_path"];
  return {
    cutoffIndex: typeof cutoff === "number" && cutoff >= 0 ? cutoff : 0,
    content,
    filePath: typeof filePath === "string" ? filePath : null,
  };
}
