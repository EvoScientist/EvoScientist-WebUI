// @vitest-environment jsdom
//
// A run another client stops while it works (a TUI, a channel, another tab).
// From langgraph-api 0.18 its stream ends with an `error` event that names
// `UserInterrupt`, which is a stop and not a failure: no toast, and the run
// must not be joined again. Runs useChat on the real `useStream` (not the
// mock in mockUseStream.ts) and a fake client, so it also pins the key the
// SDK remembers a run under.

import { act, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderChat } from "@/test/renderChat";
import { mockProjects, readyProjects } from "@/test/mockProjects";

const KEY = "/home/you/projA";
const THREAD = "5f2c8e6a-9b1d-4c3e-8a7f-1d2e3c4b5a69";
const RUN = "01a29076-36fd-75ae-9b05-59b9170490dc";
const LATER_RUN = "01a29076-e5e5-75e1-97ae-0c7b68246165";
const STORED = `lg:stream:${THREAD}`;

const active = vi.hoisted(() => ({ client: null as unknown }));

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
  return { useQueryState: () => react.useState<string | null>(THREAD) };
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

/** A client whose runs stream `events`, after `released` when given. */
function fakeClient(events: StreamEvent[], released?: Promise<void>) {
  const head = {
    values: { messages: [] },
    next: [],
    tasks: [],
    checkpoint: {
      thread_id: THREAD,
      checkpoint_ns: "",
      checkpoint_id: "cp-head",
      checkpoint_map: null,
    },
    parent_checkpoint: null,
    metadata: {},
    created_at: "2026-12-20T00:00:00Z",
  };
  async function* play() {
    await released;
    yield* events;
  }
  return {
    // SDK-internal key `useStream` reads to cache its client.
    "~configHash": "fake",
    threads: {
      get: vi.fn(async () => ({
        thread_id: THREAD,
        status: "idle",
        metadata: { graph_id: "EvoScientist", workspace_dir: KEY },
      })),
      getHistory: vi.fn(async () => [structuredClone(head)]),
      getState: vi.fn(async () => structuredClone(head)),
      updateState: vi.fn(async () => {}),
    },
    assistants: { getSchemas: vi.fn(async () => ({})) },
    runs: {
      stream: vi.fn(
        (
          _thread: string,
          _assistant: string,
          payload: {
            onRunCreated?: (run: unknown) => void;
          }
        ) => {
          payload.onRunCreated?.({ run_id: RUN, thread_id: THREAD });
          return play();
        }
      ),
      joinStream: vi.fn(() => play()),
      cancel: vi.fn(async () => {}),
    },
  };
}

const ended = (name: string): StreamEvent => ({
  event: "error",
  data: {
    error: name,
    message: `interrupt requested via POST /threads/${THREAD}/runs/${RUN}/cancel`,
  },
});

describe("a run stopped by another client", () => {
  const revalidate = vi.fn();

  beforeEach(() => {
    sessionStorage.clear();
    vi.mocked(toast.error).mockClear();
    revalidate.mockClear();
    // The SDK logs the stream errors played here.
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  function open(client: ReturnType<typeof fakeClient>) {
    active.client = client;
    return renderChat({
      projects: mockProjects(readyProjects(KEY)),
      onHistoryRevalidate: revalidate,
    });
  }

  async function send(client: ReturnType<typeof fakeClient>) {
    const chat = open(client);
    await waitFor(() => expect(chat.result.current.binding.kind).toBe("open"));
    await waitFor(() => expect(client.threads.getHistory).toHaveBeenCalled());
    act(() => {
      chat.result.current.sendMessage("hi");
    });
    await waitFor(() => expect(client.runs.stream).toHaveBeenCalledTimes(1));
    return chat;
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
