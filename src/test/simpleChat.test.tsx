// @vitest-environment jsdom
//
// Scenario: a fresh chat where the user sends one message, the assistant
// responds, and no interrupts fire. The submit body carries the composer's
// text plus the config/streamMode options useChat pins for every run, and
// once the SDK settles the assistant turn back, both messages surface as the
// visible transcript with no error side-effects.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import type { Message } from "@langchain/langgraph-sdk";
import {
  MockStreamStore,
  clearMockStreamStore,
  installMockStreamStore,
  useMockStreamHook,
} from "@/test/mockUseStream";
import {
  MockClient,
  clearMockClient,
  getActiveMockClient,
  installMockClient,
} from "@/test/mockClient";

vi.mock("@langchain/langgraph-sdk/react", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, useStream: useMockStreamHook };
});

vi.mock("@/providers/ClientProvider", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ClientProvider: ({ children }: { children: React.ReactNode }) => children,
    useClient: () => getActiveMockClient(),
  };
});

vi.mock("nuqs", async () => {
  const react = await import("react");
  return {
    useQueryState: () => react.useState<string | null>(null),
  };
});

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
  },
}));

import { renderChat } from "@/test/renderChat";

describe("simple chat scenario", () => {
  let stream: MockStreamStore;
  let historyRevalidate: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    stream = new MockStreamStore();
    installMockStreamStore(stream);
    installMockClient(new MockClient());
    historyRevalidate = vi.fn();
  });

  afterEach(() => {
    clearMockStreamStore();
    clearMockClient();
    vi.mocked(toast.error).mockClear();
  });

  it("submits the composed message with the pinned run options", () => {
    const { result } = renderChat({
      connected: true,
      onHistoryRevalidate: () => historyRevalidate(),
    });

    act(() => {
      result.current.sendMessage("hi");
    });

    const calls = stream.getSubmitCalls();
    expect(calls).toHaveLength(1);

    // Body carries the composed text as a single human turn with a UUID id.
    const body = calls[0].values as { messages: Message[] };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].type).toBe("human");
    expect(body.messages[0].content).toBe("hi");
    expect(typeof body.messages[0].id).toBe("string");
    expect((body.messages[0].id as string).length).toBeGreaterThan(0);

    // Options carry the pinned run config: subgraph streaming, updates-only
    // stream mode, resumable, continue-on-disconnect. These are the exact
    // knobs that got the SDK 1.6.5+ regression in the first place.
    const opts = calls[0].options as {
      streamSubgraphs: boolean;
      streamMode: string[];
      streamResumable: boolean;
      onDisconnect: string;
      config: {
        configurable: Record<string, unknown>;
      };
    };
    expect(opts.streamSubgraphs).toBe(true);
    expect(opts.streamMode).toEqual(["updates"]);
    expect(opts.streamResumable).toBe(true);
    expect(opts.onDisconnect).toBe("continue");
    // The server layers the assistant's config underneath; the run carries
    // only the model override and the grading marker (sent until the backend
    // is known to lack /goal), so a stale assistant can't override its folder.
    expect(opts.config).toEqual({
      configurable: { rubric_run: { mode: "thread", changes: [] } },
    });
    // Every message clears a /goal request a stopped run left in state.
    expect(calls[0].values).toHaveProperty("goal_request", null);
  });

  it("immediately kicks off a thread-list revalidate on send", () => {
    const { result } = renderChat({
      connected: true,
      onHistoryRevalidate: () => historyRevalidate(),
    });
    act(() => {
      result.current.sendMessage("hi");
    });
    expect(historyRevalidate).toHaveBeenCalledTimes(1);
  });

  it("does not call a chat with no thread settled", () => {
    // `runSettled` compares against the thread the server confirmed; with no
    // thread at all that comparison must not come out true by accident.
    const { result } = renderChat({ connected: true });
    expect(result.current.runSettled).toBe(false);
  });

  it("reflects isLoading transitions from the SDK", () => {
    const { result } = renderChat({ connected: true });
    expect(result.current.isLoading).toBe(false);
    act(() => {
      stream.setLoading(true);
    });
    expect(result.current.isLoading).toBe(true);
    act(() => {
      stream.setLoading(false);
    });
    expect(result.current.isLoading).toBe(false);
  });

  it("surfaces both user and assistant messages after the run settles", () => {
    const { result } = renderChat({ connected: true });

    // Send.
    act(() => {
      result.current.sendMessage("hi");
    });

    // Stream lifecycle: SDK acks the run, streams the assistant reply,
    // then settles. Our mock doesn't merge optimistic values automatically —
    // we push the settled snapshot directly, matching what the real SDK
    // ends up with once the run completes.
    const settled: Message[] = [
      { id: "u1", type: "human", content: "hi" } as Message,
      { id: "a1", type: "ai", content: "hello, human" } as Message,
    ];
    act(() => {
      stream.setLoading(true);
      stream.setMessages(settled);
      stream.setLoading(false);
    });

    expect(result.current.messages).toHaveLength(2);
    expect((result.current.messages[0] as { content: unknown }).content).toBe(
      "hi"
    );
    expect((result.current.messages[1] as { content: unknown }).content).toBe(
      "hello, human"
    );
    expect(result.current.interrupt).toBeUndefined();
  });

  it("stays on the page while its history is loaded, as its first run ends", async () => {
    const { result } = renderChat({ connected: true });
    act(() => {
      result.current.sendMessage("hello there");
    });
    act(() => {
      (stream.getOptions()?.onThreadId as (id: string) => void)("t-new");
      stream.setThreadLoading(true);
    });
    expect(result.current.isThreadLoading).toBe(false);

    // The first run was stopped instead: the next one's end loads it.
    act(() => stream.setThreadLoading(false));
    await waitFor(() => expect(result.current.canSend).toBe(true));
    act(() => {
      expect(result.current.sendMessage("again")).toBe(true);
    });
    act(() => stream.setThreadLoading(true));
    expect(result.current.isThreadLoading).toBe(false);
  });

  it("does not surface an error toast in the happy path", () => {
    const { result } = renderChat({ connected: true });
    act(() => {
      result.current.sendMessage("hi");
      stream.setLoading(true);
      stream.setMessages([
        { id: "u1", type: "human", content: "hi" } as Message,
        { id: "a1", type: "ai", content: "reply" } as Message,
      ]);
      stream.setLoading(false);
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("each sendMessage produces a distinct submit call with a unique id", () => {
    const { result } = renderChat({ connected: true });
    act(() => {
      result.current.sendMessage("first");
    });
    act(() => {
      result.current.sendMessage("second");
    });
    const calls = stream.getSubmitCalls();
    expect(calls).toHaveLength(2);
    const first = (calls[0].values as { messages: Message[] }).messages[0];
    const second = (calls[1].values as { messages: Message[] }).messages[0];
    expect(first.content).toBe("first");
    expect(second.content).toBe("second");
    expect(first.id).not.toBe(second.id);
  });

  it("propagates SDK errors as a toast (onError -> sonner)", () => {
    renderChat({
      connected: true,
      onHistoryRevalidate: () => historyRevalidate(),
    });
    act(() => {
      stream.emitError(new Error("provider quota exceeded"));
    });
    // The onError callback in useChat calls toast.error with the formatted
    // message. This covers the regression that motivated moving the toast
    // out of the swallowed-error path.
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls[0][0]).toContain("quota");
    // onError also revalidates the thread list so a failed run's status
    // update reaches the sidebar.
    expect(historyRevalidate).toHaveBeenCalled();
  });

  it("abortRun during an active run records a stop call and clears loading on next tick", () => {
    const { result } = renderChat({ connected: true });
    // Start a run and confirm we're loading.
    act(() => {
      result.current.sendMessage("hi");
      stream.setLoading(true);
      stream.emitCreated();
    });
    expect(result.current.isLoading).toBe(true);

    // User hits Stop.
    act(() => {
      result.current.abortRun();
    });
    expect(stream.getStopCallCount()).toBe(1);

    // The SDK signals settle after stopping.
    act(() => {
      stream.setLoading(false);
    });
    expect(result.current.isLoading).toBe(false);
  });

  // With `fetchStateHistory` on, a submit that names no checkpoint is sent on
  // the SDK's cached history head, which Stop leaves at the end of the last
  // completed turn: the send would fork the thread and drop the stopped turn.
  // The mock adds no checkpoint itself, so these pin that every submit passes
  // `checkpoint: null` (sdkLatestCheckpoint.test.tsx pins what the SDK does).
  it("sends with checkpoint: null, also after Stop", () => {
    const { result } = renderChat({ connected: true });
    act(() => {
      result.current.sendMessage("apply the edits");
      stream.setLoading(true);
      stream.emitCreated();
    });
    act(() => {
      result.current.abortRun();
      stream.setLoading(false);
    });
    act(() => {
      result.current.sendMessage("hello");
    });
    const calls = stream.getSubmitCalls();
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.options).toHaveProperty("checkpoint", null);
    }
  });

  it("resumes with checkpoint: null", () => {
    const { result } = renderChat({ connected: true });
    act(() => {
      result.current.resumeInterrupt({ decisions: [{ type: "approve" }] });
    });
    const calls = stream.getSubmitCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].options).toHaveProperty("checkpoint", null);
  });

  it("abortRun clears a model-retry toast that is still up", () => {
    const { result } = renderChat({ connected: true });
    act(() => {
      result.current.sendMessage("hi");
      stream.setLoading(true);
      stream.emitCreated();
      stream.emitCustomEvent({
        type: "model_retry",
        attempt: 2,
        wait_seconds: 4,
        reason: "503",
      });
    });
    vi.mocked(toast.dismiss).mockClear();
    act(() => {
      result.current.abortRun();
    });
    const shown = vi.mocked(toast.warning).mock.calls.at(-1)?.[1] as {
      id: string;
    };
    expect(toast.dismiss).toHaveBeenCalledWith(shown.id);
  });

  it("a new message forgets a failed model call from the run before", () => {
    const { result } = renderChat({ connected: true });
    const h1: Message = { id: "h1", type: "human", content: "first" };
    const a1: Message = { id: "a1", type: "ai", content: "kept answer" };
    act(() => {
      stream.setMessages([h1]);
      stream.emitCustomEvent({
        type: "model_call",
        phase: "start",
        call: "c1",
      });
      stream.setMessages([h1, a1]);
      stream.emitCustomEvent({
        type: "model_call",
        phase: "end",
        call: "c1",
        status: "failed",
      });
    });
    act(() => {
      result.current.sendMessage("second");
    });
    act(() => {
      stream.emitCustomEvent({
        type: "model_call",
        phase: "start",
        call: "c2",
      });
    });
    expect(result.current.messages.map((m) => m.id)).toContain("a1");
  });

  it("a resume forgets a failed model call from the run before", () => {
    const { result } = renderChat({ connected: true });
    const h1: Message = { id: "h1", type: "human", content: "first" };
    const a1: Message = { id: "a1", type: "ai", content: "kept answer" };
    act(() => {
      stream.setMessages([h1]);
      stream.emitCustomEvent({
        type: "model_call",
        phase: "start",
        call: "c1",
      });
      stream.setMessages([h1, a1]);
      stream.emitCustomEvent({
        type: "model_call",
        phase: "end",
        call: "c1",
        status: "failed",
      });
    });
    act(() => {
      result.current.resumeInterrupt({ decisions: [{ type: "approve" }] });
    });
    act(() => {
      stream.emitCustomEvent({
        type: "model_call",
        phase: "start",
        call: "c2",
      });
    });
    expect(result.current.messages.map((m) => m.id)).toContain("a1");
  });

  it("abortRun while an interrupt is pending stops the run and suppresses the card", () => {
    const { result } = renderChat({ connected: true });
    act(() => {
      result.current.sendMessage("hi");
      stream.emitCreated();
      stream.setInterrupt({
        value: { action_requests: [{ name: "execute", args: {} }] },
      });
    });
    expect(result.current.interrupt).toBeDefined();

    // User bails out mid-approval: abandon the interrupt and hand control back.
    act(() => {
      result.current.abortRun();
    });
    expect(stream.getStopCallCount()).toBe(1);
    // The on-screen approval is suppressed immediately so the composer unlocks —
    // abortRun marks it resolved rather than waiting on the SDK.
    expect(result.current.interrupt).toBeUndefined();
  });

  it("Stop after Approve does not bounce back to the next tool call's approval", () => {
    // Regression: approve one execute, the agent proposes the NEXT one (its
    // approval arrives via the live stream.interrupt path), then the user hits
    // Stop. The next approval must stay suppressed for the rest of the aborted
    // run — earlier the live-path interrupt slipped past the recovery-poll guard
    // and dropped the user right back onto a fresh approval card.
    const approval = (name: string, id: string) => ({
      id,
      value: { action_requests: [{ name, args: {} }] },
    });
    const { result } = renderChat({ connected: true });

    // First approval shows; user approves; the run resumes.
    act(() => {
      stream.setInterrupt(approval("execute", "int-1"));
    });
    expect(result.current.interrupt).toBeDefined();
    act(() => {
      result.current.resumeInterrupt({ decisions: [{ type: "approve" }] });
      stream.setLoading(true);
      stream.emitCreated();
    });

    // Agent proposes the next tool call — its approval surfaces live.
    act(() => {
      stream.setInterrupt(approval("execute", "int-2"));
    });
    expect(result.current.interrupt).toBeDefined();

    // User hits Stop: the second approval must disappear and stay gone even if
    // the aborted run emits yet another interrupt before it winds down.
    act(() => {
      result.current.abortRun();
    });
    expect(result.current.interrupt).toBeUndefined();
    act(() => {
      stream.setInterrupt(approval("execute", "int-3"));
    });
    expect(result.current.interrupt).toBeUndefined();

    // A genuinely new turn clears the abandon and lets fresh approvals through.
    act(() => {
      result.current.sendMessage("do it differently");
      stream.setInterrupt(approval("execute", "int-4"));
    });
    expect(result.current.interrupt).toBeDefined();
  });
});
