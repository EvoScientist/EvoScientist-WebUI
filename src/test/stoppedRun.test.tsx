// @vitest-environment jsdom
//
// A run that is stopped while it works, by another client (a TUI, a channel,
// another tab) or by Stop here. From langgraph-api 0.18 the stream of one
// another client stopped ends with an `error` event that names
// `UserInterrupt`, which is a stop and not a failure: no toast, and the run
// must not be joined again. Runs useChat on the real `useStream` (not the
// mock in mockUseStream.ts) and a fake client, so it also pins the key the
// SDK remembers a run under.

import { act, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderChat, type ChatContextValue } from "@/test/renderChat";
import { mockProjects, readyProjects } from "@/test/mockProjects";

const KEY = "/home/you/projA";
const THREAD = "5f2c8e6a-9b1d-4c3e-8a7f-1d2e3c4b5a69";
const RUN = "01a29076-36fd-75ae-9b05-59b9170490dc";
const LATER_RUN = "01a29076-e5e5-75e1-97ae-0c7b68246165";
/** Of the same request, which the SDK sent again when the connection broke. */
const TWIN = "01a29076-2f0c-7d31-8c52-6a1f0e9d4b73";
const STORED = `lg:stream:${THREAD}`;

const active = vi.hoisted(() => ({
  client: null as unknown,
  /** The thread the page is on; null for a new chat. */
  thread: null as string | null,
  /** Opens another in its place, as the browser's Back does. */
  go: (_thread: string | null) => {},
}));

vi.mock("@/providers/ClientProvider", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ClientProvider: ({ children }: { children: React.ReactNode }) => children,
    useClient: () => active.client,
  };
});

vi.mock("@/app/hooks/useThreads", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  stampThreadWorkspace: async () => {},
  setThreadModelOverride: async () => {},
}));

