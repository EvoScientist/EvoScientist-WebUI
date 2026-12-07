// @vitest-environment jsdom
//
// Pins the SDK behaviour useChat relies on to send every run on the thread's
// latest checkpoint. With `fetchStateHistory` on, the real `useStream` sends
// the checkpoint of its cached history head with any submit that names none,
// and that cache is not refreshed after Stop, so a send after Stop would fork
// the thread from before the stopped turn. `checkpoint: null` sends none.
// Runs the real hook (not the mock in mockUseStream.ts) on a fake client.

import { describe, it, expect, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useStream } from "@langchain/langgraph-sdk/react";
import type { Client } from "@langchain/langgraph-sdk";

const THREAD_ID = "t1";
const HEAD = {
  thread_id: THREAD_ID,
  checkpoint_ns: "",
  checkpoint_id: "cp-head",
  checkpoint_map: null,
};

function fakeClient() {
  const streamed: Array<Record<string, unknown>> = [];
  const head = {
    values: { messages: [] },
    next: [],
    tasks: [],
    checkpoint: { ...HEAD },
    parent_checkpoint: null,
    metadata: {},
    created_at: "2026-12-04T00:00:00Z",
  };
  const client = {
    // SDK-internal key `useStream` reads to cache its client; without it the
    // hook fails at render, before any checkpoint is sent.
    "~configHash": "fake",
    threads: {
      getHistory: vi.fn(async () => [structuredClone(head)]),
      getState: vi.fn(async () => structuredClone(head)),
    },
    runs: {
      // eslint-disable-next-line require-yield
      stream: vi.fn(async function* (
        _threadId: string,
        _assistantId: string,
        payload: Record<string, unknown>
      ) {
        streamed.push(payload);
      }),
      cancel: vi.fn(async () => {}),
    },
  };
  return { client: client as unknown as Client, streamed, raw: client };
}

async function renderWithHistory() {
  const fake = fakeClient();
  const hook = renderHook(() =>
    useStream({
      client: fake.client,
      assistantId: "EvoScientist",
      threadId: THREAD_ID,
      fetchStateHistory: true,
    })
  );
  await waitFor(() => expect(fake.raw.threads.getHistory).toHaveBeenCalled());
  await waitFor(() => expect(hook.result.current.history).toHaveLength(1));
  return { ...fake, hook };
}

describe("SDK useStream checkpoint on submit", () => {
  it("sends the cached head's checkpoint when the submit names none", async () => {
    const { hook, streamed } = await renderWithHistory();
    await act(async () => {
      await hook.result.current.submit({ messages: [] });
    });
    expect(streamed).toHaveLength(1);
    expect(streamed[0].checkpoint).toMatchObject({
      checkpoint_id: "cp-head",
    });
  });

  it("sends no checkpoint for checkpoint: null", async () => {
    const { hook, streamed } = await renderWithHistory();
    await act(async () => {
      await hook.result.current.submit({ messages: [] }, { checkpoint: null });
    });
    expect(streamed).toHaveLength(1);
    expect(streamed[0].checkpoint).toBeUndefined();
  });

  it("moves the view to the main line for checkpoint: null", async () => {
    const { hook } = await renderWithHistory();
    act(() => hook.result.current.setBranch("other"));
    expect(hook.result.current.branch).toBe("other");
    await act(async () => {
      await hook.result.current.submit({ messages: [] }, { checkpoint: null });
    });
    expect(hook.result.current.branch).toBe("");
  });
});
