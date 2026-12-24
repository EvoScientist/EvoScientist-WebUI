import type { Message } from "@langchain/langgraph-sdk";

// `/state` is the root conversation as it is now. A bare `GET /threads/{id}` is
// what the server's last run left: it can lack the results of an unfinished
// step and the turns made in the terminal, or hold a nested run's messages
// instead (a sub-agent's, the goal drafter's, the rubric grader's). So the
// record counts only when it holds the root's first message and is longer.
export function pickThreadMessages(
  stateMessages: unknown,
  recordMessages: unknown
): Message[] | null {
  const state = Array.isArray(stateMessages)
    ? (stateMessages as Message[])
    : null;
  const record = Array.isArray(recordMessages)
    ? (recordMessages as Message[])
    : null;
  // Without the root nothing is known; an empty root anchors nothing, so a
  // record then is another namespace's and the conversation is empty.
  if (!state) return null;
  if (state.length === 0 || !record || record.length === 0) return state;
  const anchor = state[0]?.id;
  if (!anchor) return record;
  return record.length > state.length && record.some((m) => m.id === anchor)
    ? record
    : state;
}