vi.mock("nuqs", async () => {
  const react = await import("react");
  return {
    useQueryState: () => {
      const [thread, show] = react.useState(active.thread);
      active.go = react.useCallback((id: string | null) => {
        active.thread = id;
        show(id);
      }, []);
      return [thread, active.go];
    },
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

type StreamEvent = { event: string; data: unknown };
type ListedRun = {
  run_id: string;
  status: string;
  updated_at?: string;
  kwargs?: unknown;
};

/** How the server lists `runs`, which are the newest first. */
const listing =
  (runs: ListedRun[]) =>
  async (
    _thread: string,
    { status, limit = 10 }: { status?: string; limit?: number } = {}
  ) =>
    runs.filter((run) => !status || run.status === status).slice(0, limit);

/** A client whose runs stream `events`, after `released` when given, on a
 *  thread that waits for `approval` and whose latest run is `run`. */
function fakeClient(
  events: StreamEvent[],
  released?: Promise<void>,
  waiting?: { approval: unknown; run: ListedRun }
) {
  const head = {
    values: { messages: [] },
    next: waiting ? ["tools"] : [],
    tasks: waiting ? [{ interrupts: [waiting.approval] }] : [],
    checkpoint: {
      thread_id: THREAD,
      checkpoint_ns: "",
      checkpoint_id: "cp-head",
      checkpoint_map: null,
    },
    parent_checkpoint: null,
    metadata: waiting ? { run_id: waiting.run.run_id } : {},
    created_at: "2026-12-20T00:00:00Z",
  };
  async function* play(signal?: AbortSignal) {
    // As the SDK does when it is stopped while it reports the run.
    if (signal?.aborted) return;
    const stopped = new Promise((_, reject) => {
      signal?.addEventListener("abort", () =>
        reject(new DOMException("aborted", "AbortError"))
      );
    });
    await Promise.race([released, stopped]);
    yield* events;
  }
  return {
    // SDK-internal key `useStream` reads to cache its client.
    "~configHash": "fake",
    threads: {
      create: vi.fn(async () => ({ thread_id: THREAD })),
      get: vi.fn(async () => ({
        thread_id: THREAD,
        status: "idle",
        metadata: { graph_id: "EvoScientist", workspace_dir: KEY },
      })),
      getHistory: vi.fn(async () => [structuredClone(head)]),
      getState: vi.fn(async () => structuredClone(head)),
      updateState: vi.fn(async () => {}),
    },
    assistants: {
      getSchemas: vi.fn(async () => ({
        input_schema: { properties: { goal_request: {} } },
      })),
    },
    runs: {
      stream: vi.fn(
        (
          _thread: string,
          _assistant: string,
          payload: {
            input?: unknown;
            command?: unknown;
            onRunCreated?: (run: unknown) => void;
            signal?: AbortSignal;
          }
        ) => {
          payload.onRunCreated?.({ run_id: RUN, thread_id: THREAD });
          return play(payload.signal);
        }
      ),
      joinStream: vi.fn(
        (_thread: string, _run: string, options?: { signal?: AbortSignal }) =>
          play(options?.signal)
      ),
      cancel: vi.fn(async (_thread: string, _run: string) => {}),
      get: vi.fn(async () => ({ status: "interrupted" })),
      list: vi.fn(listing(waiting ? [waiting.run] : [])),
    },
  };
}

/** A client whose runs stream without end. */
const endless = (waiting?: Parameters<typeof fakeClient>[2]) =>
  fakeClient([], new Promise(() => {}), waiting);

type FakeClient = ReturnType<typeof fakeClient>;

/** What the server lists a run with that the page's `nth` request made. */
const sentIn = (client: FakeClient, nth = 0) => {
  const { input, command } = client.runs.stream.mock.calls[nth][2];
  return { kwargs: { input, command } };
};

const approvalOf = (id: string) => ({
  id,
  value: { action_requests: [{ name: "execute", args: {} }] },
});
const approval = approvalOf("int-1");
const theirs = approvalOf("of another client");

/** From now on `run` waits for `what`, and the runs `since` left it so. */
const pauseOn = (
  client: FakeClient,
  run: ListedRun,
  since: ListedRun[] = [],
  what = approval
) => {
  const { threads } = endless({ approval: what, run });
  client.threads.getState.mockImplementation(threads.getState);
  client.runs.list.mockImplementation(listing([...since, run]));
};
/** How the page ends a pause on the server. */
const CLOSE = {
  values: null,
  asNode: "__end__",
  signal: expect.any(AbortSignal),
};

const sayHi = (chat: ChatContextValue) => chat.sendMessage("hi");
const setGoal = (chat: ChatContextValue) =>
  chat.sendGoalRequest({ kind: "create", id: "g1", objective: "x" }, "/goal x");
const approve = (chat: ChatContextValue) =>
  chat.resumeInterrupt({ "int-1": { decisions: [{ type: "approve" }] } });

/** What the SDK throws when the server refuses a request. */
const refusal = (status: number, body = "") =>
  Object.assign(new Error(`HTTP ${status}: ${body}`), { status });
const offline = new TypeError("Failed to fetch");

const ended = (name: string): StreamEvent => ({
  event: "error",
  data: {
    error: name,
    message: `interrupt requested via POST /threads/${THREAD}/runs/${RUN}/cancel`,
  },
});

describe("a stopped run", () => {
  const revalidate = vi.fn();

  beforeEach(() => {
    active.thread = THREAD;
    sessionStorage.clear();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.warning).mockClear();
    vi.mocked(toast.dismiss).mockClear();
    revalidate.mockClear();
    // A browser's is an `Error`, which the SDK asks of an abort. jsdom's isn't.
    vi.stubGlobal("DOMException", AbortSignal.abort().reason.constructor);
    // The SDK logs the stream errors played here.
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  function open(client: FakeClient) {
    active.client = client;
    return renderChat({
      projects: mockProjects(readyProjects(KEY)),
      onHistoryRevalidate: revalidate,
    });
  }

  async function send(client: FakeClient, what = sayHi) {
    const chat = open(client);
    await waitFor(() => expect(chat.result.current.binding.kind).toBe("open"));
    await waitFor(() => expect(client.threads.getHistory).toHaveBeenCalled());
    await waitFor(() => expect(chat.result.current.goalSupported).toBe(true));
    act(() => {
      expect(what(chat.result.current)).toBe(true);
    });
    await waitFor(() => expect(client.runs.stream).toHaveBeenCalledTimes(1));
    return chat;
  }

  /** The server takes its time to name the next run, or the send fails. One
   *  given up before that reports nothing, though the server has its run. */
  function slowly(client: FakeClient, run_id = RUN) {
    let answer!: () => void;
    let fail!: (error: Error) => void;
    const answered = new Promise<void>((resolve, reject) => {
      answer = resolve;
      fail = reject;
    });
    const stream = client.runs.stream.getMockImplementation()!;
    client.runs.stream.mockImplementationOnce(async function* (
      thread_id,
      assistant,
      payload
    ) {
      await answered;
      payload.signal?.throwIfAborted();
      yield* stream(thread_id, assistant, {
        ...payload,
        onRunCreated: () => payload.onRunCreated?.({ run_id, thread_id }),
      });
    });
    return {
      answer: () => act(async () => answer()),
      fail: (error: Error) => act(async () => fail(error)),
    };
  }
  type Sent = ReturnType<typeof slowly>;
  const named = (sent: Sent) => sent.answer();
  const lost = (sent: Sent) => sent.fail(offline);
  const refused = (sent: Sent) => sent.fail(refusal(422));

  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  /** Sends `what` slowly, after a message whose stream is over. */
  async function sendNext(client: FakeClient, what = sayHi) {
    client.runs.stream.mockImplementationOnce(fakeClient([]).runs.stream);
    const { result, unmount } = await send(client);
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const sent = slowly(client, LATER_RUN);
    act(() => {
      what(result.current);
    });
    await waitFor(() => expect(client.runs.stream).toHaveBeenCalledTimes(2));
    return { result, unmount, ...sent };
  }

  it("ends quietly and is not joined again", async () => {
    const client = fakeClient([ended("UserInterrupt")]);
    const { result } = await send(client);
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(toast.error).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(STORED)).toBeNull();
    expect(client.runs.joinStream).not.toHaveBeenCalled();
  });

  it("forgets a run it finds stopped when the chat opens again", async () => {
    sessionStorage.setItem(STORED, RUN);
    const client = fakeClient([ended("UserInterrupt")]);
    const { result } = open(client);
    await waitFor(() => expect(client.runs.joinStream).toHaveBeenCalled());
    await waitFor(() => expect(sessionStorage.getItem(STORED)).toBeNull());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(client.runs.joinStream).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    // Nothing was sent here, so this is the sidebar learning of the stop.
    expect(revalidate).toHaveBeenCalled();
  });

  it("forgets a run stopped after its chat was left", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const { unmount } = await send(
      fakeClient([ended("UserInterrupt")], released)
    );
    expect(sessionStorage.getItem(STORED)).toBe(RUN);
    unmount();
    release();

    await waitFor(() => expect(sessionStorage.getItem(STORED)).toBeNull());
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps the thread's newer run", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const { unmount } = await send(
      fakeClient([ended("UserInterrupt")], released)
    );
    unmount();
    // The thread was opened again and sent another message.
    sessionStorage.setItem(STORED, LATER_RUN);
    release();
    await waitFor(() => expect(console.error).toHaveBeenCalled());

    expect(sessionStorage.getItem(STORED)).toBe(LATER_RUN);
  });

  // The SDK joins the first run that fails in an open chat once more, and
  // reports it again: the same toast id makes the second replace the first.
  it("still reports a run that failed, in one toast", async () => {
    const client = fakeClient([
      { event: "error", data: { error: "ValueError", message: "boom" } },
    ]);
    await send(client);
    await waitFor(() => expect(client.runs.joinStream).toHaveBeenCalled());
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));

    const [first, second] = vi.mocked(toast.error).mock.calls;
    expect(first[0]).toBe("ValueError: boom");
    expect(first[1]?.id).toContain(RUN);
    expect(second).toEqual(first);
  });

  it("keeps the failure when joining the run again fails otherwise", async () => {
    const client = fakeClient([
      { event: "error", data: { error: "ValueError", message: "boom" } },
    ]);
    client.runs.joinStream.mockImplementation(() => {
      throw new Error("HTTP 403");
    });
    await send(client);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));

    const [first, second] = vi.mocked(toast.error).mock.calls;
    expect(second[0]).toBe("Error: HTTP 403");
    expect(second[1]?.id).not.toBe(first[1]?.id);
  });

  // Which run Stop ended comes from the SDK: it reports the id of a run it
  // sends, and keeps the one it joins on opening in sessionStorage.
  describe.each([
    ["sent", (client: FakeClient) => send(client)],
    [
      "joined",
      async (client: FakeClient) => {
        sessionStorage.setItem(STORED, RUN);
        const chat = open(client);
        await waitFor(() => expect(client.runs.joinStream).toHaveBeenCalled());
        return chat;
      },
    ],
  ])("by Stop, after this page %s it", (_label, start) => {
    const stopWith = async (run: ListedRun) => {
      const client = endless({ approval, run });
      const chat = await start(client);
      await waitFor(() => expect(chat.result.current.isLoading).toBe(true));
      act(() => chat.result.current.abortRun());
      expect(client.runs.cancel).toHaveBeenCalledWith(THREAD, RUN);
      return { client, chat };
    };

    it("warns when the server cannot confirm Stop", async () => {
      const client = endless();
      client.runs.get.mockRejectedValue(new Error("connection lost"));
      const chat = await start(client);
      await waitFor(() => expect(chat.result.current.isLoading).toBe(true));
      act(() => chat.result.current.abortRun());
      await waitFor(() =>
        expect(toast.warning).toHaveBeenCalledWith(
          expect.stringContaining("may still be running"),
          expect.anything()
        )
      );
    });

    it.each([
      [
        "it takes a moment to stop",
        ({ runs }: FakeClient) =>
          runs.get.mockResolvedValueOnce({ status: "running" }),
      ],
      [
        "it is over already",
        ({ runs }: FakeClient) => runs.cancel.mockRejectedValue(refusal(404)),
      ],
    ])("doesn't warn if %s", async (_when, answer) => {
      const client = endless();
      answer(client);
      const chat = await start(client);
      await waitFor(() => expect(chat.result.current.isLoading).toBe(true));
      vi.useFakeTimers();
      act(() => chat.result.current.abortRun());
      await advance(5000);
      expect(toast.warning).not.toHaveBeenCalled();
    });

    it("leaves no approval behind", async () => {
      const { client, chat } = await stopWith({
        run_id: RUN,
        status: "interrupted",
      });
      await waitFor(() =>
        expect(client.threads.updateState).toHaveBeenCalledWith(THREAD, CLOSE)
      );
      expect(chat.result.current.interrupt).toBeUndefined();
    });

    it("leaves a newer run's approval alone", async () => {
      const { client, chat } = await stopWith({
        run_id: LATER_RUN,
        status: "success",
      });
      await waitFor(() =>
        expect(chat.result.current.interrupt).toEqual(approval)
      );
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });
  });

  describe("by Stop, before the server has named it", () => {
    it("dismisses the warning only after the server confirms Stop by id", async () => {
      const client = endless();
      client.runs.get.mockResolvedValueOnce({ status: "running" });
      const { answer } = slowly(client);
      const { result } = await send(client);
      vi.useFakeTimers();
      act(() => result.current.abortRun());
      await advance(3000);
      expect(toast.warning).toHaveBeenCalledTimes(1);
      const id = `unconfirmed-stop:${THREAD}`;
      expect(toast.warning).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ id })
      );
      await answer();
      expect(client.runs.cancel).toHaveBeenCalledWith(THREAD, RUN);
      expect(toast.dismiss).not.toHaveBeenCalled();
      await advance(500);
      expect(toast.dismiss).toHaveBeenCalledWith(id);
    });

    it.each([
      ["doesn't warn if it is named", named, 0],
      ["doesn't warn if it is refused", refused, 0],
      [
        "warns if a proxy returns 502",
        (sent: Sent) => sent.fail(refusal(502)),
        1,
      ],
      ["warns if the connection breaks", lost, 1],
    ])("%s within three seconds", async (_what, end, warnings) => {
      const client = endless();
      const sent = slowly(client);
      const { result } = await send(client);
      vi.useFakeTimers();
      act(() => result.current.abortRun());
      await advance(1000);
      await end(sent);
      await advance(5000);
      expect(toast.warning).toHaveBeenCalledTimes(warnings);
    });

    it("doesn't warn if the server refuses the message after leaving the chat", async () => {
      const client = endless();
      const sent = slowly(client);
      const { result, unmount } = await send(client);
      vi.useFakeTimers();
      act(() => result.current.abortRun());
      unmount();
      await refused(sent);
      await advance(5000);
      expect(toast.warning).not.toHaveBeenCalled();
    });

    /** A new chat's first message, while the server makes its thread. */
    const sendInNewChat = async (client: FakeClient) => {
      active.thread = null;
      let made!: (thread: { thread_id: string }) => void;
      client.threads.create.mockReturnValue(
        new Promise((resolve) => (made = resolve))
      );
      const chat = open(client);
      await waitFor(() => expect(chat.result.current.canSend).toBe(true));
      act(() => {
        sayHi(chat.result.current);
      });
      await waitFor(() => expect(client.threads.create).toHaveBeenCalled());
      return { chat, makeThread: () => made({ thread_id: THREAD }) };
    };

    describe.each([
      ["a message", sayHi],
      ["a goal", setGoal],
      ["an answer", approve],
    ])("%s", (_what, what) => {
      it("is cancelled once it is named", async () => {
        const run = { run_id: "of another client", status: "success" };
        const client = endless({ approval, run });
        const { answer } = slowly(client);
        const { result } = await send(client, what);
        act(() => result.current.abortRun());
        expect(client.runs.cancel).not.toHaveBeenCalled();

        await answer();
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(client.runs.cancel.mock.calls).toEqual([[THREAD, RUN]]);
      });

      it.each([
        ["before", [[THREAD, TWIN]]],
        ["after", []],
      ])(
        "is cancelled twice if it was sent twice, first %s Stop",
        async (when, atOnce) => {
          const client = endless();
          const { answer } = slowly(client);
          const { result } = await send(client, what);
          const run = { run_id: TWIN, status: "running", ...sentIn(client) };
          const make = () =>
            client.runs.list.mockImplementation(listing([run]));
          if (when === "before") make();
          act(() => result.current.abortRun());
          await act(async () => {});
          expect(client.runs.cancel.mock.calls).toEqual(atOnce);

          make();
          await answer();
          expect(client.runs.cancel).toHaveBeenCalledWith(THREAD, TWIN);
          expect(client.runs.cancel).toHaveBeenCalledWith(THREAD, RUN);
        }
      );

      describe.each([
        ["open", false],
        ["left", true],
      ])("in a chat that is %s", (_chat, left) => {
        it.each([
          ["no approval behind once it is named", RUN, named],
          ["no approval behind if it is lost", RUN, lost],
          ["no approval behind if it was sent twice", TWIN, named],
          ["another client's alone once it is named", "another", named],
          ["another client's alone if it is lost", "another", lost],
          ["another client's alone if it is refused", "another", refused],
        ])("leaves %s", async (_which, run_id, end) => {
          const client = endless();
          const sent = slowly(client);
          const { result, unmount } = await send(client, what);
          vi.useFakeTimers();
          act(() => result.current.abortRun());
          if (left) unmount();
          await advance(1000);

          const own = run_id !== "another";
          const run = { run_id, status: "success" };
          if (own) pauseOn(client, { ...run, ...sentIn(client) });
          else pauseOn(client, run, [], theirs);
          await end(sent);
          await advance(0);
          expect(client.runs.list).toHaveBeenCalledWith(THREAD);
          expect(client.threads.updateState).toHaveBeenCalledTimes(own ? 1 : 0);
          if (!left) {
            expect(result.current.interrupt).toEqual(own ? undefined : theirs);
          }
        });
      });
    });

    it("leaves another client's approval alone though the stopped one was answered again since", async () => {
      const client = endless();
      const { answer } = slowly(client);
      const { result } = await send(client, approve);
      act(() => result.current.abortRun());
      const over = (run_id: string, updated_at: string) => ({
        run_id,
        status: "success",
        updated_at,
      });
      const again = { ...over("a late answer", "2"), ...sentIn(client) };
      pauseOn(client, over("another", "1"), [again], theirs);
      await answer();
      await waitFor(() => expect(result.current.interrupt).toEqual(theirs));
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });

    it("is cancelled itself, not an older run that is still remembered", async () => {
      const client = endless();
      const { answer } = slowly(client);
      const { result } = await send(client, (chat) => {
        sessionStorage.setItem(STORED, LATER_RUN);
        return sayHi(chat);
      });
      act(() => result.current.abortRun());
      await answer();
      expect(client.runs.cancel.mock.calls).toEqual([[THREAD, RUN]]);
    });

    it("isn't sent if its new chat has no thread yet, and the next one is", async () => {
      const client = endless();
      const { chat, makeThread } = await sendInNewChat(client);
      act(() => chat.result.current.abortRun());
      await act(async () => makeThread());
      expect(chat.result.current.isLoading).toBe(false);
      expect(active.thread).toBeNull();
      expect(client.runs.stream).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();

      act(() => {
        sayHi(chat.result.current);
      });
      await waitFor(() => expect(client.runs.stream).toHaveBeenCalledTimes(1));
      expect(active.thread).toBe(THREAD);
    });

    it("isn't sent if its new chat was left without a thread", async () => {
      const client = endless();
      const { chat, makeThread } = await sendInNewChat(client);
      act(() => chat.result.current.abortRun());
      chat.unmount();
      active.thread = "another chat";
      await act(async () => makeThread());
      expect(client.runs.stream).not.toHaveBeenCalled();
      expect(active.thread).toBe("another chat");
    });

    it("is cancelled in a new chat whose thread the page doesn't know yet", async () => {
      const run = { run_id: RUN, status: "success" };
      const client = endless({ approval, run });
      const { answer } = slowly(client);
      const { chat, makeThread } = await sendInNewChat(client);
      await act(async () => {
        makeThread();
        await vi.waitFor(() => expect(client.runs.stream).toHaveBeenCalled());
        chat.result.current.abortRun();
        await answer();
      });
      expect(client.runs.cancel.mock.calls).toEqual([[THREAD, RUN]]);
      // It had paused by itself.
      await waitFor(() =>
        expect(client.threads.updateState).toHaveBeenCalledWith(THREAD, CLOSE)
      );
      expect(chat.result.current.interrupt).toBeUndefined();
    });

    it.each([
      ["what its answer was for", approve, true],
      ["nothing of another client's", sayHi, false],
    ])("ends %s as soon as the chat is left", async (_what, what, ends) => {
      const run = { run_id: "of another client", status: "success" };
      const client = endless({ approval, run });
      const { answer } = slowly(client);
      const { result, unmount } = await send(client, what);
      act(() => result.current.abortRun());
      client.runs.list.mockClear();
      unmount();
      await waitFor(() =>
        expect(client.runs.list).toHaveBeenCalledWith(THREAD)
      );
      await act(async () => {});
      expect(client.threads.updateState).toHaveBeenCalledTimes(ends ? 1 : 0);

      await answer();
      expect(client.runs.cancel.mock.calls).toEqual([[THREAD, RUN]]);
    });

    it("leaves an approval alone that came while the chat was being left", async () => {
      const client = endless();
      const { result, unmount, answer } = await sendNext(client);
      act(() => result.current.abortRun());
      const own = { run_id: RUN, status: "success", updated_at: "1" };
      const another = { run_id: "another", status: "success", updated_at: "2" };
      const stopped = {
        run_id: LATER_RUN,
        status: "interrupted",
        updated_at: "3",
        ...sentIn(client, 1),
      };
      pauseOn(client, own);
      let listed!: () => void;
      const late = new Promise<void>((resolve) => (listed = resolve));
      client.runs.list.mockImplementationOnce(async () => {
        await late;
        return [stopped, another, own];
      });
      unmount();
      await waitFor(() =>
        expect(client.runs.list).toHaveBeenCalledWith(THREAD)
      );
      pauseOn(client, another, [stopped], theirs);
      client.threads.getState.mockClear();
      await answer();
      await waitFor(() =>
        expect(client.threads.getState).toHaveBeenCalledTimes(2)
      );
      await act(async () => listed());
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });

    it.each([
      ["is refused", refused, false],
      ["is cancelled in the queue", named, true],
    ])(
      "leaves no approval behind of a message lost before it, which %s",
      async (_how, end, made) => {
        const client = endless();
        const first = slowly(client);
        const { result } = await send(client);
        await lost(first);
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        const sent = slowly(client, LATER_RUN);
        act(() => {
          sayHi(result.current);
        });
        await waitFor(() =>
          expect(client.runs.stream).toHaveBeenCalledTimes(2)
        );
        act(() => result.current.abortRun());
        const later = { run_id: LATER_RUN, status: "interrupted" };
        pauseOn(
          client,
          { run_id: RUN, status: "success", ...sentIn(client) },
          made ? [{ ...later, ...sentIn(client, 1) }] : []
        );
        await end(sent);
        await waitFor(() =>
          expect(client.threads.updateState).toHaveBeenCalledWith(THREAD, CLOSE)
        );
        expect(result.current.interrupt).toBeUndefined();
      }
    );

    const sendOwn = async (client: FakeClient) => {
      const sent = slowly(client);
      return { ...(await send(client)), ...sent };
    };
    it.each([
      ["its own", sendOwn],
      ["an earlier run's", sendNext],
      [
        "its own, with the browser's storage full",
        (client: FakeClient) => {
          const setItem = () => {
            throw new Error("full");
          };
          vi.stubGlobal("localStorage", { getItem: () => null, setItem });
          return sendOwn(client);
        },
      ],
    ])(
      "leaves no approval behind if it is lost and the next one is refused (%s)",
      async (_whose, start) => {
        const client = endless();
        const { result, ...sent } = await start(client);
        act(() => result.current.abortRun());
        await lost(sent);
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        const sentFirst = sentIn(client);
        const next = slowly(client, LATER_RUN);
        client.runs.stream.mockClear();
        act(() => {
          sayHi(result.current);
        });
        await waitFor(() => expect(client.runs.stream).toHaveBeenCalled());
        pauseOn(client, { run_id: RUN, status: "success", ...sentFirst });
        await refused(next);
        await waitFor(() =>
          expect(client.threads.updateState).toHaveBeenCalledWith(THREAD, CLOSE)
        );
        expect(result.current.interrupt).toBeUndefined();
      }
    );

    it("doesn't keep Stop from ending one sent once the chat is opened again", async () => {
      const client = endless();
      const { answer } = slowly(client, LATER_RUN);
      const left = await send(client);
      act(() => left.result.current.abortRun());
      left.unmount();

      client.runs.stream.mockClear();
      const { result } = await send(client);
      await answer();
      act(() => result.current.abortRun());
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(client.runs.cancel.mock.calls).toEqual([
        [THREAD, LATER_RUN],
        [THREAD, RUN],
      ]);
    });

    it("doesn't keep Stop from ending the run joined once it loses its connection", async () => {
      const run = { run_id: LATER_RUN, status: "running" };
      let end!: () => void;
      const ended = new Promise<void>((resolve) => (end = resolve));
      const client = fakeClient([], ended, { approval, run });
      client.runs.cancel.mockImplementation(async (_thread, id) => {
        if (id !== LATER_RUN) return;
        run.status = "interrupted";
        end();
      });
      const { result, fail } = await sendNext(client);
      // Sent before the chat was left and opened again, and named only now.
      sessionStorage.setItem(STORED, LATER_RUN);
      await fail(offline);
      await waitFor(() => expect(client.runs.joinStream).toHaveBeenCalled());
      await waitFor(() => expect(result.current.isLoading).toBe(true));

      act(() => result.current.abortRun());
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      await waitFor(() =>
        expect(client.threads.updateState).toHaveBeenCalledWith(THREAD, CLOSE)
      );
    });

    it.each([
      ["message", "hi", sayHi],
      ["goal", "/goal x", setGoal],
    ])(
      "hands its %s back when the server refuses it",
      async (_what, text, what) => {
        const client = endless();
        const { fail } = slowly(client);
        const { result } = await send(client, what);
        const handBack = vi.fn(() => true);
        act(() => {
          result.current.setRefusalHandler(handBack);
          result.current.abortRun();
        });
        await fail(refusal(404, '{"detail":"Thread or assistant not found."}'));
        expect(handBack).toHaveBeenCalledWith([text]);
      }
    );
  });

  describe("by Stop, on a page that is gone before it has closed the approval", () => {
    /** Stop, and the page is closed or loaded again before it learns more. */
    const stopAndLeave = async (
      what: typeof sayHi,
      isNamed: boolean,
      client = endless()
    ) => {
      const { answer } = slowly(client);
      const { result, unmount } = await send(client, what);
      if (isNamed) await answer();
      client.threads.getState.mockReturnValue(new Promise(() => {}));
      act(() => result.current.abortRun());
      unmount();
      return client;
    };
    const expectClosed = async (client: FakeClient) => {
      const { result } = open(client);
      await waitFor(() =>
        expect(client.threads.updateState).toHaveBeenCalledWith(THREAD, CLOSE)
      );
      expect(result.current.interrupt).toBeUndefined();
    };

    describe.each([
      ["a message", sayHi],
      ["a goal", setGoal],
      ["an answer", approve],
    ])("%s", (_what, what) => {
      it.each([
        ["after it had a name", true, RUN],
        ["after it had a name, and it was sent twice", true, TWIN],
        ["before it had a name", false, TWIN],
      ])(
        "leaves no approval behind if Stop came %s",
        async (_when, isNamed, run_id) => {
          const gone = await stopAndLeave(what, isNamed);
          // The run itself is known by its id alone.
          const sent = run_id === TWIN && sentIn(gone);
          const run = { run_id, status: "success", ...sent };
          await expectClosed(endless({ approval: approvalOf("int-2"), run }));
        }
      );
    });

    it("leaves no approval of a sub-agent behind", async () => {
      await stopAndLeave(approve, true);
      // It is still in the state of the run that called the sub-agent.
      const run = { run_id: "of another client", status: "success" };
      const answer = { run_id: RUN, status: "success", updated_at: "2" };
      const client = endless({ approval: approvalOf("int-2"), run });
      client.runs.list.mockImplementation(
        listing([answer, { ...run, updated_at: "1" }])
      );
      await expectClosed(client);
    });

    it("leaves no approval behind whose answer is lost", async () => {
      const run = { run_id: "of another client", status: "success" };
      await stopAndLeave(approve, false, endless({ approval, run }));
      await expectClosed(endless({ approval, run }));
    });

    it("leaves a newer run's approval alone", async () => {
      await stopAndLeave(sayHi, true);
      const run = { run_id: LATER_RUN, status: "success" };
      const client = endless({ approval, run });
      const { result } = open(client);
      await waitFor(() => expect(result.current.pauseConfirmed).toBe(true));
      expect(result.current.interrupt).toEqual(approval);
      expect(client.threads.updateState).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ["before", false],
    ["after", true],
  ])("by Stop, %s the server has named the latest", (_when, named) => {
    it.each([
      ["ends this page's earlier one that still works", RUN, "running", true],
      ["ends this page's earlier one that still waits", RUN, "pending", true],
      ["leaves this page's earlier one that has ended", RUN, "success", false],
      ["leaves another client's", "another", "running", false],
    ])("%s", async (_what, run_id, status, ends) => {
      const client = endless();
      const { result, answer } = await sendNext(client);
      if (named) await answer();
      expect(result.current.isLoading).toBe(true);

      const latest = { run_id: LATER_RUN, status: "running" };
      const since = { run_id: "of another client", status: "success" };
      const run = { run_id, status };
      client.runs.list.mockImplementation(
        listing([latest, ...Array(10).fill(since), run])
      );
      client.runs.cancel.mockImplementation(async (_thread, id) => {
        if (id === run_id) run.status = "interrupted";
      });
      await act(async () => result.current.abortRun());
      if (!named) await answer();
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(client.runs.cancel.mock.calls.toSorted()).toEqual([
        ...(ends ? [[THREAD, RUN]] : []),
        [THREAD, LATER_RUN],
      ]);
    });
  });

  describe("by Stop, before the thread has what it was sent", () => {
    type Chat = Pick<ReturnType<typeof open>, "result">;
    type Sent = { id: string; content: string };

    /** What goes back to the composer, in order. */
    const watchComposer = ({ result }: Chat, then = () => {}) => {
      const back: string[] = [];
      act(() => {
        result.current.setRefusalHandler((texts) => {
          back.push(...texts);
          then();
        });
      });
      return back;
    };
    const shown = ({ result }: Chat) =>
      result.current.messages.map(({ content }) => content);
    const sentBy = (client: FakeClient, nth = 0) =>
      (client.runs.stream.mock.calls[nth][2].input as { messages: Sent[] })
        .messages;

    /** From now on the thread holds `messages` that `writer` wrote last. */
    const holds = (client: FakeClient, messages?: Sent[], writer = "") => {
      const values = messages ? { messages } : {};
      const state = { values, next: [], tasks: [], metadata: {} };
      if (writer) state.metadata = { run_id: writer };
      client.threads.getState.mockImplementation(async () => state as never);
    };
    /** The state can't be read until the returned function is called. */
    const stall = (client: FakeClient) => {
      const read = client.threads.getState.getMockImplementation()!;
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => (answer = resolve));
      client.threads.getState.mockImplementation(async () => {
        await answered;
        return read();
      });
      return () => act(async () => answer());
    };
    const stop = ({ result }: Chat) => act(() => result.current.abortRun());
    const idle = ({ result }: Chat) =>
      waitFor(() => expect(result.current.isLoading).toBe(false));
    /** Sends `next`. When its run begins the thread has `saved` and this one,
     *  and then the run lists `listed` and this one. The returned function
     *  breaks its stream for good. */
    const goOn = async (
      client: FakeClient,
      { result }: Chat,
      saved: Sent[],
      listed = saved
    ) => {
      let lose!: () => void;
      const broken = new Promise<void>((_, reject) => {
        lose = () => reject(offline);
      });
      client.runs.stream.mockImplementationOnce(async function* (
        thread,
        _assistant,
        payload
      ) {
        const next = (payload.input as { messages: Sent[] }).messages;
        payload.onRunCreated?.({ run_id: LATER_RUN, thread_id: thread });
        holds(client, [...saved, ...next]);
        yield { event: "metadata", data: { run_id: LATER_RUN, attempt: 1 } };
        yield { event: "values", data: { messages: [...listed, ...next] } };
        yield* fakeClient([], broken).runs.joinStream(thread, "", payload);
      });
      act(() => {
        result.current.sendMessage("next");
      });
      await waitFor(() => expect(client.runs.stream).toHaveBeenCalledTimes(2));
      return () => {
        client.runs.joinStream.mockImplementation(() => {
          throw offline;
        });
        return act(async () => lose());
      };
    };

    it.each([
      ["a message", sayHi, "hi"],
      ["a goal", setGoal, "/goal x"],
    ])("puts %s back in the composer", async (_what, what, text) => {
      const client = endless();
      const chat = await send(client, what);
      const back = watchComposer(chat);
      client.runs.list.mockImplementation(
        listing([{ run_id: RUN, status: "interrupted" }])
      );
      stop(chat);
      await waitFor(() => expect(back).toEqual([text]));
      expect(shown(chat)).toEqual([]);

      // It doesn't come back into the chat with the next one either.
      act(() => {
        chat.result.current.sendMessage("again");
      });
      await waitFor(() => expect(shown(chat)).toEqual(["again"]));
      expect(back).toEqual([text]);
    });

    it("leaves a message in the chat that the thread has", async () => {
      const client = endless();
      const chat = await send(client);
      const back = watchComposer(chat);
      holds(client, sentBy(client), RUN);
      client.runs.list.mockImplementation(
        listing([{ run_id: RUN, status: "interrupted" }])
      );
      stop(chat);
      await waitFor(() => expect(client.runs.list).toHaveBeenCalled());
      await act(async () => {});
      expect(back).toEqual([]);
      expect(shown(chat)).toEqual(["hi"]);

      // That is settled, whatever becomes of the thread.
      client.threads.getState.mockClear();
      await goOn(client, chat, []);
      await waitFor(() => expect(shown(chat)).toEqual(["next"]));
      expect(client.threads.getState).not.toHaveBeenCalled();
      expect(back).toEqual([]);
    });

    it("leaves it there if it is saved after the state was read", async () => {
      const client = endless();
      const chat = await send(client);
      const back = watchComposer(chat);
      const ended = listing([{ run_id: RUN, status: "interrupted" }]);
      client.runs.list.mockImplementation(async (thread, query) => {
        // Stop asks for the runs by their status, the poll for all of them.
        if (!query) holds(client, sentBy(client), RUN);
        return ended(thread, query);
      });
      stop(chat);
      await waitFor(() =>
        expect(client.runs.list).toHaveBeenLastCalledWith(THREAD)
      );
      await act(async () => {});
      expect(back).toEqual([]);
      expect(shown(chat)).toEqual(["hi"]);
    });

    it("puts back nothing that was sent before it", async () => {
      const client = endless();
      const next = await sendNext(client, (chat) => chat.sendMessage("next"));
      const back = watchComposer(next);
      stop(next);
      await next.answer();
      await waitFor(() => expect(back).toEqual(["next"]));
    });

    it("leaves a report in no one's composer", async () => {
      const client = endless();
      const chat = await send(client, (chat) =>
        chat.sendMessage("a report", { mode: "followup" })
      );
      const back = watchComposer(chat);
      stop(chat);
      await waitFor(() => expect(shown(chat)).toEqual([]));
      await act(async () => {});
      expect(back).toEqual([]);
    });

    it.each([
      ["running", "has it by then", true],
      ["pending", "doesn't", false],
    ])(
      "waits for its %s run, and the thread %s",
      async (status, _how, saved) => {
        const client = endless();
        const chat = await send(client);
        const back = watchComposer(chat);
        const run = { run_id: RUN, status };
        client.runs.list.mockImplementation(listing([run]));
        vi.useFakeTimers();
        stop(chat);
        await advance(900);
        expect(back).toEqual([]);
        expect(shown(chat)).toEqual(["hi"]);

        run.status = "interrupted";
        if (saved) holds(client, sentBy(client), RUN);
        await advance(200);
        expect(back).toEqual(saved ? [] : ["hi"]);
        expect(shown(chat)).toEqual(saved ? ["hi"] : []);
      }
    );

    it("stays in the chat until then, also if its run had no name yet", async () => {
      const client = endless();
      const { answer } = slowly(client);
      const chat = await send(client);
      const back = watchComposer(chat);
      const read = stall(client);
      stop(chat);
      await answer();
      expect(client.runs.stream.mock.calls[0][2].signal?.aborted).toBe(true);
      await idle(chat);
      expect(shown(chat)).toEqual(["hi"]);

      await read();
      await waitFor(() => expect(back).toEqual(["hi"]));
      expect(shown(chat)).toEqual([]);
    });

    it("doesn't wait for another client's run, and shows what that wrote", async () => {
      const client = endless();
      const chat = await send(client);
      const own = { run_id: RUN, status: "interrupted", updated_at: "1" };
      const another = { run_id: "another", status: "running", updated_at: "2" };
      client.runs.list.mockImplementation(listing([another, own]));
      const back = watchComposer(chat, () => {
        // That one ends just then.
        another.status = "success";
        holds(client, [{ id: "m-2", content: "another's" }], "another");
      });
      stop(chat);
      await waitFor(() => expect(shown(chat)).toEqual(["another's"]));
      expect(back).toEqual(["hi"]);
    });

    it("empties a new chat whose thread holds nothing", async () => {
      active.thread = null;
      const client = endless();
      holds(client);
      const chat = open(client);
      await waitFor(() => expect(chat.result.current.canSend).toBe(true));
      const back = watchComposer(chat);
      act(() => {
        sayHi(chat.result.current);
      });
      await waitFor(() => expect(active.thread).toBe(THREAD));
      await waitFor(() => expect(client.runs.stream).toHaveBeenCalled());
      stop(chat);
      await waitFor(() => expect(back).toEqual(["hi"]));
      expect(shown(chat)).toEqual([]);

      act(() => {
        chat.result.current.sendMessage("again");
      });
      await waitFor(() => expect(shown(chat)).toEqual(["again"]));
      stop(chat);
      await waitFor(() => expect(back).toEqual(["hi", "again"]));
      expect(shown(chat)).toEqual([]);
    });

    it.each([
      ["gets no thread", undefined],
      ["can't get one", offline],
    ])("empties a new chat that %s", async (_how, error) => {
      active.thread = null;
      const client = endless();
      let make!: () => void;
      client.threads.create.mockImplementation(async () => {
        await new Promise<void>((resolve) => (make = resolve));
        if (error) throw error;
        return { thread_id: THREAD };
      });
      const chat = open(client);
      await waitFor(() => expect(chat.result.current.canSend).toBe(true));
      const back = watchComposer(chat);
      act(() => {
        sayHi(chat.result.current);
      });
      await waitFor(() => expect(client.threads.create).toHaveBeenCalled());
      stop(chat);
      expect(back).toEqual([]);
      await act(async () => make());
      await idle(chat);
      expect(back).toEqual(["hi"]);
      expect(shown(chat)).toEqual([]);
      expect(active.thread).toBeNull();
    });

    it.each([
      ["refused", refusal(404, "Thread or assistant not found.")],
      ["lost", offline],
    ])("puts it back once when its request is %s", async (_how, error) => {
      const client = endless();
      const { fail } = slowly(client);
      const chat = await send(client);
      const back = watchComposer(chat);
      stop(chat);
      await fail(error);
      await idle(chat);
      await waitFor(() => expect(back).toEqual(["hi"]));
      await waitFor(() => expect(client.threads.getState).toHaveBeenCalled());
      await act(async () => {});
      expect(back).toEqual(["hi"]);
    });

    describe("with the next one already sent", () => {
      /** A message that was stopped, its fate not known yet. */
      const stopped = async (what = sayHi) => {
        const client = endless();
        const chat = await send(client, what);
        const back = watchComposer(chat);
        stall(client);
        stop(chat);
        await idle(chat);
        return { client, chat, back };
      };

      it.each([
        ["a message", sayHi, "hi"],
        ["a goal", setGoal, "/goal x"],
      ])("puts %s back while that one runs", async (_what, what, text) => {
        const { client, chat, back } = await stopped(what);
        await goOn(client, chat, []);
        await waitFor(() => expect(back).toEqual([text]));
        expect(chat.result.current.isLoading).toBe(true);
        expect(shown(chat)).toEqual(["next"]);
        // Without a signal, the SDK may answer with a read made earlier.
        expect(client.threads.getState).toHaveBeenLastCalledWith(
          THREAD,
          undefined,
          { signal: expect.any(AbortSignal) }
        );
      });

      it("leaves it in the chat if the thread has it", async () => {
        const { client, chat, back } = await stopped();
        await goOn(client, chat, sentBy(client));
        await waitFor(() => expect(shown(chat)).toEqual(["hi", "next"]));
        await act(async () => {});
        expect(back).toEqual([]);
      });

      // Cores up to v0.4.6 list the messages anew, bit by bit, when the stopped
      // run left a call open.
      it("goes by the thread, not by what the run lists", async () => {
        const { client, chat, back } = await stopped();
        await goOn(client, chat, sentBy(client), []);
        await waitFor(() => expect(shown(chat)).toEqual(["next"]));
        await act(async () => {});
        expect(back).toEqual([]);
      });

      it("puts it back after that one if the thread can't be read before", async () => {
        const { client, chat, back } = await stopped();
        client.threads.getState.mockRejectedValueOnce(offline);
        const lose = await goOn(client, chat, []);
        await waitFor(() => expect(shown(chat)).toEqual(["next"]));
        await act(async () => {});
        expect(back).toEqual([]);

        await lose();
        await waitFor(() => expect(back).toEqual(["hi"]));
        expect(shown(chat)).toEqual(["next"]);
        // That one may still be at work: nobody stopped it.
        expect(client.runs.cancel.mock.calls).toEqual([[THREAD, RUN]]);
      });

      it("waits for its own run if that one is refused", async () => {
        const { client, chat, back } = await stopped();
        const run = { run_id: RUN, status: "running" };
        client.runs.list.mockImplementation(listing([run]));
        const next = slowly(client);
        act(() => {
          chat.result.current.sendMessage("next");
        });
        holds(client, []);
        vi.useFakeTimers();
        await refused(next);
        await advance(900);
        expect(back).toEqual([]);

        run.status = "interrupted";
        await advance(200);
        expect(back).toEqual(["hi"]);
      });
    });

    it("puts both back when the next one is stopped too", async () => {
      const client = endless();
      const chat = await send(client);
      const back = watchComposer(chat);
      const read = stall(client);
      stop(chat);
      await idle(chat);
      act(() => {
        chat.result.current.sendMessage("next");
      });
      await waitFor(() => expect(client.runs.stream).toHaveBeenCalledTimes(2));
      stop(chat);
      await idle(chat);
      await read();
      await waitFor(() => expect(back).toEqual(["hi", "next"]));
      expect(shown(chat)).toEqual([]);
    });

    it.each(["another thread", null])(
      "leaves it out of the composer of a chat opened since (%s)",
      async (opened) => {
        const client = endless();
        const chat = await send(client);
        const back = watchComposer(chat);
        const read = stall(client);
        stop(chat);
        await idle(chat);
        act(() => active.go(opened));
        await read();
        await act(async () => {});
        expect(back).toEqual([]);
      }
    );
  });

  it("doesn't end the message sent next when Stop's listing comes late", async () => {
    const client = endless();
    const { result } = await send(client);
    let listed!: () => void;
    const late = new Promise<void>((resolve) => (listed = resolve));
    client.runs.list.mockImplementation(async (thread, query) => {
      await late;
      const next = { run_id: LATER_RUN, status: "pending" };
      return listing([{ ...next, ...sentIn(client, 1) }])(thread, query);
    });
    act(() => result.current.abortRun());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    slowly(client, LATER_RUN);
    act(() => {
      sayHi(result.current);
    });
    await waitFor(() => expect(client.runs.stream).toHaveBeenCalledTimes(2));
    await act(async () => listed());
    expect(client.runs.cancel.mock.calls).toEqual([[THREAD, RUN]]);
  });

  // The core's checkpointer can't roll a run back: the server leaves it
  // running and the thread busy, which must not pass as a quiet stop.
  it("reports a rollback", async () => {
    await send(fakeClient([ended("UserRollback")]));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringMatching(/^UserRollback: /),
        expect.anything()
      )
    );
  });
});
