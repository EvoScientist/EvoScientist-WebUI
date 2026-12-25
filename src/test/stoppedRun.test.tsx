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
      const go = react.useCallback((id: string | null) => {
        active.thread = id;
        show(id);
      }, []);
      return [thread, go];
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

    it("leaves no approval behind if it is lost and the next one is refused", async () => {
      const client = endless();
      const first = slowly(client);
      const { result } = await send(client);
      act(() => result.current.abortRun());
      await lost(first);
      await waitFor(() => expect(result.current.isLoading).toBe(false));

      const next = slowly(client, LATER_RUN);
      act(() => {
        sayHi(result.current);
      });
      await waitFor(() => expect(client.runs.stream).toHaveBeenCalledTimes(2));
      pauseOn(client, { run_id: RUN, status: "success", ...sentIn(client) });
      await refused(next);
      await waitFor(() =>
        expect(client.threads.updateState).toHaveBeenCalledWith(THREAD, CLOSE)
      );
      expect(result.current.interrupt).toBeUndefined();
    });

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
        expect(handBack).toHaveBeenCalledWith(text);
      }
    );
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
