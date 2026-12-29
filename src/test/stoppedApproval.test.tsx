// @vitest-environment jsdom
//
// An approval outlives the run that raised it: the server lists it as pending
// after a stop too. That run, and any that has answered it since, tell the two
// apart: each ended with `success` when it paused and with `interrupted` when
// it was stopped. These tests drive useChat's settled poll against a thread
// that has an approval pending.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, waitFor } from "@testing-library/react";
import type { Message } from "@langchain/langgraph-sdk";
import {
  MockStreamStore,
  clearMockStreamStore,
  installMockStreamStore,
  useMockStreamHook,
} from "@/test/mockUseStream";
import {
  MockClient,
  type MockRun,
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
  return { useQueryState: () => react.useState<string | null>("t-1") };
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

import { renderChat, type ChatContextValue } from "@/test/renderChat";

const messages = [
  { id: "h1", type: "human", content: "run it" },
  {
    id: "a1",
    type: "ai",
    content: "",
    tool_calls: [{ id: "tc1", name: "execute", args: { command: "ls" } }],
  },
] as unknown as Message[];

const approval = (id = "int-1") => ({
  id,
  value: { action_requests: [{ name: "execute", args: { command: "ls" } }] },
});

const CLOSE = {
  values: null,
  asNode: "__end__",
  signal: expect.any(AbortSignal),
};

describe("a pending approval", () => {
  let stream: MockStreamStore;
  let client: MockClient;

  type ServedRun = Omit<MockRun, "run_id"> & { run_id?: string };

  /** When a run was last updated: created, cancelled or ended. */
  const at = (second: number) => `2026-12-24T10:00:0${second}.000000+00:00`;

  const message = { kwargs: { input: { messages: [] } } };
  const answer = { kwargs: { input: null } };
  /** Of the run that has what the page sent last. */
  const sent = () => ({
    kwargs: { input: stream.getSubmitCalls().at(-1)?.values },
  });

  /** The server: `pending` approvals (none: a cut-off turn) and the run, with
   *  those `before` it. `writer` is the run that wrote this state, null for a
   *  terminal's turn, which has none. When it did (`created_at`) only matters
   *  if the server doesn't list it. */
  const serve = (
    run: ServedRun | null,
    pending: unknown[] = [approval()],
    before: MockRun[] = [{ run_id: "run-0", status: "success" }],
    writer: string | null = run?.run_id ?? "run-1",
    created_at = at(2)
  ) => {
    client.setThreadState("t-1", {
      metadata: writer ? { run_id: writer } : {},
      created_at,
      next: ["tools"],
      tasks: [{ interrupts: pending }],
      values: { messages },
    });
    const runs = run ? [{ run_id: "run-1", ...run }, ...before] : [];
    client.setRuns("t-1", ...runs);
    const works = runs.some(({ status }) => /pending|running/.test(status));
    client.setThreadRecord("t-1", { status: works ? "busy" : "interrupted" });
  };

  /** What a sub-agent asks for after ten answers: the run that called it, in
   *  whose state it is, isn't listed any more. */
  const serveEleventh = () => {
    const run = { status: "success", updated_at: at(2), ...answer };
    const answers = Array(10).fill({ ...run, run_id: "run-0b" });
    const caller = { ...run, run_id: "run-0", updated_at: at(1), ...message };
    serve(run, [approval()], [...answers, caller], "run-0");
  };

  beforeEach(() => {
    sessionStorage.clear();
    stream = new MockStreamStore();
    installMockStreamStore(stream);
    client = new MockClient();
    installMockClient(client);
  });

  afterEach(() => {
    vi.useRealTimers();
    clearMockStreamStore();
    clearMockClient();
  });

  /** What the chat shows, which follows the other values a render later. */
  const expectMessages = (chat: ReturnType<typeof renderChat>, ids: string[]) =>
    waitFor(() =>
      expect(chat.result.current.messages.map((m) => m.id)).toEqual(ids)
    );

  /** How the chat treats the approval, once the server's runs are known. */
  const expectOutcome = async (outcome: string) => {
    const { result } = renderChat({ connected: true });
    await waitFor(() => expect(client.runs.list).toHaveBeenCalled());
    await act(async () => {});
    const { interrupt, pauseConfirmed } = result.current;
    if (outcome === "hidden") return expect(interrupt).toBeUndefined();
    expect(interrupt).toEqual(approval());
    expect(pauseConfirmed).toBe(
      { confirmed: true, "left to the user": false }[outcome] ?? null
    );
  };

  /** Time passes, under fake timers. */
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  it("is confirmed when its run ended by pausing on it", async () => {
    serve({ status: "success" });
    const { result } = renderChat({ connected: true });
    await waitFor(() => expect(result.current.interrupt).toEqual(approval()));
    expect(result.current.pauseConfirmed).toBe(true);
    expect(result.current.runSettled).toBe(false);
    expect(client.threads.getState).toHaveBeenCalledTimes(1);
  });

  it("is shown with its messages before its run is known", async () => {
    // The stream ended early: it has neither.
    serve({ status: "success" });
    client.runs.list.mockReturnValue(new Promise(() => {}));
    const chat = renderChat({ connected: true });
    await waitFor(() =>
      expect(chat.result.current.interrupt).toEqual(approval())
    );
    expect(chat.result.current.pauseConfirmed).toBeNull();
    await expectMessages(chat, ["h1", "a1"]);
  });

  it("is hidden when its run was stopped, on the live stream too", async () => {
    // Two sub-agents wait, in another order on the stream than on the server.
    serve({ status: "interrupted" }, [approval(), approval("int-2")]);
    stream.setInterrupt([approval("int-2"), approval()]);
    const chat = renderChat({ connected: true });
    // Until the server has said, it holds the composer and the queue.
    expect(chat.result.current.interrupt).toBeDefined();
    expect(chat.result.current.pauseConfirmed).toBeNull();

    await waitFor(() => expect(chat.result.current.interrupt).toBeUndefined());
    await expectMessages(chat, ["h1", "a1"]);
    // Nothing will answer its call, so that must not spin.
    expect(chat.result.current.runSettled).toBe(true);
    // Another client stopped the run: ending the pause is that client's part.
    expect(client.threads.updateState).not.toHaveBeenCalled();

    // The next run to stream here isn't the stopped one.
    act(() => stream.setInterrupt(approval("int-3")));
    act(() => stream.setLoading(true));
    expect(chat.result.current.interrupt).toEqual(approval("int-3"));
  });

  it("is hidden when only the page's history lists it", async () => {
    // Stopped while the approved command ran: it has been answered.
    serve({ status: "interrupted" }, []);
    const { result } = renderChat({ connected: true });
    await waitFor(() => expect(result.current.runSettled).toBe(true));
    act(() => stream.setInterrupt(approval()));
    expect(result.current.interrupt).toBeUndefined();

    // Not so for one that another client's run has raised since.
    serve({ status: "success" }, [approval("int-2")]);
    act(() => stream.setInterrupt(approval("int-2")));
    await waitFor(() =>
      expect(result.current.interrupt).toEqual(approval("int-2"))
    );
  });

  it.each(["error", "timeout"])(
    "waits for a click when its run ended with %s",
    async (status) => {
      serve({ status });
      const { result } = renderChat({ connected: true });
      await waitFor(() => expect(result.current.interrupt).toBeDefined());
      expect(result.current.pauseConfirmed).toBe(false);
    }
  );

  it("waits for a click when the server knows no run", async () => {
    serve(null);
    const { result } = renderChat({ connected: true });
    await waitFor(() => expect(result.current.pauseConfirmed).toBe(false));
    expect(result.current.interrupt).toBeDefined();
  });

  it.each([
    ["can't be read", () => client.threads.getState],
    ["can't name its run", () => client.runs.list],
    ["can't look its run up", () => client.runs.get],
  ])("waits for a click while the server %s", async (_label, read) => {
    // The SDK has repeated the request for up to half a minute by then.
    vi.useFakeTimers();
    serveEleventh();
    stream.setInterrupt(approval());
    const error = new Error("HTTP 500");
    read().mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    const { result } = renderChat({ connected: true });
    await advance(0);
    expect(result.current.interrupt).toBeDefined();
    expect(result.current.pauseConfirmed).toBe(false);

    await advance(2000);
    expect(result.current.pauseConfirmed).toBe(true);
  });

  it.each([
    [
      "nothing can be read",
      () => client.threads.getState.mockRejectedValue(new Error("HTTP 500")),
    ],
    ["none is pending any more", () => serve({ status: "interrupted" }, [])],
  ])("is asked about 15 times at most when %s", async (_label, arrange) => {
    vi.useFakeTimers();
    arrange();
    renderChat({ connected: true });
    await advance(60_000);
    expect(client.threads.getState).toHaveBeenCalledTimes(15);
  });

  it("is not asked about again for an earlier read that fails late", async () => {
    vi.useFakeTimers();
    serve({ status: "success" });
    let fail!: (error: Error) => void;
    client.threads.getState.mockReturnValueOnce(
      new Promise((_resolve, reject) => (fail = reject))
    );
    const { result } = renderChat({ connected: true });
    act(() => stream.setLoading(true));
    act(() => stream.setLoading(false));
    await advance(0);
    expect(result.current.pauseConfirmed).toBe(true);
    await act(async () => fail(new Error("HTTP 500")));
    expect(result.current.pauseConfirmed).toBe(true);
    await advance(60_000);
    expect(client.threads.getState).toHaveBeenCalledTimes(2);
  });

  it("asks about each approval anew", async () => {
    serve({ status: "success" });
    const { result } = renderChat({ connected: true });
    await waitFor(() => expect(result.current.pauseConfirmed).toBe(true));

    // The next one arrives while the server's word is on the one before.
    client.threads.getState.mockReturnValueOnce(new Promise(() => {}));
    act(() => stream.setInterrupt(approval("int-2")));
    act(() => stream.setLoading(true));
    act(() => stream.setLoading(false));
    expect(result.current.interrupt).toEqual(approval("int-2"));
    expect(result.current.pauseConfirmed).toBeNull();
  });

  it("isn't vouched for by the one answered before it", async () => {
    // Two sub-agents wait, in another order on the stream than on the server.
    serve({ status: "success" }, [approval("int-2"), approval()]);
    stream.setInterrupt([approval(), approval("int-2")]);
    const { result } = renderChat({ connected: true });
    await waitFor(() => expect(result.current.pauseConfirmed).toBe(true));
    expect(result.current.interrupt).toEqual(approval());

    act(() => {
      result.current.resumeInterrupt({
        "int-1": { decisions: [{ type: "approve" }] },
      });
    });
    expect(result.current.interrupt).toEqual(approval("int-2"));
    expect(result.current.pauseConfirmed).toBeNull();
  });

  it("goes by the run as it is after the approval was read", async () => {
    // The stop lands while the thread's state is being read.
    serve({ status: "success" });
    let answer!: () => void;
    const read = client.threads.getState.getMockImplementation()!;
    client.threads.getState.mockImplementationOnce(async (id) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return read(id);
    });
    const chat = renderChat({ connected: true });
    await waitFor(() => expect(client.threads.getState).toHaveBeenCalled());
    client.setRuns("t-1", { run_id: "run-1", status: "interrupted" });
    await act(async () => answer());

    await expectMessages(chat, ["h1", "a1"]);
    expect(chat.result.current.interrupt).toBeUndefined();
  });

  it("is confirmed though messages queued behind its run were stopped, once none is left", async () => {
    vi.useFakeTimers();
    const paused = { run_id: "run-1", status: "success", updated_at: at(2) };
    const stopped = { status: "interrupted", updated_at: at(1) };
    const last = { run_id: "run-3", ...stopped };
    const queued = { run_id: "run-2", status: "pending" };
    serve(last, [approval()], [queued, paused], "run-1");
    const { result } = renderChat({ connected: true });
    await advance(0);
    expect(result.current.pauseConfirmed).toBeNull();

    serve(last, [approval()], [{ ...queued, ...stopped }, paused], "run-1");
    await advance(1000);
    expect(result.current.pauseConfirmed).toBe(true);
    expect(result.current.interrupt).toBeDefined();
  });

  it.each([
    [
      "confirmed",
      "success",
      "a message behind it was stopped in the queue",
      { status: "interrupted", ...message },
    ],
    [
      "confirmed",
      "success",
      "a message after it failed to start",
      { status: "error", ...message },
    ],
    [
      "not confirmed yet",
      "success",
      "a message after it is starting",
      { status: "running", ...message },
    ],
    [
      "confirmed",
      "success",
      "an answer to an earlier one had been stopped, as was a message behind it",
      { status: "interrupted", ...message },
      { status: "interrupted", updated_at: at(0), ...answer },
    ],
    [
      "confirmed",
      "success",
      "another was answered, and that run paused on it",
      { status: "success", ...answer },
    ],
    [
      "hidden",
      "success",
      "it was answered, and that run was stopped",
      { status: "interrupted", ...answer },
    ],
    [
      "hidden",
      "success",
      "one was stopped after it that may have answered it",
      { status: "interrupted" },
    ],
    [
      "hidden",
      "interrupted",
      "a message after it failed to start",
      { status: "error", ...message },
    ],
    [
      "hidden",
      "interrupted",
      "a message after it is starting",
      { status: "running", ...message },
    ],
    // That run ends at once, and writes nothing.
    [
      "hidden",
      "interrupted",
      "one was answered after it that no longer waited",
      { status: "success", ...answer },
    ],
    [
      "left to the user",
      "error",
      "one was answered after it that no longer waited",
      { status: "success", ...answer },
    ],
    [
      "hidden",
      "success",
      "it was answered, that run was stopped, and one was answered that no longer waited",
      { status: "success", ...answer },
      { status: "interrupted", ...answer },
    ],
    [
      "not confirmed yet",
      "success",
      "it was answered, that run was stopped, and one answering it again works",
      { status: "running", ...answer },
      { status: "interrupted", ...answer },
    ],
  ])(
    "is %s when its run ended with %s and %s",
    async (outcome, status, _then, run, between?) => {
      const raiser = { run_id: "run-0", status, updated_at: at(1), ...message };
      const before = between
        ? [{ run_id: "run-0b", updated_at: at(2), ...between }, raiser]
        : [raiser];
      serve({ updated_at: at(3), ...run }, [approval()], before, "run-0");
      await expectOutcome(outcome);
    }
  );

  it("is confirmed however often its sub-agent has asked before", async () => {
    serveEleventh();
    await expectOutcome("confirmed");
  });

  describe.each([
    ["a terminal's turn", null],
    // Killed before it had saved it.
    ["a run that the server has lost", "run-9"],
  ])("raised by %s", (_which, writer) => {
    it.each([
      ["left to the user", "the last run was stopped", "interrupted", message],
      ["left to the user", "the last run had paused", "success", message],
      ["left to the user", "an answer was stopped", "interrupted", answer],
    ])("is %s though %s before that", async (outcome, _what, status, sent) => {
      serve({ status, updated_at: at(1), ...sent }, [approval()], [], writer);
      await expectOutcome(outcome);
    });

    it.each([
      [
        "left to the user",
        "a message was stopped in the queue",
        "interrupted",
        message,
      ],
      [
        "left to the user",
        "one was answered that no longer waited",
        "success",
        answer,
      ],
      ["not confirmed yet", "a message is starting", "running", message],
      ["not confirmed yet", "its answer works", "running", answer],
      ["hidden", "its answer was stopped", "interrupted", answer],
    ])("is %s when %s after that", async (outcome, _what, status, sent) => {
      serve({ status, updated_at: at(3), ...sent }, [approval()], [], writer);
      await expectOutcome(outcome);
    });
  });

  // Without an id, the server would answer with the whole list.
  it("looks for no single run when a terminal's turn raised it", async () => {
    serve(null, [approval()], [], null);
    await expectOutcome("left to the user");
    expect(client.runs.get).not.toHaveBeenCalled();
  });

  /** Has a message replace the state after it was read, before the runs are. */
  const replaceMeanwhile = (...next: Parameters<typeof serve>) => {
    const read = client.runs.list.getMockImplementation()!;
    client.runs.list.mockImplementationOnce(async (id) => {
      serve(...next);
      return read(id);
    });
  };

  it.each([
    ["a message", "interrupted", message, "run-0"],
    ["its answer", "success", answer, "run-0"],
    // Which has no run.
    ["a message to a terminal's turn", "success", message, null],
  ])(
    "gives way to the next one when %s led to that just after it was read",
    async (_what, status, sent, writer) => {
      const raiser = { run_id: "run-0", status, updated_at: at(1), ...message };
      const next = { status: "success", updated_at: at(2), ...sent };
      serve({ status: "running", ...sent }, [approval()], [raiser], writer);
      replaceMeanwhile(next, [approval("int-2")], [raiser]);
      const { result } = renderChat({ connected: true });
      await waitFor(() => expect(result.current.pauseConfirmed).toBe(true));
      await act(async () => {});
      expect(result.current.interrupt).toEqual(approval("int-2"));
      expect(client.threads.getState).toHaveBeenCalledTimes(2);
    }
  );

  it("gives way each time that another run has ended since it was read", async () => {
    const run = (n: number) => {
      const run_id = `run-${n}`;
      return { run_id, status: "success", updated_at: at(n), ...message };
    };
    serve(run(1), [approval("int-1")], [run(0)]);
    replaceMeanwhile(run(2), [approval("int-2")], [run(1), run(0)]);
    const read = client.threads.getState.getMockImplementation()!;
    const { result } = renderChat({ connected: true });
    client.threads.getState.mockImplementationOnce(async (id) => {
      const state = await read(id);
      replaceMeanwhile(run(3), [approval("int-3")], [run(2), run(1)]);
      return state;
    });
    await waitFor(() => expect(result.current.pauseConfirmed).toBe(true));
    await act(async () => {});
    expect(result.current.interrupt).toEqual(approval("int-3"));
  });

  it("is not read along with a request that was already under way", async () => {
    // The SDK answers a read without a signal with one that is still out.
    const read = client.threads.getState.getMockImplementation()!;
    let out: ReturnType<typeof read> | undefined;
    client.threads.getState.mockImplementation((id, _checkpoint, options) =>
      options?.signal ? read(id) : (out ??= read(id))
    );
    const raiser = { run_id: "run-0", status: "success", updated_at: at(1) };
    serve(raiser, [approval()], [], "run-0");
    void client.threads.getState("t-1");
    const next = { status: "success", updated_at: at(2), ...message };
    serve(next, [approval("int-2")], [raiser]);
    const { result } = renderChat({ connected: true });
    await waitFor(() => expect(result.current.pauseConfirmed).toBe(true));
    expect(result.current.interrupt).toEqual(approval("int-2"));
  });

  it.each([
    [
      "none waited before",
      () => {
        serve({ status: "success" }, []);
        client.setThreadRecord("t-1", { status: "busy" });
      },
    ],
    [
      "the server couldn't be read before",
      () => {
        serve({ status: "success" });
        client.threads.getState.mockRejectedValueOnce(new Error("HTTP 500"));
      },
    ],
  ])(
    "is not left to the user while its run is looked up, though %s",
    async (_what, arrange) => {
      vi.useFakeTimers();
      arrange();
      const { result } = renderChat({ connected: true });
      await advance(0);
      expect(result.current.interrupt).toBeUndefined();

      serve({ status: "success" });
      client.runs.list.mockReturnValue(new Promise(() => {}));
      await advance(1000);
      expect(result.current.interrupt).toEqual(approval());
      expect(result.current.pauseConfirmed).toBeNull();
    }
  );

  it("stays with the user while its run is looked up once more", async () => {
    vi.useFakeTimers();
    serve({ status: "success" });
    client.runs.list.mockRejectedValueOnce(new Error("HTTP 500"));
    client.runs.list.mockReturnValueOnce(new Promise(() => {}));
    const { result } = renderChat({ connected: true });
    await advance(1000);
    expect(client.runs.list).toHaveBeenCalledTimes(2);
    expect(result.current.interrupt).toEqual(approval());
    expect(result.current.pauseConfirmed).toBe(false);
  });

  it("goes away when the server has dropped it for a newer run", async () => {
    serve({ status: "running" }, []);
    const { result } = renderChat({ connected: true });
    act(() => stream.setLoading(true));
    act(() => stream.emitCreated({ run_id: "run-1", thread_id: "t-1" }));
    act(() => stream.setInterrupt(approval()));
    serve({ run_id: "run-2", status: "running" }, []);
    act(() => stream.setLoading(false));
    expect(result.current.interrupt).toBeDefined();
    await waitFor(() => expect(result.current.interrupt).toBeUndefined());
  });

  describe("while its run still works", () => {
    beforeEach(() => vi.useFakeTimers());

    it.each(["pending", "running"])(
      "is shown, and confirmed once the %s run pauses",
      async (status) => {
        serve({ status });
        const { result } = renderChat({ connected: true });
        await advance(0);
        expect(result.current.interrupt).toEqual(approval());
        expect(result.current.pauseConfirmed).toBeNull();

        serve({ status: "success" });
        await advance(1000);
        expect(result.current.pauseConfirmed).toBe(true);
      }
    );

    it("is followed when only the stream lists it yet", async () => {
      serve({ status: "running" }, []);
      const { result } = renderChat({ connected: true });
      act(() => stream.setLoading(true));
      act(() => stream.emitCreated({ run_id: "run-1", thread_id: "t-1" }));
      act(() => stream.setInterrupt(approval()));
      act(() => stream.setLoading(false));
      await advance(30_000);
      expect(result.current.interrupt).toBeDefined();
      expect(result.current.pauseConfirmed).toBeNull();

      serve({ status: "success" });
      await advance(10_000);
      expect(result.current.pauseConfirmed).toBe(true);
    });

    it("goes away when the run is stopped", async () => {
      serve({ status: "running" });
      const { result } = renderChat({ connected: true });
      await advance(0);
      expect(result.current.interrupt).toBeDefined();

      serve({ status: "interrupted" });
      await advance(1000);
      expect(result.current.interrupt).toBeUndefined();
    });

    it.each(["before", "after"])(
      "goes away when it is answered in another tab, %s the stream lists it",
      async (when) => {
        const list = () => act(() => stream.setInterrupt(approval()));
        serve({ status: "running" });
        const { result } = renderChat({ connected: true });
        if (when === "after") list();
        await advance(0);
        expect(result.current.interrupt).toBeDefined();

        serve({ run_id: "run-2", status: "running" }, []);
        if (when === "before") list();
        await advance(1000);
        expect(result.current.interrupt).toBeUndefined();
      }
    );

    it("isn't brought back by a read under way when it is answered", async () => {
      serve({ status: "running" });
      const { result } = renderChat({ connected: true });
      await advance(0);
      const read = client.threads.getState.getMockImplementation()!;
      let answer!: () => void;
      client.threads.getState.mockImplementationOnce(async (id) => {
        await new Promise<void>((resolve) => (answer = resolve));
        return read(id);
      });
      await advance(1000);
      act(() => {
        result.current.resumeInterrupt({
          "int-1": { decisions: [{ type: "approve" }] },
        });
      });
      expect(result.current.interrupt).toBeUndefined();
      await act(async () => answer());
      expect(result.current.interrupt).toBeUndefined();
    });

    it("is not asked about once the chat is left", async () => {
      serve({ status: "running" });
      const chat = renderChat({ connected: true });
      await advance(0);
      chat.unmount();
      await advance(60_000);
      expect(client.threads.getState).toHaveBeenCalledTimes(1);
    });

    it("is confirmed however long the run takes, asked ever more rarely", async () => {
      serve({ status: "running" });
      const { result } = renderChat({ connected: true });
      await advance(60_000);
      const asked = client.threads.getState.mock.calls.length;
      await advance(60_000);
      expect(client.threads.getState.mock.calls.length - asked).toBe(6);

      serve({ status: "success" });
      await advance(10_000);
      expect(result.current.pauseConfirmed).toBe(true);
      // Answered: nothing left to ask.
      const settled = client.threads.getState.mock.calls.length;
      await advance(60_000);
      expect(client.threads.getState).toHaveBeenCalledTimes(settled);
    });
  });

  describe("after Stop on this page", () => {
    /** Stop while run-1 streams; `run` is what the server has when it settles. */
    const stopRun = (
      run: ServedRun,
      pending?: unknown[],
      before?: MockRun[],
      writer?: string | null
    ) => {
      serve({ status: "running" }, pending);
      const chat = renderChat({ connected: true });
      act(() => stream.setLoading(true));
      // The stream lists sub-agents' prompts too, the server's state doesn't.
      const prompt = { id: "sub-h1", type: "human", content: "List them" };
      act(() => stream.setMessages([...messages, prompt] as Message[]));
      act(() => stream.emitCreated({ run_id: "run-1", thread_id: "t-1" }));
      act(() => chat.result.current.abortRun());
      serve(run, pending, before, writer);
      act(() => stream.setLoading(false));
      return chat;
    };

    /** The server turns down the run this page has just asked for. */
    const refuse = () =>
      act(() => {
        stream.setError({ status: 422 });
        stream.setLoading(false);
      });

    /** Of each request to close it: the SDK repeats one that failed, unless
     *  its signal is aborted. */
    const givenUp = () =>
      client.threads.updateState.mock.calls.map(
        ([, { signal }]) => signal?.aborted
      );

    it("is hidden, though the stream still delivers it", () => {
      serve({ status: "running" });
      const { result } = renderChat({ connected: true });
      act(() => stream.setLoading(true));
      act(() => result.current.abortRun());
      act(() => stream.setInterrupt(approval()));
      expect(result.current.interrupt).toBeUndefined();
    });

    it.each([
      ["the run was cancelled", "interrupted"],
      // A cancel does nothing to a run that has just paused.
      ["the run had paused by itself", "success"],
    ])("is closed on the server when %s", async (_label, status) => {
      const chat = stopRun({ status });
      expect(chat.result.current.interrupt).toBeUndefined();
      await waitFor(() =>
        expect(client.threads.updateState).toHaveBeenCalledWith("t-1", CLOSE)
      );
      await expectMessages(chat, ["h1", "a1"]);

      // Once, after a single read (the other one is from before the run).
      await new Promise((resolve) => setTimeout(resolve, 1300));
      expect(client.threads.updateState).toHaveBeenCalledTimes(1);
      expect(client.threads.getState).toHaveBeenCalledTimes(2);
      expect(chat.result.current.interrupt).toBeUndefined();
      expect(chat.result.current.runSettled).toBe(true);
    });

    it("is closed only after the run has ended", async () => {
      const { result } = stopRun({ status: "running" });
      await waitFor(() => expect(client.runs.list).toHaveBeenCalled());
      await act(async () => {});
      expect(result.current.interrupt).toBeUndefined();
      expect(client.threads.updateState).not.toHaveBeenCalled();

      serve({ status: "interrupted" });
      await waitFor(
        () => expect(client.threads.updateState).toHaveBeenCalledTimes(1),
        { timeout: 3000 }
      );
    });

    it("is closed on the next try when the server refuses, however long the run took", async () => {
      vi.useFakeTimers();
      client.threads.updateState.mockRejectedValueOnce(new Error("HTTP 409"));
      const { result } = stopRun({ status: "running" });
      await advance(300_000);
      serve({ status: "interrupted" });
      await advance(20_000);
      expect(client.threads.updateState).toHaveBeenCalledTimes(2);
      expect(result.current.interrupt).toBeUndefined();
    });

    it("is closed when the run goes on and pauses on it only later", async () => {
      vi.useFakeTimers();
      // It waits behind another client's, which has written nothing yet.
      const { result } = stopRun(
        { status: "pending" },
        [],
        [{ run_id: "run-0", status: "running" }]
      );
      client.setThreadState("t-1", { next: [], tasks: [], values: {} });
      await advance(60_000);
      // It has started, but the state is still that of a terminal's turn.
      serve({ status: "running" }, [], undefined, null);
      await advance(60_000);
      serve({ status: "running" }, []);
      await advance(60_000);
      serve({ status: "success" });
      await advance(10_000);
      expect(client.threads.updateState).toHaveBeenCalledTimes(1);
      expect(result.current.interrupt).toBeUndefined();
    });

    it("is closed even when the chat is left meanwhile", async () => {
      vi.useFakeTimers();
      const chat = stopRun({ status: "running" });
      await advance(0);
      chat.unmount();
      serve({ status: "success" });
      await advance(1000);
      expect(client.threads.updateState).toHaveBeenCalledTimes(1);
    });

    it("is closed even when the chat is left before the stream has ended", async () => {
      // The stream reads the thread's history once the run is over.
      vi.useFakeTimers();
      serve({ status: "success" });
      const chat = renderChat({ connected: true });
      act(() => stream.setLoading(true));
      act(() => stream.emitCreated({ run_id: "run-1", thread_id: "t-1" }));
      act(() => chat.result.current.abortRun());
      chat.unmount();
      await advance(0);
      expect(client.threads.updateState).toHaveBeenCalledTimes(1);
    });

    it("is not closed by a late repeat of an earlier request", async () => {
      stopRun({ status: "interrupted" });
      await waitFor(() => expect(givenUp()).toEqual([false]));
      // The thread's history comes in and lists it: asked and closed anew.
      act(() => stream.setInterrupt(approval()));
      await waitFor(() => expect(givenUp()).toEqual([true, false]));
    });

    it("is closed only once the server names its run", async () => {
      const { result } = stopRun({ status: "success" });
      client.runs.list.mockRejectedValueOnce(new Error("HTTP 500"));
      await waitFor(() => expect(client.runs.list).toHaveBeenCalledWith("t-1"));
      await act(async () => {});
      expect(result.current.interrupt).toBeUndefined();
      // It may be a newer run's.
      expect(client.threads.updateState).not.toHaveBeenCalled();
      await waitFor(
        () => expect(client.threads.updateState).toHaveBeenCalledTimes(1),
        { timeout: 3000 }
      );
    });

    it.each([
      ["a newer run raised it", { run_id: "run-2", status: "success" }],
      [
        "the stopped run was queued behind the one that raised it",
        { status: "interrupted", updated_at: at(1) },
        [
          { run_id: "run-0b", status: "interrupted", updated_at: at(1) },
          { run_id: "run-0", status: "success", updated_at: at(2) },
        ],
        "run-0",
      ],
      [
        "the stopped run was cancelled just after the one ahead of it raised it",
        { status: "interrupted", updated_at: at(2), ...message },
        [{ run_id: "run-0", status: "success", updated_at: at(1), ...message }],
        "run-0",
      ],
    ])(
      "is shown, and left alone, when %s",
      async (_when, run, before?, writer?) => {
        const { result } = stopRun(run, [approval()], before, writer);
        await waitFor(() => expect(result.current.interrupt).toBeDefined());
        expect(result.current.pauseConfirmed).toBe(true);
        expect(result.current.runSettled).toBe(false);
        expect(client.threads.updateState).not.toHaveBeenCalled();
      }
    );

    it("is left to the user when a terminal's turn has raised it since", async () => {
      const run = { status: "interrupted", updated_at: at(1), ...message };
      const { result } = stopRun(run, [approval()], [], null);
      await waitFor(() => expect(result.current.interrupt).toBeDefined());
      expect(result.current.pauseConfirmed).toBe(false);
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });

    it("is left to the user when a terminal's turn has raised it, and the server refused the only message", async () => {
      serve(null, [], [], null);
      const { result } = renderChat({ connected: true });
      await waitFor(() => expect(result.current.canSend).toBe(true));
      act(() => {
        expect(result.current.sendMessage("never mind")).toBe(true);
      });
      act(() => stream.setLoading(true));
      act(() => result.current.abortRun());
      serve(null, [approval()], [], null);
      refuse();
      await waitFor(() => expect(result.current.interrupt).toBeDefined());
      expect(result.current.pauseConfirmed).toBe(false);
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });

    /** A terminal's turn raised it: it is answered here, and that stopped. */
    const stopAnswer = async (run: ServedRun | null) => {
      serve(run, [approval()], [], null);
      const chat = renderChat({ connected: true });
      await waitFor(() =>
        expect(chat.result.current.pauseConfirmed).toBe(false)
      );
      act(() => {
        chat.result.current.resumeInterrupt({
          "int-1": { decisions: [{ type: "approve" }] },
        });
      });
      act(() => stream.setLoading(true));
      act(() => chat.result.current.abortRun());
      return chat;
    };

    it.each([
      ["closed", "none", () => serve(null, [approval()], [], null)],
      [
        "left to the user",
        "another",
        () => serve(null, [approval("int-2")], [], null, at(3)),
      ],
    ])(
      "is %s on the next page when the terminal has raised %s since",
      async (outcome, _what, serveNext) => {
        const { unmount } = await stopAnswer(null);
        client.threads.getState.mockReturnValue(new Promise(() => {}));
        unmount();
        stream = new MockStreamStore();
        installMockStreamStore(stream);
        client = new MockClient();
        installMockClient(client);
        serveNext();
        const { result } = renderChat({ connected: true });
        if (outcome === "closed") {
          await waitFor(() =>
            expect(client.threads.updateState).toHaveBeenCalledWith(
              "t-1",
              CLOSE
            )
          );
          expect(result.current.interrupt).toBeUndefined();
          return;
        }
        await waitFor(() =>
          expect(result.current.interrupt).toEqual(approval("int-2"))
        );
        await act(async () => {});
        expect(result.current.pauseConfirmed).toBe(false);
        expect(client.threads.updateState).not.toHaveBeenCalled();
      }
    );

    it("is left to the user when the terminal has raised another since, and the server refused the answer", async () => {
      const { result } = await stopAnswer(null);
      serve(null, [approval("int-2")], [], null, at(3));
      refuse();
      await waitFor(() =>
        expect(result.current.interrupt).toEqual(approval("int-2"))
      );
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });

    it.each([
      ["no run", null],
      ["an earlier run", { status: "success", updated_at: at(1), ...message }],
    ])(
      "is closed when a terminal's was answered first, and the server refused that and lists %s",
      async (_what, run) => {
        const { result } = await stopAnswer(run);
        refuse();
        await waitFor(() =>
          expect(client.threads.updateState).toHaveBeenCalledWith("t-1", CLOSE)
        );
        expect(result.current.interrupt).toBeUndefined();
      }
    );

    it.each([
      [
        "the server has lost its run",
        { run_id: "run-0", status: "success", updated_at: at(1), ...message },
        "run-1",
      ],
      [
        "it was a terminal's, answered here, and that run stopped",
        { status: "interrupted", updated_at: at(3), ...answer },
        null,
      ],
    ])("is closed when %s", async (_what, run, writer) => {
      const { result } = stopRun(run, [approval()], [], writer);
      await waitFor(() =>
        expect(client.threads.updateState).toHaveBeenCalledWith("t-1", CLOSE)
      );
      expect(result.current.interrupt).toBeUndefined();
    });

    it.each([
      [
        "a newer message",
        "is left alone",
        "run-2",
        "success",
        approval("int-2"),
      ],
      ["the stopped message", "stays away", "run-1", "interrupted", undefined],
    ])(
      "when %s has replaced it just after it was read %s",
      async (_which, _outcome, run_id, status, next) => {
        vi.useFakeTimers();
        const raiser = { run_id: "run-0", updated_at: at(1), ...message };
        const before = [{ status: "success", ...raiser }];
        const run = {
          run_id,
          status: "pending",
          updated_at: at(2),
          ...message,
        };
        const { result } = stopRun(run, [approval()], before, "run-0");
        await advance(0);
        expect(result.current.interrupt).toBeUndefined();

        replaceMeanwhile(
          { ...run, status },
          next ? [next] : [],
          before,
          run_id
        );
        await advance(1000);
        expect(result.current.interrupt).toEqual(next);
        expect(result.current.pauseConfirmed).toBe(!!next);
        expect(client.threads.updateState).not.toHaveBeenCalled();
      }
    );

    it.each([
      ["was stopped", "interrupted", "run-1"],
      ["was starting", "running", "run-1"],
      // Not even its first state was there when the approvals were read.
      ["was starting, all since the last read", "running", "run-0"],
    ])(
      "is closed though its run raised it only while a message behind that %s",
      async (_what, status, writer) => {
        vi.useFakeTimers();
        const { result } = stopRun({ status: "running" }, [], [], writer);
        const older = { run_id: "run-0", status: "success", ...message };
        const paused = { ...older, run_id: "run-1", updated_at: at(1) };
        const behind = { run_id: "run-2", updated_at: at(2), ...message };
        const before = [paused, { ...older, updated_at: at(0) }];
        replaceMeanwhile({ ...behind, status }, [approval()], before, "run-1");
        await advance(0);
        expect(result.current.interrupt).toBeUndefined();

        const stopped = { ...behind, status: "interrupted" };
        serve(stopped, [approval()], before, "run-1");
        await advance(1000);
        expect(result.current.interrupt).toBeUndefined();
        expect(client.threads.updateState).toHaveBeenCalledWith("t-1", CLOSE);
      }
    );

    it.each([
      [
        "it was answered here, and that run stopped",
        { status: "interrupted", ...answer },
        "run-0",
      ],
      [
        "its run was stopped, and another client answered one that no longer waited",
        { run_id: "run-2", status: "success", ...answer },
        "run-1",
      ],
    ])("is closed when %s", async (_what, run, run_id) => {
      const raiser = { run_id, status: "success", updated_at: at(1) };
      const before = [{ ...raiser, ...message }];
      const newest = { updated_at: at(2), ...run };
      const { result } = stopRun(newest, [approval()], before, run_id);
      await waitFor(() =>
        expect(client.threads.updateState).toHaveBeenCalledWith("t-1", CLOSE)
      );
      expect(result.current.interrupt).toBeUndefined();
    });

    it("is closed though the server has marked its task as cancelled", async () => {
      // So it does when Stop comes while the approved command works.
      vi.useFakeTimers();
      const raiser = { run_id: "run-0", status: "success", updated_at: at(1) };
      const run = { status: "interrupted", updated_at: at(2), ...answer };
      const { result } = stopRun(run, [], [{ ...raiser, ...message }], "run-0");
      client.setThreadState("t-1", {
        metadata: { run_id: "run-0" },
        next: ["tools"],
        tasks: [{ interrupts: [approval()], error: "CancelledError()" }],
        values: { messages },
      });
      await advance(60_000);
      expect(result.current.interrupt).toBeUndefined();
      expect(client.threads.updateState).toHaveBeenCalledTimes(1);
      expect(client.threads.updateState).toHaveBeenCalledWith("t-1", CLOSE);
    });

    it.each([
      ["message sent next failed to start", "error", message, "run-1"],
      [
        "message sent next was cancelled in the queue",
        "interrupted",
        message,
        "run-1",
      ],
      [
        "next two were, the first one with Stop",
        "interrupted",
        message,
        "run-1",
        ["run-2", "run-3"],
      ],
      // The stopped run had answered one of two that another client's raised.
      [
        "message sent next failed to start, and one of two waits",
        "error",
        answer,
        "run-0",
      ],
    ])(
      "is closed later when the %s",
      async (_what, status, sent, writer, next = ["run-2"]) => {
        // The queue goes on as soon as the stream has ended.
        const read = client.runs.list.getMockImplementation()!;
        client.runs.list.mockReturnValue(new Promise(() => {}));
        const raiser = {
          run_id: "run-0",
          status: "success",
          updated_at: at(0),
        };
        const paused = { status: "success", updated_at: at(1), ...sent };
        const before: MockRun[] = [{ ...raiser, ...message }];
        const { result } = stopRun(paused, [approval()], before, writer);
        await waitFor(() => expect(client.runs.list).toHaveBeenCalled());
        await waitFor(() => expect(result.current.canSend).toBe(true));
        next.forEach((run_id, i) => {
          if (i > 0) act(() => result.current.abortRun());
          if (i > 0) act(() => stream.setLoading(false));
          act(() => {
            expect(result.current.sendMessage("never mind")).toBe(true);
          });
          act(() => stream.setLoading(true));
          act(() => stream.emitCreated({ run_id, thread_id: "t-1" }));
        });
        client.runs.list.mockImplementation(read);
        before.unshift({ run_id: "run-1", ...paused });
        const last = { run_id: next.at(-1), status, updated_at: at(2) };
        serve({ ...last, ...message }, [approval()], before, writer);
        act(() => stream.setLoading(false));
        await waitFor(() =>
          expect(client.threads.updateState).toHaveBeenCalledWith("t-1", CLOSE)
        );
        expect(result.current.interrupt).toBeUndefined();
      }
    );

    it.each([
      ["", "run-1"],
      [", and a terminal's turn raised it", null],
    ])(
      "stays away when a run queued behind the stopped one comes next%s",
      async (_what, writer) => {
        vi.useFakeTimers();
        const before = [{ run_id: "run-1", status: "interrupted" }];
        const next = { run_id: "run-2", status: "pending" };
        const { result } = stopRun(next, [approval()], before, writer);
        act(() => stream.setInterrupt(approval()));
        await advance(0);
        expect(result.current.interrupt).toBeUndefined();

        // It has started, but written nothing yet.
        serve({ ...next, status: "running" }, [approval()], before, writer);
        await advance(1000);
        expect(result.current.interrupt).toBeUndefined();

        serve({ ...next, status: "running" }, [], before);
        await advance(2000);
        expect(result.current.interrupt).toBeUndefined();
        expect(result.current.runSettled).toBe(false);
        await advance(60_000);
        expect(result.current.interrupt).toBeUndefined();
        expect(client.threads.updateState).not.toHaveBeenCalled();
      }
    );

    it.each([
      ["newer run", { run_id: "run-2", status: "running" }],
      [
        "run the stopped one was queued behind",
        { status: "interrupted", updated_at: at(2) },
        [{ run_id: "run-0", status: "running", updated_at: at(1) }],
        "run-0",
      ],
    ])(
      "leaves the calls of a %s running",
      async (_which, run, before?, writer?) => {
        const { result } = stopRun(run, [], before, writer);
        // One answered before the stop, in the history the stream has.
        act(() => stream.setInterrupt(approval()));
        expect(result.current.runSettled).toBe(true);
        await waitFor(() => expect(result.current.runSettled).toBe(false));
        expect(result.current.interrupt).toBeUndefined();
      }
    );

    it.each([
      ["was stopped as well", true],
      // Its stream ended early, and it paused before the Stop reached it.
      ["was still at work", false],
    ])(
      "is closed when an earlier run of this page raised it, which %s",
      async (_what, stopped) => {
        serve({ status: "running" }, []);
        const { result } = renderChat({ connected: true });
        act(() => stream.setLoading(true));
        act(() => stream.emitCreated({ run_id: "run-1", thread_id: "t-1" }));
        if (stopped) act(() => result.current.abortRun());
        act(() => stream.setLoading(false));
        await act(async () => {});
        act(() => {
          expect(result.current.sendMessage("never mind")).toBe(true);
        });
        act(() => stream.setLoading(true));
        act(() => stream.emitCreated({ run_id: "run-2", thread_id: "t-1" }));
        act(() => result.current.abortRun());
        serve(
          { run_id: "run-2", status: "interrupted", updated_at: at(1) },
          [approval()],
          [{ run_id: "run-1", status: "success", updated_at: at(2) }],
          "run-1"
        );
        act(() => stream.setLoading(false));

        await waitFor(() =>
          expect(client.threads.updateState).toHaveBeenCalledWith("t-1", CLOSE)
        );
        expect(result.current.interrupt).toBeUndefined();
      }
    );

    it("is closed when Stop came before the page had its run's id", async () => {
      serve({ status: "running" });
      const { result } = renderChat({ connected: true });
      // Of the turn before; useStream forgets a run that failed only later.
      act(() => stream.emitCreated({ run_id: "run-0", thread_id: "t-1" }));
      sessionStorage.setItem("lg:stream:t-1", "run-0");
      await waitFor(() => expect(result.current.interrupt).toBeDefined());
      act(() => {
        expect(result.current.sendMessage("run it")).toBe(true);
      });
      act(() => stream.setLoading(true));
      act(() => result.current.abortRun());
      serve({ status: "success", ...sent() });
      act(() => stream.setLoading(false));

      await waitFor(() =>
        expect(client.threads.updateState).toHaveBeenCalledWith("t-1", CLOSE)
      );
      expect(result.current.interrupt).toBeUndefined();
    });

    it.each([
      ["still works", "running", []],
      ["has paused", "success", [approval()]],
    ])(
      "is closed when that run goes on and %s when the page looks, though a message behind it was stopped",
      async (_what, status, pending) => {
        vi.useFakeTimers();
        serve({ status: "success" }, []);
        const { result } = renderChat({ connected: true });
        await advance(0);
        act(() => {
          expect(result.current.sendMessage("run it")).toBe(true);
        });
        act(() => stream.setLoading(true));
        act(() => result.current.abortRun());
        const run = { run_id: "run-2", updated_at: at(3), ...sent() };
        const behind = { run_id: "run-3", updated_at: at(2), ...message };
        const stopped = { ...behind, status: "interrupted" };
        serve(stopped, pending, [{ ...run, status }], "run-2");
        act(() => stream.setLoading(false));
        await advance(0);

        serve(stopped, [approval()], [{ ...run, status: "success" }], "run-2");
        await advance(1000);
        expect(result.current.interrupt).toBeUndefined();
        expect(client.threads.updateState).toHaveBeenCalledWith("t-1", CLOSE);
      }
    );

    it("is left alone when Stop came before the page had its run's id, just after another run raised it", async () => {
      serve({ status: "running" });
      const { result } = renderChat({ connected: true });
      await waitFor(() => expect(result.current.interrupt).toBeDefined());
      act(() => {
        expect(result.current.sendMessage("run it")).toBe(true);
      });
      act(() => stream.setLoading(true));
      act(() => result.current.abortRun());
      const stopped = { status: "interrupted", updated_at: at(2), ...message };
      const raiser = { run_id: "run-0", status: "success", updated_at: at(1) };
      serve(stopped, [approval()], [{ ...raiser, ...message }], "run-0");
      act(() => stream.setLoading(false));

      await waitFor(() => expect(result.current.pauseConfirmed).toBe(true));
      expect(result.current.interrupt).toEqual(approval());
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });

    it("is told from a newer run's when Stop came before the page had its run's id", async () => {
      serve({ status: "running" });
      const { result } = renderChat({ connected: true });
      await waitFor(() => expect(result.current.interrupt).toBeDefined());
      act(() => {
        expect(result.current.sendMessage("run it")).toBe(true);
      });
      act(() => stream.setLoading(true));
      act(() => result.current.abortRun());
      serve({ status: "running", ...sent() });
      act(() => stream.setLoading(false));
      await act(async () => {});
      expect(result.current.interrupt).toBeUndefined();

      serve({ run_id: "run-2", status: "success" });
      await waitFor(() => expect(result.current.interrupt).toBeDefined(), {
        timeout: 3000,
      });
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });

    it.each([
      ["it was answered first, and the server refused that", "refused"],
      ["it was answered first, and the chat was left", "left"],
      ["the one beside it was answered first, and that ran", "ran"],
    ])("is closed when %s", async (_what, end) => {
      vi.useFakeTimers();
      // Both are from before the page was opened. A message sent since then
      // never left the queue.
      const raiser = { run_id: "run-0", status: "success", updated_at: at(1) };
      const before = [{ ...raiser, ...message }];
      const queued = { status: "interrupted", updated_at: at(2), ...message };
      serve(queued, [approval("int-2"), approval()], before, "run-0");
      const { result, unmount } = renderChat({ connected: true });
      await advance(0);
      expect(result.current.interrupt).toEqual(approval());
      act(() => {
        result.current.resumeInterrupt({
          "int-1": { decisions: [{ type: "approve" }] },
        });
      });
      act(() => stream.setLoading(true));
      act(() => result.current.abortRun());
      if (end === "refused") refuse();
      if (end === "left") unmount();
      if (end === "ran") {
        // It wrote no new state, and the connection broke before the page had
        // its run's id.
        const run = { status: "success", updated_at: at(3), ...sent() };
        serve(run, [approval("int-2")], before, "run-0");
        act(() => stream.setLoading(false));
      }
      await advance(1000);
      expect(result.current.interrupt).toBeUndefined();
      expect(client.threads.updateState).toHaveBeenCalledWith("t-1", CLOSE);
    });

    it.each([
      ["closing it failed", "success"],
      // The server lists an approval a moment before its run has ended.
      ["its run hadn't ended yet", "running"],
    ])(
      "stays away when %s and the next message is refused too",
      async (_what, status) => {
        vi.useFakeTimers();
        client.threads.updateState.mockRejectedValueOnce(new Error("HTTP 500"));
        // It is from before the page was opened, and so is its run.
        serve({ status });
        const { result } = renderChat({ connected: true });
        await advance(0);
        act(() => {
          result.current.resumeInterrupt({
            "int-1": { decisions: [{ type: "approve" }] },
          });
        });
        act(() => stream.setLoading(true));
        act(() => result.current.abortRun());
        refuse();
        await advance(0);

        act(() => {
          expect(result.current.sendMessage("never mind")).toBe(true);
        });
        act(() => stream.setLoading(true));
        serve({ status: "success" });
        refuse();
        await advance(1000);
        expect(result.current.interrupt).toBeUndefined();
        expect(client.threads.updateState).toHaveBeenCalledTimes(2);
      }
    );

    it.each([
      ["the turn that worked meanwhile", "run-2"],
      ["the one after that", "run-3"],
    ])(
      "is left alone when the message was refused and another client raised it in %s",
      async (_which, run_id) => {
        vi.useFakeTimers();
        serve({ status: "success" }, []);
        const { result } = renderChat({ connected: true });
        await advance(0);
        act(() => {
          expect(result.current.sendMessage("never mind")).toBe(true);
        });
        act(() => stream.setLoading(true));
        act(() => result.current.abortRun());
        serve({ run_id: "run-2", status: "running" }, []);
        refuse();
        await advance(0);

        serve({ run_id, status: "success" });
        await advance(1000);
        expect(result.current.interrupt).toEqual(approval());
        expect(client.threads.updateState).not.toHaveBeenCalled();
      }
    );

    it("is told apart from the run this page joined when it opened", async () => {
      // useStream joins the run it remembers and reports no id for it, and
      // forgets it when it ends, before the page has caught up.
      sessionStorage.setItem("lg:stream:t-1", "run-1");
      serve({ status: "running" });
      const { result } = renderChat({ connected: true });
      act(() => stream.setLoading(true));
      sessionStorage.clear();
      act(() => stream.setInterrupt(approval()));
      act(() => result.current.abortRun());
      serve({ run_id: "run-2", status: "success" });
      act(() => stream.setLoading(false));

      await waitFor(() => expect(result.current.interrupt).toBeDefined());
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });

    it.each([
      ["message", (chat: ChatContextValue) => chat.sendMessage("never mind")],
      [
        "goal",
        (chat: ChatContextValue) =>
          chat.sendGoalRequest({ kind: "create", id: "g1", objective: "x" }),
      ],
    ])("stays away when a %s is sent next", async (_label, send) => {
      client.assistants.getSchemas.mockResolvedValue({
        input_schema: { properties: { goal_request: {} } },
      });
      const { result } = stopRun({ status: "interrupted" });
      act(() => stream.setInterrupt(approval()));
      await waitFor(() =>
        expect(client.threads.updateState).toHaveBeenCalled()
      );
      await waitFor(() => expect(result.current.goalSupported).toBe(true));
      // The stream lists it until the new run reports.
      act(() => {
        expect(send(result.current)).toBe(true);
      });
      expect(givenUp().at(-1)).toBe(true);
      expect(result.current.interrupt).toBeUndefined();
      act(() => stream.setLoading(true));
      expect(result.current.interrupt).toBeUndefined();

      act(() => stream.setInterrupt(approval("int-2")));
      expect(result.current.interrupt).toEqual(approval("int-2"));
      expect(result.current.pauseConfirmed).toBeNull();
    });

    it("no longer matters once the next message is sent", async () => {
      // The server says that the run was stopped only after the send.
      const chat = stopRun({ status: "interrupted" });
      let answer!: () => void;
      const read = client.runs.list.getMockImplementation()!;
      client.runs.list.mockImplementationOnce(async (id) => {
        await new Promise<void>((resolve) => (answer = resolve));
        return read(id);
      });
      await waitFor(() => expect(client.runs.list).toHaveBeenCalledWith("t-1"));
      act(() => {
        expect(chat.result.current.sendMessage("never mind")).toBe(true);
      });
      act(() => stream.setLoading(true));
      const next = { id: "h2", type: "human", content: "never mind" };
      act(() => stream.setMessages([...messages, next] as Message[]));
      act(() => stream.setInterrupt(approval("int-2")));
      await act(async () => answer());

      await expectMessages(chat, ["h1", "a1", "h2"]);
      expect(chat.result.current.interrupt).toEqual(approval("int-2"));
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });

    it("doesn't hold back the turn's messages while the runs can't be read", async () => {
      client.runs.list.mockRejectedValue(new Error("HTTP 500"));
      const chat = stopRun({ status: "interrupted" }, []);
      await expectMessages(chat, ["h1", "a1"]);
    });

    it("writes nothing when no approval is pending", async () => {
      vi.useFakeTimers();
      stopRun({ status: "interrupted" }, []);
      await advance(0);
      const over = { next: [], tasks: [], values: { messages } };
      client.setThreadState("t-1", over);
      await advance(60_000);
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });
  });

  it("is not asked about when none is pending", async () => {
    vi.useFakeTimers();
    serve({ status: "success" }, []);
    client.setThreadState("t-1", {
      metadata: { run_id: "run-1" },
      next: [],
      tasks: [],
      values: { messages },
    });
    renderChat({ connected: true });
    await advance(60_000);
    expect(client.threads.getState).toHaveBeenCalledTimes(1);
    expect(client.runs.list).not.toHaveBeenCalled();
    expect(client.runs.get).not.toHaveBeenCalled();
  });
});
