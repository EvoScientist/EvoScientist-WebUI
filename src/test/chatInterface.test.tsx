// @vitest-environment jsdom
//
// Integration tests for the full ChatInterface. Peripheral hooks are stubbed
// and child components (ChatMessage, ActionGroup, ...) render as prop-spy
// divs so we can assert prop flow at the composition layer without pulling
// the full render tree into scope.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import {
  act,
  screen,
  fireEvent,
  waitFor,
  render,
} from "@testing-library/react";
import { ProjectDialogsContext } from "@/providers/projectDialogsContext";
import { workspaceAssistantId } from "@/lib/workspaceAssistant";
import type { ComposerFold } from "@/app/components/ChatInterface";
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
    useDeployment: () => mockDeployment,
  };
});

// The thread the (mocked) URL state opens on; null = a new chat.
let mockThreadId: string | null = null;

// What the (mocked) ClientProvider reports as the live deployment. Tests that
// exercise the approval policy point it at a URL; the default is "none".
let mockDeployment: { deploymentUrl: string | null; apiKey: string } = {
  deploymentUrl: null,
  apiKey: "",
};

// A thread's model pick, written to its metadata.
const writePick = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/app/hooks/useThreads", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setThreadModelOverride: writePick,
}));

/** Opens another thread in place, as the browser's Back does. */
const url = vi.hoisted(() => ({ open: (_id: string | null) => {} }));
vi.mock("nuqs", async () => {
  const react = await import("react");
  const readers = new Set<(id: string | null) => void>();
  url.open = (id) => readers.forEach((read) => read(id));
  return {
    // Only "threadId" is read through nuqs, by ChatProvider and ChatInterface.
    useQueryState: () => {
      const [threadId, read] = react.useState(mockThreadId);
      react.useEffect(() => {
        readers.add(read);
        return () => void readers.delete(read);
      }, []);
      return [threadId, url.open];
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

vi.mock("@/app/hooks/useAsyncAgents", async () => {
  const m = await import("@/test/mocks/chatInterfaceStubs");
  return { useAsyncAgents: m.useAsyncAgentsMock };
});
vi.mock("@/app/hooks/useAutoNotify", async () => {
  const m = await import("@/test/mocks/chatInterfaceStubs");
  return { useAutoNotify: m.useAutoNotifyMock };
});
vi.mock("@/app/hooks/useAvailableModels", async () => {
  const m = await import("@/test/mocks/chatInterfaceStubs");
  return { useAvailableModels: m.useAvailableModelsMock };
});
vi.mock("use-stick-to-bottom", async () => {
  const m = await import("@/test/mocks/chatInterfaceStubs");
  return { useStickToBottom: m.useStickToBottomMock };
});
vi.mock("@/lib/uiSettings", async () => {
  const m = await import("@/test/mocks/chatInterfaceStubs");
  return { useCollapseAgentActions: m.useCollapseAgentActionsMock };
});

vi.mock("@/app/components/ChatMessage", async () => {
  const m = await import("@/test/mocks/chatInterfaceStubs");
  return { ChatMessage: m.stubComponent("ChatMessage") };
});
vi.mock("@/app/components/ActionGroup", async () => {
  const m = await import("@/test/mocks/chatInterfaceStubs");
  return { ActionGroup: m.stubComponent("ActionGroup") };
});
vi.mock("@/app/components/AskUserInterrupt", async () => {
  const m = await import("@/test/mocks/chatInterfaceStubs");
  return { AskUserInterrupt: m.stubComponent("AskUserInterrupt") };
});
vi.mock("@/app/components/CompactionSummary", async () => {
  const m = await import("@/test/mocks/chatInterfaceStubs");
  return { CompactionSummary: m.stubComponent("CompactionSummary") };
});
vi.mock("@/app/components/ResearchDashboard", async () => {
  const m = await import("@/test/mocks/chatInterfaceStubs");
  return { ResearchDashboard: m.stubComponent("ResearchDashboard") };
});
vi.mock("@/app/components/TasksFilesSidebar", async () => {
  const m = await import("@/test/mocks/chatInterfaceStubs");
  return { FilesPopover: m.stubComponent("FilesPopover") };
});
import {
  TEST_PROJECT,
  TestProjectsProvider,
  mockProjects,
  readyProjects,
} from "@/test/mockProjects";
import {
  chatInterfaceTree,
  renderChatInterface,
} from "@/test/renderChatInterface";
import {
  getAllProps,
  getLastProps,
  resetComponentSpy,
  stickToBottomStub,
} from "@/test/mocks/chatInterfaceStubs";
import {
  humanTurn,
  aiTurn,
  aiToolCallTurn,
  toolResultTurn,
} from "@/test/fixtures/messages";
import { FilePaneProvider } from "@/providers/FilePaneProvider";
import {
  useFilePane,
  type FilePaneContextValue,
} from "@/providers/filePaneContext";
import type { Message } from "@langchain/langgraph-sdk";
import {
  executeInterrupt,
  askUserInterrupt,
  multiActionInterrupt,
} from "@/test/fixtures/interrupts";
import { setThreadAutoApprove } from "@/lib/autoApprove";
import { resetApprovalPolicySupport } from "@/app/hooks/useApprovalPolicy";

describe("ChatInterface composition", () => {
  let stream: MockStreamStore;

  beforeEach(() => {
    stream = new MockStreamStore();
    installMockStreamStore(stream);
    installMockClient(new MockClient());
    resetComponentSpy();
  });

  afterEach(() => {
    clearMockStreamStore();
    clearMockClient();
  });

  it("mounts under default state without crashing (empty transcript, composer visible)", () => {
    const { container } = renderChatInterface();
    // The composer is the always-present piece — a good smoke signal that
    // ChatInterface got through mount without throwing.
    expect(container.querySelector("textarea")).not.toBeNull();
    // No messages, no groups, no ask-user.
    expect(screen.queryAllByTestId("stub-ChatMessage")).toHaveLength(0);
    expect(screen.queryAllByTestId("stub-ActionGroup")).toHaveLength(0);
    expect(screen.queryAllByTestId("stub-AskUserInterrupt")).toHaveLength(0);
  });

  it("seeds the composer from draftSeed (message recovered from a vanished thread)", () => {
    renderChatInterface({
      draftSeed: { text: "draft that was never sent", files: [] },
    });
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.value).toBe("draft that was never sent");
  });

  it("exposes the unsent composer state through onComposerSnapshotReady", () => {
    let getSnapshot: ((unsent?: string | null) => ComposerFold) | null = null;
    const { unmount } = renderChatInterface({
      onComposerSnapshotReady: (fn) => {
        getSnapshot = fn;
      },
    });
    expect(getSnapshot).not.toBeNull();
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    act(() => {
      fireEvent.change(textarea, { target: { value: "typed but unsent" } });
    });
    expect(getSnapshot!()).toEqual({
      text: "typed but unsent",
      files: [],
      unsentBack: false,
    });
    unmount();
    expect(getSnapshot).toBeNull();
  });

  it("passes plain messages (no tool calls) through as ChatMessage stubs, not ActionGroup", () => {
    renderChatInterface();
    act(() => {
      stream.setMessages([humanTurn("hi"), aiTurn("hello")]);
    });
    // Two ChatMessage children rendered, zero ActionGroup groupings.
    const chatMsgs = screen.getAllByTestId("stub-ChatMessage");
    expect(chatMsgs.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryAllByTestId("stub-ActionGroup")).toHaveLength(0);
  });

  it.each([
    "<details><summary>Full log</summary>All passed.</details>",
    "You are in the middle of a conversation that has been summarized.",
    "Here is a summary of the conversation to date: one haiku.",
    "## SESSION INTENT\nWrite a haiku.",
  ])("shows a reply with a compaction summary's tag or words: %s", (text) => {
    renderChatInterface();
    act(() => {
      stream.setMessages([humanTurn("hi"), aiTurn(text, "a1")]);
    });
    expect(getLastProps<{ message: Message }>("ChatMessage")?.message.id).toBe(
      "a1"
    );
  });

  it("hides a message that a sub-agent streamed, but not the reply", () => {
    renderChatInterface();
    act(() => {
      stream.setMessagesMetadata({
        s1: { langgraph_checkpoint_ns: "tools:1|model:2" },
        a1: { langgraph_checkpoint_ns: "model:3" },
      });
      stream.setMessages([
        humanTurn("hi", "h1"),
        aiTurn("The user wants a haiku.", "s1"),
        aiTurn("Snow falls.", "a1"),
      ]);
      stream.setLoading(true);
    });
    expect(screen.getAllByTestId("stub-ChatMessage")).toHaveLength(2);
    expect(getLastProps<{ message: Message }>("ChatMessage")?.message.id).toBe(
      "a1"
    );
  });

  it("groups tool-call messages into an ActionGroup and passes the interrupt through", () => {
    renderChatInterface();
    act(() => {
      stream.setMessages([
        humanTurn("run ls"),
        aiToolCallTurn("execute", { command: "ls" }, "t1"),
      ]);
      stream.setInterrupt(executeInterrupt("ls"));
    });

    const group = getLastProps<{
      actionRequests: unknown[];
      items: Array<{ message: { id: string } }>;
      autoApprove: boolean;
    }>("ActionGroup");
    expect(group).toBeDefined();
    expect(group?.actionRequests).toHaveLength(1);
    expect(group?.items[0].message.id).toBe("t1");
    expect(group?.autoApprove).toBe(false);
  });

  // A malformed message can hold null entries. One in
  // additional_kwargs.tool_calls, which the backend stores as given, blanked
  // the whole chat; the others are read here too.
  it("passes on the tool calls of messages with null entries", () => {
    renderChatInterface();
    act(() => {
      stream.setSubagents(
        new Map([
          ["task-1", { messages: [{ type: "ai", content: "Reading." }] }],
          ["task-2", { messages: [{ type: "ai", content: "Looking." }] }],
        ])
      );
      stream.setMessages([
        humanTurn("run ls"),
        {
          id: "a1",
          type: "ai",
          content: "",
          additional_kwargs: {
            tool_calls: [
              null,
              { id: "c1", function: { name: "ls", arguments: "{}" } },
            ],
          },
          tool_calls: [{ id: "c1", name: "ls", args: {} }],
        } as unknown as Message,
        toolResultTurn("ok", "r1", "c1"),
        {
          id: "a2",
          type: "ai",
          content: [null],
          tool_calls: [
            null,
            {
              id: "task-1",
              name: "task",
              args: { description: "Read", subagent_type: "research-agent" },
            },
          ],
        } as unknown as Message,
        {
          id: "a3",
          type: "ai",
          content: [
            null,
            { type: "tool_use", id: "c3", name: "ls", input: {} },
          ],
        } as unknown as Message,
        // The task shows from its content; its steps follow it there.
        {
          id: "a4",
          type: "ai",
          content: [
            {
              type: "tool_use",
              id: "task-2",
              name: "task",
              input: { description: "Look", subagent_type: "research-agent" },
            },
          ],
          tool_calls: [null],
        } as unknown as Message,
      ]);
    });

    const group = getLastProps<{
      items: Array<{ toolCalls: Array<{ id: string }> }>;
      subAgentSteps: Record<string, unknown[]>;
    }>("ActionGroup");
    expect(
      group?.items.map((item) => item.toolCalls.map((tc) => tc.id))
    ).toEqual([["c1"], ["task-1"], ["c3"], ["task-2"]]);
    // The tasks after a null still get their sub-agents' steps.
    expect(group?.subAgentSteps["task-1"]).toEqual([
      { kind: "text", text: "Reading." },
    ]);
    expect(group?.subAgentSteps["task-2"]).toEqual([
      { kind: "text", text: "Looking." },
    ]);
  });

  it("passes on a sub-agent's reasoning as a step before its text", () => {
    renderChatInterface();
    act(() => {
      stream.setSubagents(
        new Map([
          [
            "task-1",
            {
              messages: [
                {
                  type: "ai",
                  content: [
                    { type: "thinking", thinking: "Read the paper first." },
                    { type: "text", text: "Reading." },
                  ],
                },
              ],
            },
          ],
        ])
      );
      stream.setMessages([
        humanTurn("review it"),
        {
          id: "a1",
          type: "ai",
          content: "",
          tool_calls: [
            {
              id: "task-1",
              name: "task",
              args: { description: "Read", subagent_type: "research-agent" },
            },
          ],
        } as unknown as Message,
      ]);
    });

    const group = getLastProps<{
      subAgentSteps: Record<string, unknown[]>;
    }>("ActionGroup");
    expect(group?.subAgentSteps["task-1"]).toEqual([
      { kind: "reasoning", text: "Read the paper first.", markdown: false },
      { kind: "text", text: "Reading." },
    ]);
  });

  it("hands a partially bound interrupt to the fallback instead of stranding a request", () => {
    // The main agent's own `execute` is still running (no result yet) next to
    // a `task`, and the sub-agent asks to approve two `execute` calls. Only one
    // can bind to a tool call box, so the whole batch must go to the fallback.
    renderChatInterface();
    act(() => {
      stream.setMessages([
        humanTurn("go"),
        {
          id: "t1",
          type: "ai",
          content: "",
          tool_calls: [
            { id: "t1c", name: "execute", args: { command: "sleep 60" } },
            { id: "t1d", name: "task", args: { subagent_type: "code-agent" } },
          ],
        } as unknown as Message,
      ]);
      stream.setInterrupt(multiActionInterrupt());
    });

    expect(screen.getByText("Approval requested by code-agent")).toBeTruthy();
    const group = getLastProps<{ actionRequests: unknown[] }>("ActionGroup");
    expect(group?.actionRequests).toHaveLength(0);
  });

  it("renders AskUserInterrupt when the interrupt is type ask_user", () => {
    renderChatInterface();
    act(() => {
      stream.setMessages([humanTurn("hi")]);
      stream.setInterrupt(askUserInterrupt("what do you want?"));
    });
    expect(screen.getByTestId("stub-AskUserInterrupt")).toBeDefined();
    // Not an ActionGroup — this is the ask-user branch.
    expect(screen.queryAllByTestId("stub-ActionGroup")).toHaveLength(0);
  });

  const askUserForm = () =>
    getLastProps<{
      onSubmit: (answers: string[]) => void;
      onCancel: () => void;
    }>("AskUserInterrupt");
  const resumeSent = () =>
    (
      stream.getSubmitCalls()[0]?.options as {
        command?: { resume?: unknown };
      }
    )?.command?.resume;
  const ASK_ID = "0123456789abcdef0123456789abcdef";

  it("keys an ask_user answer by its interrupt id", () => {
    renderChatInterface();
    act(() => {
      stream.setMessages([humanTurn("hi")]);
      stream.setInterrupt({ ...askUserInterrupt("which one?"), id: ASK_ID });
    });
    act(() => askUserForm()?.onSubmit(["the first"]));
    expect(resumeSent()).toEqual({
      [ASK_ID]: { status: "answered", answers: ["the first"] },
    });
  });

  it("keys an ask_user cancel by its interrupt id", () => {
    renderChatInterface();
    act(() => {
      stream.setMessages([humanTurn("hi")]);
      stream.setInterrupt({ ...askUserInterrupt("which one?"), id: ASK_ID });
    });
    act(() => askUserForm()?.onCancel());
    expect(resumeSent()).toEqual({ [ASK_ID]: { status: "cancelled" } });
  });

  it("sends an ask_user answer flat when the interrupt has no id", () => {
    renderChatInterface();
    act(() => {
      stream.setMessages([humanTurn("hi")]);
      stream.setInterrupt(askUserInterrupt("which one?"));
    });
    act(() => askUserForm()?.onSubmit(["the first"]));
    expect(resumeSent()).toEqual({
      status: "answered",
      answers: ["the first"],
    });
  });

  it("keeps an ask_user form on the page, disabled, while the projects are read again", () => {
    renderChatInterface({
      projects: {
        ...mockProjects(),
        refreshing: true,
        isReady: () => false,
      },
    });
    act(() => {
      stream.setMessages([humanTurn("hi")]);
      stream.setInterrupt(askUserInterrupt("what do you want?"));
    });

    // Unmounting it would drop what the user has typed.
    expect(screen.getByTestId("stub-AskUserInterrupt")).toBeDefined();
    expect(
      getLastProps<{ isLoading: boolean }>("AskUserInterrupt")?.isLoading
    ).toBe(true);
  });

  it("makes the chat read-only on a core without the project list", () => {
    const { container } = renderChatInterface({
      projects: mockProjects({ status: "unsupported" }),
    });
    const textarea = container.querySelector("textarea")!;
    expect(textarea.disabled).toBe(true);
    expect(textarea.placeholder).toMatch(/too old/);

    act(() => {
      stream.setMessages([humanTurn("hi")]);
      stream.setInterrupt(askUserInterrupt("what do you want?"));
    });
    expect(screen.queryByTestId("stub-AskUserInterrupt")).toBeNull();
  });

  // "first" refused, with "second" queued behind it while it ran and
  // `draft` typed since.
  async function refuseWithQueued(draft = "") {
    const { container } = renderChatInterface({ projects: mockProjects() });
    const textarea = container.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "first" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    const sent = stream.getSubmitCalls()[0]?.values as {
      messages: Message[];
    };
    act(() => {
      stream.setMessages([...sent.messages]);
      stream.setLoading(true);
    });
    fireEvent.change(textarea, { target: { value: "second" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.change(textarea, { target: { value: draft } });
    act(() => {
      stream.emitError(
        new Error('HTTP 404: {"detail":"Thread or assistant not found."}')
      );
      stream.setLoading(false);
    });
    return { container, textarea };
  }
  const submitted = () =>
    stream
      .getSubmitCalls()
      .map(
        (call) =>
          (call.values as { messages: Message[] }).messages.at(-1)?.content
      );

  it("puts a refused message back in the composer with what was queued after it", async () => {
    const { textarea } = await refuseWithQueued("my draft");

    expect(textarea.value).toBe("first\n\nsecond\n\nmy draft");
    expect(screen.queryByLabelText("Queued messages")).toBeNull();
  });

  it("sends nothing on its own after a refusal", async () => {
    await refuseWithQueued();

    // Runs from elsewhere come and go; what came back stays in the composer.
    act(() => {
      stream.setLoading(true);
    });
    act(() => {
      stream.setLoading(false);
    });

    expect(submitted()).toEqual(["first"]);
  });

  describe("a message stopped before the thread has it", () => {
    const file = {
      name: "a.csv",
      path: "a.csv",
      size: 1,
      project: workspaceAssistantId("EvoScientist", TEST_PROJECT),
    };
    afterEach(() => {
      mockThreadId = null;
      vi.unstubAllGlobals();
    });
    // Inside `act`, which renders at its end only what isn't rendered at once:
    // a key pressed in between would undo it.
    const shows = (composer: HTMLTextAreaElement, text: string) =>
      vi.waitFor(() => expect(composer.value).toBe(text));

    it.each([
      ["an open chat", "t-1"],
      ["a new chat", null],
    ])(
      "comes back in %s with its files, ahead of the draft, and the queue goes on",
      async (_where, threadId) => {
        mockThreadId = threadId;
        const { container } = renderChatInterface({
          draftSeed: { text: "first", files: [file] },
        });
        const composer = container.querySelector("textarea")!;
        const enter = (text: string) => {
          fireEvent.change(composer, { target: { value: text } });
          fireEvent.keyDown(composer, { key: "Enter" });
        };
        await act(async () => {});
        enter("first");
        act(() => stream.setLoading(true));
        enter("second");
        enter("third");
        // Still being typed: the next word follows.
        fireEvent.change(composer, { target: { value: "a " } });
        fireEvent.click(
          screen.getByRole("button", { name: "Stop generating" })
        );
        act(() => stream.setLoading(false));
        act(() => {
          stream.setLoading(true);
          // A new chat gets its thread with the first run that isn't stopped.
          if (!threadId) {
            (stream.getOptions()?.onThreadId as (id: string) => void)("t-1");
          }
        });
        // The run of "second" begins, on a thread that has no "first".
        await act(async () => {
          stream.emitMetadata();
          await shows(composer, "first\n\na ");
        });

        expect(screen.getByLabelText("Attached files").textContent).toContain(
          "a.csv"
        );
        expect(submitted()).toEqual([
          expect.stringContaining("- a.csv"),
          "second",
        ]);
        expect(screen.getByLabelText("Queued messages").textContent).toContain(
          "third"
        );
      }
    );

    it("comes back with the one sent and stopped after it, in order", async () => {
      mockThreadId = "t-1";
      const { container } = renderChatInterface();
      const composer = container.querySelector("textarea")!;
      const shown: Message[] = [];
      await act(async () => {});
      for (const text of ["first", "second"]) {
        fireEvent.change(composer, { target: { value: text } });
        fireEvent.keyDown(composer, { key: "Enter" });
        // The SDK shows what was sent at once.
        const { messages } = stream.getSubmitCalls().at(-1)!.values as {
          messages: Message[];
        };
        shown.push(...messages);
        act(() => {
          stream.setMessages([...shown]);
          stream.setLoading(true);
        });
        fireEvent.click(
          screen.getByRole("button", { name: "Stop generating" })
        );
        act(() => stream.setLoading(false));
      }
      // Spaces alone are no draft.
      fireEvent.change(composer, { target: { value: " " } });

      await act(() => shows(composer, "first\n\nsecond"));
    });

    // An upload shows a moment after it is done.
    it("keeps a file that has just been uploaded", async () => {
      mockThreadId = "t-1";
      let uploaded!: (response: Response) => void;
      const upload = new Promise<Response>((resolve) => (uploaded = resolve));
      vi.stubGlobal(
        "fetch",
        vi.fn(() => upload)
      );
      const { container } = renderChatInterface();
      const composer = container.querySelector("textarea")!;
      await act(async () => {});
      for (const text of ["first", "second"]) {
        fireEvent.change(composer, { target: { value: text } });
        fireEvent.keyDown(composer, { key: "Enter" });
        act(() => stream.setLoading(true));
      }
      fireEvent.change(container.querySelector('input[type="file"]')!, {
        target: { files: [new File(["x"], "b.csv")] },
      });
      fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
      act(() => stream.setLoading(false));
      act(() => stream.setLoading(true));

      await act(async () => {
        uploaded(Response.json({ files: [{ ...file, name: "b.csv" }] }));
        await vi.waitFor(() =>
          expect(toast.success).toHaveBeenCalledWith(
            "1 file uploaded to the workspace."
          )
        );
        stream.emitMetadata();
        await shows(composer, "first");
      });

      expect(screen.getByLabelText("Attached files").textContent).toContain(
        "b.csv"
      );
    });

    it("leaves its files behind when another chat is opened", () => {
      mockThreadId = "t-1";
      renderChatInterface({ draftSeed: { text: "first", files: [file] } });
      screen.getByLabelText("Attached files");
      act(() => url.open("t-2"));
      expect(screen.queryByLabelText("Attached files")).toBeNull();
    });
  });

  // Send and Stop take each other's place, under the pointer.
  describe("clicking twice", () => {
    const click = (name: string, detail: number) =>
      fireEvent.click(screen.getByRole("button", { name }), { detail });

    it("on Send doesn't stop the run", () => {
      const { container } = renderChatInterface();
      fireEvent.change(container.querySelector("textarea")!, {
        target: { value: "hi" },
      });
      click("Send message", 1);
      act(() => {
        stream.emitCreated();
        stream.setLoading(true);
      });
      click("Stop generating", 2);
      expect(stream.getStopCallCount()).toBe(0);

      click("Stop generating", 3);
      expect(stream.getStopCallCount()).toBe(1);
    });

    it("on Stop doesn't send what is in the composer", () => {
      const { container } = renderChatInterface();
      act(() => stream.setLoading(true));
      fireEvent.change(container.querySelector("textarea")!, {
        target: { value: "draft" },
      });
      click("Stop generating", 1);
      act(() => stream.setLoading(false));
      click("Send message", 2);
      click("Send message", 3);
      expect(stream.getSubmitCalls()).toHaveLength(0);

      // As the keyboard does.
      click("Send message", 0);
      expect(stream.getSubmitCalls()).toHaveLength(1);
    });

    // In a browser it is Send again before the click is over: a form would
    // take that click as its own and submit the draft.
    it("on Stop once doesn't send it either", () => {
      vi.spyOn(stream, "stop").mockImplementation(async () =>
        flushSync(() => stream.setLoading(false))
      );
      const { container } = renderChatInterface();
      act(() => stream.setLoading(true));
      fireEvent.change(container.querySelector("textarea")!, {
        target: { value: "draft" },
      });
      click("Stop generating", 1);
      screen.getByRole("button", { name: "Send message" });
      expect(stream.getSubmitCalls()).toHaveLength(0);
    });
  });

  it("keeps a queued message while the folder is being read again", () => {
    let readyNow = true;
    const { container } = renderChatInterface({
      projects: { ...mockProjects(), isReady: () => readyNow },
    });
    act(() => {
      stream.setMessages([humanTurn("hi")]);
      stream.setLoading(true);
    });
    const textarea = container.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "follow-up" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    readyNow = false;
    act(() => {
      stream.setLoading(false);
    });

    expect(stream.getSubmitCalls()).toHaveLength(0);
    expect(
      screen.getAllByRole("button", { name: "Steer with this message next" })
    ).toHaveLength(1);
  });

  it("disables the composer submit button while a run is in flight", () => {
    const { container } = renderChatInterface();
    act(() => {
      stream.setLoading(false);
    });
    // Find the composer textarea and type into it so the send button
    // becomes enabled (it's disabled when the textarea is empty too).
    const textarea = container.querySelector("textarea");
    expect(textarea).not.toBeNull();
    act(() => {
      fireEvent.change(textarea!, { target: { value: "hello" } });
    });
    const submitBtn = screen.getByRole("button", { name: /send message/i });
    expect(submitBtn.hasAttribute("disabled")).toBe(false);

    // Now flip to loading — the send button becomes a Stop button.
    act(() => {
      stream.setLoading(true);
    });
    const stopBtn = screen.getByRole("button", { name: /stop/i });
    expect(stopBtn).toBeDefined();
  });

  it("threads the sendMessage callback to the composer (submitting produces a stream submit)", () => {
    const { container } = renderChatInterface();
    const textarea = container.querySelector("textarea");
    act(() => {
      fireEvent.change(textarea!, { target: { value: "hi" } });
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const calls = stream.getSubmitCalls();
    expect(calls).toHaveLength(1);
    const body = calls[0].values as { messages: Array<{ content: string }> };
    expect(body.messages[0].content).toBe("hi");
  });

  it("renders regular ChatMessages while isLoading is true (streaming in progress)", () => {
    renderChatInterface();
    act(() => {
      stream.setMessages([humanTurn("hi"), aiTurn("streaming...")]);
      stream.setLoading(true);
    });
    // Composer flipped to Stop button; message list still renders.
    expect(screen.getAllByTestId("stub-ChatMessage").length).toBeGreaterThan(0);
    // No error surface at this point.
    expect(screen.queryAllByTestId("stub-AskUserInterrupt")).toHaveLength(0);
  });

  it("stops loading and re-enables the composer when the SDK settles", () => {
    renderChatInterface();
    act(() => {
      stream.setLoading(true);
    });
    // The composer submit-slot is a Stop button.
    expect(screen.queryByRole("button", { name: /stop/i })).not.toBeNull();

    act(() => {
      stream.setLoading(false);
    });
    // Back to a Send button — but disabled because the textarea is empty.
    expect(
      screen.queryByRole("button", { name: /send message/i })
    ).not.toBeNull();
  });

  it("surfaces an SDK error as a toast (onError fires, no crash)", async () => {
    const { toast } = await import("sonner");
    renderChatInterface();
    act(() => {
      stream.emitError(new Error("provider outage"));
    });
    expect(toast.error).toHaveBeenCalled();
    const msg = vi.mocked(toast.error).mock.calls[0][0];
    expect(String(msg)).toContain("outage");
  });

  it("surfaces a backend model-fallback notice as a single replaceable toast", async () => {
    const { toast } = await import("sonner");
    renderChatInterface();
    const onCustomEvent = stream.getOptions()?.onCustomEvent as (
      data: unknown,
      options: { namespace?: string[] }
    ) => void;
    act(() => {
      onCustomEvent(
        {
          evoscientist: {
            kind: "fallback_notice",
            text: "Primary model failed: APIError: overloaded",
            style: "yellow",
          },
        },
        { namespace: [] }
      );
    });
    expect(toast.warning).toHaveBeenCalledWith(
      "Primary model failed: APIError: overloaded",
      { id: "model-fallback" }
    );
  });

  describe("model retries", () => {
    const start = (call: string) => ({
      type: "model_call",
      phase: "start",
      call,
    });
    const end = (call: string, status: string) => ({
      type: "model_call",
      phase: "end",
      call,
      status,
    });
    const retry = (extra: Record<string, unknown> = {}) => ({
      type: "model_retry",
      attempt: 2,
      wait_seconds: 1.1,
      reason: "Connection error.",
      budget_left_seconds: 58.9,
      cause: "exception",
      agent: "EvoScientist",
      ...extra,
    });
    // The id of the retry toast shown last.
    const lastRetryToastId = async () => {
      const { toast } = await import("sonner");
      const calls = vi.mocked(toast.warning).mock.calls;
      return (calls[calls.length - 1][1] as { id: string }).id;
    };
    // Ids of the messages the transcript currently shows, in order.
    const shownIds = () => {
      const shown = screen.queryAllByTestId("stub-ChatMessage").length;
      if (shown === 0) return [];
      return getAllProps<{ message: { id: string } }>("ChatMessage")
        .slice(-shown)
        .map((props) => props.message.id);
    };

    beforeEach(async () => {
      const { toast } = await import("sonner");
      vi.mocked(toast.warning).mockClear();
      vi.mocked(toast.dismiss).mockClear();
    });

    it("shows a retry as a toast and clears it once the retried call ends clean", async () => {
      const { toast } = await import("sonner");
      renderChatInterface();
      act(() => {
        stream.emitCustomEvent(start("c1"));
        stream.emitCustomEvent(end("c1", "failed"));
        stream.emitCustomEvent(retry());
      });
      expect(toast.warning).toHaveBeenCalledWith(
        "Model request failed (Connection error.); retrying in 1 s (attempt 2)",
        expect.objectContaining({
          id: expect.stringMatching(/^model-retry-\d+$/),
          duration: 5100,
          closeButton: true,
        })
      );
      act(() => {
        stream.emitCustomEvent(start("c2"));
      });
      expect(toast.dismiss).not.toHaveBeenCalled();
      act(() => {
        stream.emitCustomEvent(end("c2", "clean"));
      });
      expect(toast.dismiss).toHaveBeenCalledWith(await lastRetryToastId());
    });

    it("drops the failed call's half answer when the backend retries", () => {
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("say hello", "h1")]);
        stream.emitCustomEvent(start("c1"));
        stream.setMessages([
          humanTurn("say hello", "h1"),
          aiTurn("PARTIAL text", "partial"),
        ]);
      });
      expect(shownIds()).toEqual(["h1", "partial"]);
      act(() => {
        stream.emitCustomEvent(end("c1", "failed"));
      });
      // A failed call alone changes nothing: the run may still end in an error.
      expect(shownIds()).toEqual(["h1", "partial"]);
      act(() => {
        stream.emitCustomEvent(retry());
      });
      expect(shownIds()).toEqual(["h1"]);
      act(() => {
        stream.emitCustomEvent(start("c2"));
        stream.setMessages([
          ...stream.getSnapshot().messages,
          aiTurn("Hello!", "answer"),
        ]);
        stream.emitCustomEvent(end("c2", "clean"));
      });
      expect(shownIds()).toEqual(["h1", "answer"]);
    });

    it("drops a failed call's output when the next model starts without a retry (fallback chain)", () => {
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("q", "h1"), aiTurn("earlier", "a0")]);
        stream.emitCustomEvent(start("c1"));
        stream.setMessages([
          humanTurn("q", "h1"),
          aiTurn("earlier", "a0"),
          aiTurn("PARTIAL", "partial"),
        ]);
        stream.emitCustomEvent(end("c1", "error"));
        stream.emitCustomEvent(start("c2"));
      });
      expect(shownIds()).toEqual(["h1", "a0"]);
    });

    it("keeps a clean call's answer, and a call whose end mark never came, when the next call starts", () => {
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("q", "h1")]);
        stream.emitCustomEvent(start("c1"));
        stream.setMessages([humanTurn("q", "h1"), aiTurn("first", "a1")]);
        stream.emitCustomEvent(end("c1", "clean"));
        stream.emitCustomEvent(start("c2"));
        stream.setMessages([
          humanTurn("q", "h1"),
          aiTurn("first", "a1"),
          aiTurn("second", "a2"),
        ]);
        // No end mark for c2: losing a good answer is worse than keeping a bad one.
        stream.emitCustomEvent(start("c3"));
      });
      expect(shownIds()).toEqual(["h1", "a1", "a2"]);
    });

    it("ignores an end mark that belongs to another call", () => {
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("q", "h1")]);
        stream.emitCustomEvent(start("c1"));
        stream.setMessages([humanTurn("q", "h1"), aiTurn("answer", "a1")]);
        stream.emitCustomEvent(end("other", "failed"));
        stream.emitCustomEvent(start("c2"));
      });
      expect(shownIds()).toEqual(["h1", "a1"]);
    });

    it("never applies a sub-agent's call marks to the main agent's calls", () => {
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("q", "h1")]);
        stream.emitCustomEvent(start("c1"));
        stream.setMessages([
          humanTurn("q", "h1"),
          aiTurn("PARTIAL", "partial"),
        ]);
        stream.emitCustomEvent(end("c1", "failed"));
        stream.emitCustomEvent(start("s1"), ["tools:abc"]);
      });
      // The main agent's own retry (or next call) decides; a sub-agent's start does not.
      expect(shownIds()).toEqual(["h1", "partial"]);
      act(() => {
        stream.emitCustomEvent(retry());
      });
      expect(shownIds()).toEqual(["h1"]);
    });

    it("names a sub-agent's retry and leaves the transcript alone", async () => {
      const { toast } = await import("sonner");
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("q", "h1")]);
        // The main agent's call is still open (its end mark has not come).
        stream.emitCustomEvent(start("m0"));
        stream.setMessages([humanTurn("q", "h1"), aiTurn("main", "a1")]);
        stream.emitCustomEvent(start("s1"), ["tools:abc"]);
        stream.emitCustomEvent(end("s1", "failed"), ["tools:abc"]);
        stream.emitCustomEvent(retry({ agent: "code-agent" }), ["tools:abc"]);
      });
      expect(toast.warning).toHaveBeenCalledWith(
        "code-agent: Model request failed (Connection error.); retrying in 1 s (attempt 2)",
        expect.objectContaining({
          id: expect.stringMatching(/^model-retry-\d+$/),
        })
      );
      expect(shownIds()).toEqual(["h1", "a1"]);
      // The main agent's clean call is not the sub-agent's recovery.
      act(() => {
        stream.emitCustomEvent(start("m1"));
        stream.emitCustomEvent(end("m1", "clean"));
      });
      expect(toast.dismiss).not.toHaveBeenCalled();
      act(() => {
        stream.emitCustomEvent(start("s2"), ["tools:abc"]);
        stream.emitCustomEvent(end("s2", "clean"), ["tools:abc"]);
      });
      expect(toast.dismiss).toHaveBeenCalledWith(await lastRetryToastId());
    });

    it("clears a retry toast that is still up when the run ends, however it ends", async () => {
      const { toast } = await import("sonner");
      renderChatInterface();
      act(() => {
        stream.setLoading(true);
        stream.emitCustomEvent(retry());
      });
      expect(toast.dismiss).not.toHaveBeenCalled();
      act(() => {
        stream.setLoading(false);
      });
      expect(toast.dismiss).toHaveBeenCalledWith(await lastRetryToastId());
    });

    it("keeps retry state through a failed history fetch while the run streams", async () => {
      // The SDK reports a failed history fetch through the same onError.
      const { toast } = await import("sonner");
      renderChatInterface();
      act(() => {
        stream.setLoading(true);
        stream.setMessages([humanTurn("q", "h1")]);
        stream.emitCustomEvent(start("c1"));
        stream.setMessages([
          humanTurn("q", "h1"),
          aiTurn("PARTIAL", "partial"),
        ]);
        stream.emitError(new Error("Failed to fetch"));
        stream.emitCustomEvent(end("c1", "failed"));
        stream.emitCustomEvent(retry());
      });
      expect(shownIds()).toEqual(["h1"]);
      act(() => {
        stream.emitError(new Error("Failed to fetch"));
      });
      expect(toast.dismiss).not.toHaveBeenCalled();
    });

    it("clears a retry toast when the chat unmounts (thread switch, New Chat)", async () => {
      const { toast } = await import("sonner");
      const { unmount } = renderChatInterface();
      act(() => {
        stream.emitCustomEvent(retry());
      });
      unmount();
      expect(toast.dismiss).toHaveBeenCalledWith(await lastRetryToastId());
    });

    it("does not touch toasts on a run that never retried", async () => {
      const { toast } = await import("sonner");
      renderChatInterface();
      act(() => {
        stream.emitCustomEvent(start("c1"));
        stream.emitCustomEvent(end("c1", "clean"));
        stream.emitFinish();
      });
      expect(toast.warning).not.toHaveBeenCalled();
      expect(toast.dismiss).not.toHaveBeenCalled();
    });
  });

  /** Thread t-1 waits for an approval of `command`, on the server and on the
   *  stream; its latest run ended with `runStatus`. */
  const waitForApproval = (
    command: string,
    runStatus: string,
    call = aiToolCallTurn("execute", { command }, "t1"),
    interrupt = executeInterrupt(command)
  ) => {
    const client = getActiveMockClient();
    const messages = [humanTurn("go"), call];
    client.setThreadState("t-1", {
      metadata: { run_id: "run-1" },
      next: ["tools"],
      tasks: [{ interrupts: [interrupt] }],
      values: { messages },
    });
    client.setThreadRecord("t-1", { status: "interrupted" });
    client.setRuns("t-1", { run_id: "run-1", status: runStatus });
    act(() => {
      stream.setMessages(messages);
      stream.setInterrupt(interrupt);
    });
  };

  it("resumes with the deployment's approval policy while auto-approve is off, without opening a card", async () => {
    resetApprovalPolicySupport();
    mockThreadId = "t-1";
    mockDeployment = { deploymentUrl: "http://127.0.0.1:6174", apiKey: "" };
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(JSON.stringify({ decisions: [{ type: "approve" }] }), {
          status: 200,
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      renderChatInterface();
      waitForApproval("git status", "success");

      // Asked, not decided yet: the card stays quiet instead of flashing.
      expect(
        getLastProps<{ approvalAutoResolves: boolean }>("ActionGroup")
          ?.approvalAutoResolves
      ).toBe(true);

      await waitFor(() => expect(stream.getSubmitCalls()).toHaveLength(1));
      const opts = stream.getSubmitCalls()[0].options as {
        command: { resume: Record<string, { decisions: unknown[] }> };
      };
      expect(opts.command.resume["int-1"].decisions).toEqual([
        { type: "approve" },
      ]);
      // Other parts of the page fetch too (workspace listing), so look for the
      // policy call rather than assuming it came first.
      expect(
        fetchMock.mock.calls.some(
          ([url]) => String(url) === "http://127.0.0.1:6174/api/policy"
        )
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      mockThreadId = null;
      mockDeployment = { deploymentUrl: null, apiKey: "" };
    }
  });

  // The server lists an approval as pending after a stop too: only how its run
  // ended tells whether it still waits for an answer.
  describe("with auto-approve on", () => {
    /** Sends "go", queues `followUps` behind it, and lets the run end with
     *  `runStatus` and an approval pending, for `call`. Resolves with the
     *  composer. */
    const runToApproval = async (
      runStatus: string,
      {
        followUps = [],
        call,
        interrupt,
      }: {
        followUps?: string[];
        call?: Message;
        interrupt?: ReturnType<typeof executeInterrupt>;
      } = {}
    ) => {
      const { container } = renderChatInterface();
      const composer = container.querySelector("textarea")!;
      await answers();
      expect(composer.disabled).toBe(false);
      const enter = (text: string) => {
        fireEvent.change(composer, { target: { value: text } });
        fireEvent.keyDown(composer, { key: "Enter" });
      };
      enter("go");
      act(() => stream.setLoading(true));
      followUps.forEach(enter);
      waitForApproval("ls", runStatus, call, interrupt);
      act(() => stream.setLoading(false));
      return composer;
    };
    /** Lets the server answer. */
    const answers = () => act(async () => {});
    const sentAfterGo = () => stream.getSubmitCalls().slice(1);
    const group = () =>
      getLastProps<{
        approvalAutoResolves: boolean;
        actionRequests: unknown[];
      }>("ActionGroup");

    beforeEach(() => {
      mockThreadId = "t-1";
      setThreadAutoApprove("t-1", true);
    });

    afterEach(() => {
      vi.useRealTimers();
      mockThreadId = null;
      setThreadAutoApprove("t-1", false);
    });

    it("approves once the server says the run paused, with no card meanwhile", async () => {
      await runToApproval("success");
      expect(sentAfterGo()).toHaveLength(0);
      expect(group()?.actionRequests).toHaveLength(1);
      expect(group()?.approvalAutoResolves).toBe(true);

      await answers();
      expect(sentAfterGo()).toHaveLength(1);
      expect(sentAfterGo()[0].options).toMatchObject({
        command: { resume: { "int-1": { decisions: [{ type: "approve" }] } } },
      });
    });

    const writesOutside = {
      name: "execute",
      args: { command: "ls", extra_write_paths: ["~/.gitconfig"] },
    };

    it("leaves a command that asks to write outside the sandbox to the user", async () => {
      const interrupt = multiActionInterrupt([writesOutside]);
      await runToApproval("success", { interrupt });
      await answers();
      expect(sentAfterGo()).toHaveLength(0);
      expect(group()).toMatchObject({
        actionRequests: [writesOutside],
        approvalAutoResolves: false,
        isLoading: false,
      });
    });

    it("shows the cards of a sub-agent's batch with such a command", async () => {
      const call = aiToolCallTurn("task", { subagent_type: "code-agent" });
      const interrupt = multiActionInterrupt([
        { name: "execute", args: { command: "ls" } },
        writesOutside,
      ]);
      await runToApproval("success", { call, interrupt });
      await answers();
      expect(sentAfterGo()).toHaveLength(0);
      expect(screen.getAllByRole("button", { name: "Approve" })).toHaveLength(
        2
      );
      expect(screen.getByText(/~\/\.gitconfig/)).toBeTruthy();
    });

    it("approves nothing of a stopped run, and frees the composer", async () => {
      const composer = await runToApproval("interrupted");
      expect(composer.disabled).toBe(true);

      await answers();
      expect(composer.disabled).toBe(false);
      expect(group()?.actionRequests).toEqual([]);
      expect(sentAfterGo()).toHaveLength(0);
    });

    it("asks for a click when the run failed", async () => {
      const composer = await runToApproval("error");
      await answers();
      expect(group()?.approvalAutoResolves).toBe(false);
      expect(composer.disabled).toBe(true);
      expect(sentAfterGo()).toHaveLength(0);
    });

    it("offers no button on a sub-agent's card before the server has answered", async () => {
      const call = aiToolCallTurn("task", { subagent_type: "code-agent" });
      await runToApproval("error", { call });
      expect(screen.getByText("Approval requested by code-agent")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();

      await answers();
      expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    });

    it.each([
      ["ActionGroup", ""],
      ["ChatMessage", "Listing the files."],
    ])(
      "lets the card in a %s wait for the server too",
      async (card, content) => {
        const call = aiToolCallTurn("execute", { command: "ls" }, "t1");
        await runToApproval("error", { call: { ...call, content } as Message });
        const inline = () =>
          getLastProps<{ isLoading: boolean; actionRequests: unknown[] }>(card);
        expect(inline()?.actionRequests).toHaveLength(1);
        expect(inline()?.isLoading).toBe(true);

        await answers();
        expect(inline()?.actionRequests).toHaveLength(1);
        expect(inline()?.isLoading).toBe(false);
      }
    );

    it("offers no button while the run still works, and approves once it has paused", async () => {
      vi.useFakeTimers();
      const later = () =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
        });
      const call = aiToolCallTurn("task", { subagent_type: "code-agent" });
      await runToApproval("running", { call });
      await later();
      // A click could be overruled by the automatic answer on its way.
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
      expect(sentAfterGo()).toHaveLength(0);

      waitForApproval("ls", "success", call);
      await later();
      expect(sentAfterGo()).toHaveLength(1);
    });

    it("offers the button again when the automatic answer got lost", async () => {
      const call = aiToolCallTurn("task", { subagent_type: "code-agent" });
      await runToApproval("success", { call });
      await answers();
      expect(sentAfterGo()).toHaveLength(1);
      act(() => stream.setLoading(true));
      act(() => stream.setLoading(false));

      await answers();
      expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
      expect(sentAfterGo()).toHaveLength(1);
    });

    it("holds a queued message until the server says the run was stopped", async () => {
      let answer!: () => void;
      const { list } = getActiveMockClient().runs;
      const read = list.getMockImplementation()!;
      list.mockImplementation(async (id) => {
        await new Promise<void>((resolve) => (answer = resolve));
        return read(id);
      });
      await runToApproval("interrupted", { followUps: ["next"] });
      await answers();
      expect(screen.getByLabelText("Queued messages")).toBeTruthy();
      expect(sentAfterGo()).toHaveLength(0);

      await act(async () => answer());
      expect(sentAfterGo()).toHaveLength(1);
      expect(sentAfterGo()[0].values).toMatchObject({
        messages: [{ type: "human", content: "next" }],
      });
    });
  });

  it("hands the decision to the user when the deployment defers and auto-approve is off", async () => {
    resetApprovalPolicySupport();
    mockThreadId = "t-1";
    mockDeployment = { deploymentUrl: "http://127.0.0.1:6174", apiKey: "" };
    let defer!: () => void;
    const asked = new Promise<void>((resolve) => (defer = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).endsWith("/api/policy")) await asked;
        return new Response(JSON.stringify({ decisions: null }));
      })
    );
    const group = () => getLastProps("ActionGroup");
    try {
      renderChatInterface();
      waitForApproval("ls", "success");
      await act(async () => {});
      expect(group()).toMatchObject({
        approvalAutoResolves: true,
        isLoading: true,
      });

      defer();
      await waitFor(() =>
        expect(group()).toMatchObject({
          approvalAutoResolves: false,
          isLoading: false,
        })
      );
      expect(stream.getSubmitCalls()).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      mockThreadId = null;
      mockDeployment = { deploymentUrl: null, apiKey: "" };
    }
  });

  it("lets an approval wait while the run streams or its project can't take it", () => {
    const loading = () =>
      getLastProps<{ isLoading: boolean }>("ActionGroup")?.isLoading;
    const { rerender } = renderChatInterface();
    act(() => stream.setLoading(true));
    waitForApproval("ls", "running");
    expect(loading()).toBe(true);
    act(() => stream.setLoading(false));
    expect(loading()).toBe(false);

    const projects = { ...mockProjects(), refreshing: true };
    rerender(chatInterfaceTree({ projects }));
    expect(loading()).toBe(true);
  });

  it("asks the deployment the provider is connected to, not a stored one", async () => {
    // Reconnecting (HealthIndicator) swaps the deployment without remounting
    // the chat, so a URL read once from storage would go on asking the old one.
    resetApprovalPolicySupport();
    localStorage.setItem(
      "evoscientist-config",
      JSON.stringify({
        deploymentUrl: "http://stale.invalid:6174",
        assistantId: "EvoScientist",
      })
    );
    mockDeployment = { deploymentUrl: "http://127.0.0.1:7001", apiKey: "" };
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(JSON.stringify({ decisions: null }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      renderChatInterface();
      act(() => {
        stream.setMessages([
          humanTurn("run ls"),
          aiToolCallTurn("execute", { command: "ls" }, "t1"),
        ]);
        stream.setInterrupt(executeInterrupt("ls"));
      });
      await waitFor(() =>
        expect(
          fetchMock.mock.calls.some(([url]) =>
            String(url).endsWith("/api/policy")
          )
        ).toBe(true)
      );
      const asked = fetchMock.mock.calls
        .map(([url]) => String(url))
        .filter((url) => url.endsWith("/api/policy"));
      expect(asked).toEqual(["http://127.0.0.1:7001/api/policy"]);
    } finally {
      vi.unstubAllGlobals();
      localStorage.removeItem("evoscientist-config");
      mockDeployment = { deploymentUrl: null, apiKey: "" };
    }
  });

  it("keeps the fallback card's buttons disabled until the deployment has answered", async () => {
    // A sub-agent's request has no tool call to bind to, so its card is always
    // on screen. Deciding by hand while the deployment is still being asked
    // would race the decision it is about to return.
    resetApprovalPolicySupport();
    mockDeployment = { deploymentUrl: "http://127.0.0.1:6174", apiKey: "" };
    let release: (r: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        String(url).endsWith("/api/policy")
          ? new Promise<Response>((resolve) => (release = resolve))
          : Promise.resolve(new Response("{}", { status: 200 }))
      )
    );
    try {
      renderChatInterface();
      act(() => {
        stream.setMessages([
          humanTurn("go"),
          aiToolCallTurn("task", { subagent_type: "code-agent" }, "t1"),
        ]);
        stream.setInterrupt(executeInterrupt("ls"));
      });
      expect(screen.getByText("Approval requested by code-agent")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();

      await act(async () => {
        release(
          new Response(JSON.stringify({ decisions: null }), { status: 200 })
        );
        await Promise.resolve();
      });
      await waitFor(() => {
        const approve = screen.getByRole("button", { name: "Approve" });
        expect((approve as HTMLButtonElement).disabled).toBe(false);
      });
    } finally {
      vi.unstubAllGlobals();
      mockDeployment = { deploymentUrl: null, apiKey: "" };
    }
  });

  it.each([
    ["interrupted", "stopped"],
    ["busy", "pending"],
  ])(
    "marks an unanswered tool call on a %s thread as %s",
    async (threadStatus, expected) => {
      // A run that was stopped leaves a tool call with no result. It may only
      // stop spinning once the server says nothing is working on the thread.
      mockThreadId = "t-1";
      const client = getActiveMockClient();
      const messages = [
        humanTurn("run it"),
        aiToolCallTurn("execute", { command: "sleep 600" }, "t1"),
      ];
      client.setThreadState("t-1", {
        next: ["tools"],
        tasks: [],
        values: { messages },
      });
      client.setThreadRecord("t-1", { status: threadStatus });
      try {
        renderChatInterface();
        act(() => {
          stream.setMessages(messages);
        });
        const statusOf = () =>
          getLastProps<{
            items: Array<{ toolCalls: Array<{ status: string }> }>;
          }>("ActionGroup")?.items[0].toolCalls[0].status;
        await waitFor(() =>
          expect(client.threads.get.mock.calls.length).toBeGreaterThan(0)
        );
        await waitFor(() => expect(statusOf()).toBe(expected));
      } finally {
        mockThreadId = null;
      }
    }
  );

  it("keeps an earlier turn's unanswered tool call stopped while a new run streams", () => {
    // Once the user has moved on to another turn nothing can answer the old
    // call any more, whatever the current run is doing — it must not start
    // spinning again just because something is loading.
    renderChatInterface();
    act(() => {
      stream.setMessages([
        humanTurn("run it", "h1"),
        aiToolCallTurn("execute", { command: "sleep 600" }, "t1"),
        humanTurn("never mind, do this instead", "h2"),
        aiToolCallTurn("execute", { command: "ls" }, "t2"),
      ]);
      stream.setLoading(true);
    });
    const groups = getAllProps<{
      items: Array<{
        message: { id: string };
        toolCalls: Array<{ status: string }>;
      }>;
    }>("ActionGroup");
    const statusOf = (messageId: string) =>
      [...groups]
        .reverse()
        .flatMap((g) => g.items)
        .find((item) => item.message.id === messageId)?.toolCalls[0].status;
    expect(statusOf("t1")).toBe("stopped");
    expect(statusOf("t2")).toBe("pending");
  });

  it("marks a tool call whose result failed as an error", () => {
    renderChatInterface();
    act(() => {
      stream.setMessages([
        humanTurn("edit it", "h1"),
        aiToolCallTurn("edit_file", { old_string: "a", new_string: "b" }, "t1"),
        {
          ...toolResultTurn("Error: String not found", "t1r", "t1c"),
          status: "error",
        } as unknown as Message,
        aiToolCallTurn("ls", { path: "/ws" }, "t2"),
        {
          ...toolResultTurn("a.txt", "t2r", "t2c"),
          status: "success",
        } as unknown as Message,
        // A tool message without a status is a success.
        aiToolCallTurn("read_file", { file_path: "/ws/a.txt" }, "t3"),
        toolResultTurn("hello", "t3r", "t3c"),
      ]);
    });
    const groups = getAllProps<{
      items: Array<{
        message: { id: string };
        toolCalls: Array<{ status: string }>;
      }>;
    }>("ActionGroup");
    const statusOf = (messageId: string) =>
      [...groups]
        .reverse()
        .flatMap((g) => g.items)
        .find((item) => item.message.id === messageId)?.toolCalls[0].status;
    expect(statusOf("t1")).toBe("error");
    expect(statusOf("t3")).toBe("completed");
    expect(statusOf("t2")).toBe("completed");
  });

  it("names the one sub-agent with a name on the fallback approval", () => {
    renderChatInterface();
    act(() => {
      stream.setMessages([
        humanTurn("go"),
        {
          id: "t1",
          type: "ai",
          content: "",
          tool_calls: [
            { id: "b1", name: "task", args: { subagent_type: "  " } },
            { id: "c1", name: "task", args: { subagent_type: "code-agent" } },
          ],
        } as unknown as Message,
      ]);
      stream.setInterrupt(executeInterrupt("ls"));
    });

    expect(screen.getByText("Approval requested by code-agent")).toBeTruthy();
  });

  it("names the sub-agent still running, not one that failed, on the fallback approval", () => {
    renderChatInterface();
    act(() => {
      stream.setMessages([
        humanTurn("go"),
        {
          id: "t1",
          type: "ai",
          content: "",
          tool_calls: [
            {
              id: "w1",
              name: "task",
              args: { subagent_type: "writing-agent" },
            },
            { id: "c1", name: "task", args: { subagent_type: "code-agent" } },
          ],
        } as unknown as Message,
        {
          ...toolResultTurn("Error: writing-agent failed", "w1r", "w1"),
          status: "error",
        } as unknown as Message,
      ]);
      stream.setInterrupt(executeInterrupt("ls"));
    });

    expect(screen.getByText("Approval requested by code-agent")).toBeTruthy();
  });

  it("gives a new turn's approval to its own tool call, not to a stopped one of the same name", () => {
    // Statuses are dealt out by tool name, oldest message first. A dead
    // `execute` left behind by Stop must not claim the next turn's approval.
    renderChatInterface();
    act(() => {
      stream.setMessages([
        humanTurn("run it", "h1"),
        aiToolCallTurn("execute", { command: "sleep 600" }, "t1"),
        humanTurn("list files instead", "h2"),
        aiToolCallTurn("execute", { command: "ls" }, "t2"),
      ]);
      stream.setInterrupt(executeInterrupt("ls"));
    });
    const groups = getAllProps<{
      items: Array<{
        message: { id: string };
        toolCalls: Array<{ status: string }>;
      }>;
    }>("ActionGroup");
    const statusOf = (messageId: string) =>
      [...groups]
        .reverse()
        .flatMap((g) => g.items)
        .find((item) => item.message.id === messageId)?.toolCalls[0].status;
    expect(statusOf("t1")).toBe("stopped");
    expect(statusOf("t2")).toBe("interrupted");
    // Bound inline, so it is not mislabelled as a sub-agent's request.
    expect(screen.queryByText(/^Approval requested by/)).toBeNull();
  });

  it("keeps a pinned skill message inside its turn, between the user message and the reply", () => {
    // The backend appends the pinned SKILL.md as a human message right after
    // the user's. It must neither start a turn of its own for the earlier
    // calls nor reorder the transcript.
    const pinned = {
      id: "p1",
      type: "human",
      content: '<skill name="paper-review">body</skill>',
      additional_kwargs: {
        lc_source: "pinned_skill",
        skill: { name: "paper-review" },
      },
    } as unknown as Message;
    renderChatInterface();
    act(() => {
      stream.setMessages([
        humanTurn("run it", "h1"),
        aiToolCallTurn("execute", { command: "sleep 600" }, "t1"),
        humanTurn("/paper-review check it", "h2"),
        pinned,
        aiToolCallTurn("execute", { command: "ls" }, "t2"),
      ]);
      stream.setInterrupt(executeInterrupt("ls"));
    });
    const shown = screen.getAllByTestId("stub-ChatMessage").length;
    const order = getAllProps<{ message: { id: string } }>("ChatMessage")
      .slice(-shown)
      .map((props) => props.message.id);
    expect(order).toEqual(["h1", "h2", "p1"]);
    const groups = getAllProps<{
      items: Array<{
        message: { id: string };
        toolCalls: Array<{ status: string }>;
      }>;
    }>("ActionGroup");
    const statusOf = (messageId: string) =>
      [...groups]
        .reverse()
        .flatMap((g) => g.items)
        .find((item) => item.message.id === messageId)?.toolCalls[0].status;
    expect(statusOf("t1")).toBe("stopped");
    expect(statusOf("t2")).toBe("interrupted");
  });

  it("flows autoApprove state from thread-local storage into ActionGroup props", () => {
    // Seed storage BEFORE mount so ChatInterface's initial useState reads
    // the persisted value. threadId is null on a fresh chat -> the sentinel
    // "__new__" key holds the pending-new-chat setting.
    setThreadAutoApprove(null, true);

    renderChatInterface();
    act(() => {
      stream.setMessages([aiToolCallTurn("execute", { command: "ls" }, "t1")]);
      stream.setInterrupt(executeInterrupt("ls"));
    });

    const passes = getAllProps<{ autoApprove: boolean }>("ActionGroup");
    expect(passes.length).toBeGreaterThan(0);
    // The prop that ActionGroup ends up seeing reflects the seeded storage.
    expect(passes[passes.length - 1].autoApprove).toBe(true);
  });

  it("dedupes duplicate tool_call ids within one AI message (no duplicate keys)", () => {
    // Regression: LangChain's streaming merge (made likelier by aborting a run
    // mid-tool-call) can leave the same tool_call twice in one AI message. The
    // render keys off tool_call.id, so a repeat threw React's "two children with
    // the same key" and duplicated the box. processedMessages must collapse it.
    renderChatInterface();
    act(() => {
      stream.setMessages([
        {
          id: "a1",
          type: "ai",
          content: "",
          tool_calls: [
            { id: "dup1", name: "execute", args: { command: "ls" } },
            { id: "dup1", name: "execute", args: { command: "ls" } },
          ],
        } as unknown as Message,
      ]);
    });
    const groups = getAllProps<{
      items: Array<{ toolCalls: Array<{ id: string }> }>;
    }>("ActionGroup");
    expect(groups.length).toBeGreaterThan(0);
    const ids = groups[groups.length - 1].items.flatMap((item) =>
      item.toolCalls.map((tc) => tc.id)
    );
    expect(ids).toEqual(["dup1"]);
  });

  it("keeps a dropped duplicate's args and stable fallback keys for id-less calls", () => {
    // The streaming merge can also split a call's data across the duplicate
    // copies (kept copy args-less, repeat carrying the real args) — the kept
    // copy must adopt them, or an args-less `task` survivor vanishes from the
    // render. An id-less call after the collapsed duplicate keeps its
    // pre-filter fallback key, so the collapse doesn't remount its box.
    renderChatInterface();
    act(() => {
      stream.setMessages([
        {
          id: "a1",
          type: "ai",
          content: "",
          tool_calls: [
            { id: "dup1", name: "execute", args: {} },
            { id: "dup1", name: "execute", args: { command: "ls" } },
            { name: "execute", args: { command: "pwd" } },
          ],
        } as unknown as Message,
      ]);
    });
    const groups = getAllProps<{
      items: Array<{
        toolCalls: Array<{ id: string; args: Record<string, unknown> }>;
      }>;
    }>("ActionGroup");
    expect(groups.length).toBeGreaterThan(0);
    const calls = groups[groups.length - 1].items.flatMap(
      (item) => item.toolCalls
    );
    expect(calls.map((tc) => tc.id)).toEqual(["dup1", "a1-tool-2-execute"]);
    expect(calls[0].args).toEqual({ command: "ls" });
    expect(calls[1].args).toEqual({ command: "pwd" });
  });

  it("donates the duplicate's name to an empty-name kept copy", () => {
    // Only the additional_kwargs path can normalize to an empty name (the
    // top-level tool_calls path filters those out). An undonated name renders
    // as "unknown" and breaks pending-action matching for the real call.
    renderChatInterface();
    act(() => {
      stream.setMessages([
        {
          id: "a2",
          type: "ai",
          content: "",
          additional_kwargs: {
            tool_calls: [
              { id: "dup2", function: { name: "", arguments: "{}" } },
              {
                id: "dup2",
                function: { name: "execute", arguments: '{"command":"ls"}' },
              },
            ],
          },
        } as unknown as Message,
      ]);
    });
    const groups = getAllProps<{
      items: Array<{
        toolCalls: Array<{
          id: string;
          name: string;
          args: Record<string, unknown>;
        }>;
      }>;
    }>("ActionGroup");
    expect(groups.length).toBeGreaterThan(0);
    const calls = groups[groups.length - 1].items.flatMap(
      (item) => item.toolCalls
    );
    expect(calls.map((tc) => [tc.id, tc.name])).toEqual([["dup2", "execute"]]);
    expect(calls[0].args).toEqual({ command: "ls" });
  });

  describe("file pane bridge", () => {
    let pane: FilePaneContextValue | null = null;
    function Probe() {
      pane = useFilePane();
      return null;
    }
    const FilePaneWrapper = ({ children }: { children: React.ReactNode }) => (
      <TestProjectsProvider>
        <FilePaneProvider>
          <Probe />
          {children}
        </FilePaneProvider>
      </TestProjectsProvider>
    );

    beforeEach(() => {
      pane = null;
    });

    it("hands the conversation's agent files to the file pane", async () => {
      stream.setValues({ files: { "notes.md": "hi" } });
      renderChatInterface({ wrapper: FilePaneWrapper });
      await waitFor(() =>
        expect(pane?.chat?.files).toEqual({ "notes.md": "hi" })
      );
    });

    it("signals a finished tool call, not the history it loaded with", async () => {
      const history = [
        humanTurn(),
        aiToolCallTurn("write_file", { file_path: "a.md" }, "t1"),
        toolResultTurn("ok", "t1r", "t1c"),
      ];
      stream.setMessages(history);
      renderChatInterface({ wrapper: FilePaneWrapper });
      await waitFor(() => expect(pane).not.toBeNull());
      expect(pane!.refreshTick).toBe(0);

      // A new message without a tool result: the loaded history still
      // doesn't count.
      const withReply = [...history, aiTurn("working on it", "a2")];
      await act(async () => {
        stream.setMessages(withReply);
      });
      expect(pane!.refreshTick).toBe(0);

      act(() =>
        stream.setMessages([
          ...withReply,
          aiToolCallTurn("execute", { command: "ls" }, "t2"),
          toolResultTurn("ok", "t2r", "t2c"),
        ])
      );
      await waitFor(() => expect(pane!.refreshTick).toBe(1));
    });

    it("signals the end of a turn", async () => {
      stream.setLoading(true);
      renderChatInterface({ wrapper: FilePaneWrapper });
      await waitFor(() => expect(pane).not.toBeNull());
      act(() => stream.setLoading(false));
      await waitFor(() => expect(pane!.refreshTick).toBe(1));
    });
  });

  // The composer's `/` menu: installed skills to pin (useSlashMenu has the
  // detail; this is the wiring into the real composer).
  describe("ChatInterface `/` menu", () => {
    beforeEach(() => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          String(url).includes("/api/skills/pinnable")
            ? new Response(
                JSON.stringify({
                  skills: [
                    {
                      name: "paper-writing",
                      description: "Write a paper",
                      source: "global",
                    },
                  ],
                })
              )
            : new Response("{}")
        )
      );
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const typeInComposer = (container: HTMLElement, text: string) => {
      const textarea = container.querySelector("textarea")!;
      act(() => textarea.focus());
      fireEvent.change(textarea, { target: { value: text } });
      return textarea;
    };

    it("inserts a skill with Enter instead of sending", async () => {
      const { container } = renderChatInterface();
      const textarea = typeInComposer(container, "/pa");
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(1)
      );
      fireEvent.keyDown(textarea, { key: "Enter" });
      // The skill shows as a chip ahead of the (empty) text.
      expect(
        container.querySelector('[data-slot="composer-chip"]')?.textContent
      ).toBe("paper-writing");
      expect(textarea.value).toBe("");
      expect(stream.getSubmitCalls()).toHaveLength(0);
    });

    // Independent review, checkpoint A: one skill a message, so picking
    // another replaces a skill typed out before it.
    it("replaces a typed skill with the one picked", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                skills: [
                  {
                    name: "paper-writing",
                    description: "Write a paper",
                    source: "global",
                  },
                  {
                    name: "paper-review",
                    description: "Review a paper",
                    source: "global",
                  },
                ],
              })
            )
        )
      );
      const { container } = renderChatInterface();
      const textarea = typeInComposer(container, "/paper-review /pa");
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(1)
      );
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(
        [...container.querySelectorAll('[data-slot="composer-chip"]')].map(
          (c) => c.textContent
        )
      ).toEqual(["paper-writing"]);
      expect(textarea.value).toBe("");
    });

    // The Model page is on every backend; goalCommand.test has the menu
    // with the Goal page too.
    it("offers the Model page above the skills and opens it when chosen", async () => {
      const { container } = renderChatInterface();
      const textarea = typeInComposer(container, "/");
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(2)
      );
      const rows = screen.getAllByRole("option").map((o) => o.textContent);
      expect(rows[0]).toContain("Model");
      expect(rows[0]).toContain("Change the model for this chat");
      expect(rows[1]).toContain("/paper-writing");
      fireEvent.click(screen.getAllByRole("option")[0]);
      expect(screen.getByRole("listbox", { name: "Model" })).toBeTruthy();
      expect(textarea.value).toBe("");
      expect(stream.getSubmitCalls()).toHaveLength(0);
    });

    it("sets the model from the Model page, and resets it to the default", async () => {
      const { container } = renderChatInterface();
      const openModelPage = async () => {
        const textarea = typeInComposer(container, "/mo");
        await waitFor(() =>
          expect(screen.getAllByRole("option")).toHaveLength(1)
        );
        fireEvent.keyDown(textarea, { key: "Enter" });
        return textarea;
      };
      // A model other than the default, by name.
      let textarea = typeInComposer(
        container,
        "/model claude-haiku-4-5 anthropic"
      );
      fireEvent.keyDown(textarea, { key: "Enter" });
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          "Model set to claude-haiku-4-5 (anthropic)."
        )
      );
      expect(screen.queryByRole("listbox")).toBeNull();
      // Back on the page: Reset to default is the last row.
      textarea = await openModelPage();
      const active = () =>
        document.getElementById(
          textarea.getAttribute("aria-activedescendant") ?? ""
        );
      expect(screen.getByText("Current: claude-haiku-4-5")).toBeTruthy();
      const rows = screen.getAllByRole("option");
      expect(rows[rows.length - 1].textContent).toContain("Reset to default");
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(active()?.textContent).toContain("Reset to default");
      fireEvent.keyDown(textarea, { key: "Enter" });
      // Reset pins the default at once, so it is the thread's pick now.
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          "Model set to the default, claude-sonnet-4-6 (anthropic)."
        )
      );
      expect(stream.getSubmitCalls()).toHaveLength(0);
      // On the default: said so, and no Reset row.
      textarea = await openModelPage();
      expect(
        screen.getByText("Current: claude-sonnet-4-6 (default)")
      ).toBeTruthy();
      expect(
        screen
          .getAllByRole("option")
          .some((o) => o.textContent?.includes("Reset to default"))
      ).toBe(false);
    });

    it("`/model reset` clears the pick when the registry has no default", async () => {
      const { registryStub } = await import("@/test/mocks/chatInterfaceStubs");
      registryStub.failed = true;
      try {
        const { container } = renderChatInterface();
        const textarea = typeInComposer(container, "/model reset");
        fireEvent.keyDown(textarea, { key: "Enter" });
        await waitFor(() =>
          expect(toast.success).toHaveBeenCalledWith("Model override cleared.")
        );
      } finally {
        registryStub.failed = false;
      }
    });

    it("`/model reset` on a scheduled task's thread clears its pick", async () => {
      mockThreadId = "t-1";
      getActiveMockClient().setThreadRecord("t-1", {
        metadata: {
          graph_id: "scheduler",
          workspace_dir: "/home/you/projA",
          model_override: {
            model: "claude-haiku-4-5",
            model_provider: "anthropic",
          },
        },
      });
      try {
        const { container } = renderChatInterface();
        // The thread's pick is read with its graph.
        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: "Change model for this chat" })
              .textContent
          ).toContain("claude-haiku-4-5")
        );
        const textarea = typeInComposer(container, "/model reset");
        fireEvent.keyDown(textarea, { key: "Enter" });
        await waitFor(() =>
          expect(toast.success).toHaveBeenCalledWith("Model override cleared.")
        );
        expect(writePick).toHaveBeenCalledWith("t-1", null);
      } finally {
        mockThreadId = null;
      }
    });

    it("offers Reset to default on a scheduled task's thread whose pick is the chat default", async () => {
      mockThreadId = "t-1";
      getActiveMockClient().setThreadRecord("t-1", {
        metadata: {
          graph_id: "scheduler",
          workspace_dir: "/home/you/projA",
          model_override: {
            model: "claude-sonnet-4-6",
            model_provider: "anthropic",
          },
        },
      });
      try {
        const { container } = renderChatInterface();
        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: "Change model for this chat" })
              .textContent
          ).toContain("claude-sonnet-4-6")
        );
        const textarea = typeInComposer(container, "/mo");
        await waitFor(() =>
          expect(screen.getAllByRole("option")).toHaveLength(1)
        );
        fireEvent.keyDown(textarea, { key: "Enter" });

        expect(screen.getByText("Current: claude-sonnet-4-6")).toBeTruthy();
        const rows = screen.getAllByRole("option");
        expect(rows[rows.length - 1].textContent).toContain("Reset to default");
      } finally {
        mockThreadId = null;
      }
    });

    it("notes the curated list when the registry didn't load", async () => {
      const { registryStub } = await import("@/test/mocks/chatInterfaceStubs");
      registryStub.failed = true;
      try {
        const { container } = renderChatInterface();
        const textarea = typeInComposer(container, "/mo");
        await waitFor(() =>
          expect(screen.getAllByRole("option")).toHaveLength(1)
        );
        fireEvent.keyDown(textarea, { key: "Enter" });
        const note = screen.getByText(
          "Showing a curated list: the backend's model registry didn't load."
        );
        expect(note.closest('[role="option"]')).toBeNull();
        // The curated list's models, none of them the default.
        expect(screen.getAllByRole("option").length).toBeGreaterThan(3);
        expect(screen.queryByText("default")).toBeNull();
      } finally {
        registryStub.failed = false;
      }
    });

    it("offers only the global skills when the page's backend is another machine's", async () => {
      const { container } = renderChatInterface({
        projects: mockProjects(readyProjects("/srv/projB"), {
          files: "elsewhere",
        }),
      });
      typeInComposer(container, "/pa");
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(1)
      );
      expect(fetch).toHaveBeenCalledWith(
        "/api/skills/pinnable",
        expect.anything()
      );
    });

    it("stays shut while the agent waits on an answer", async () => {
      const { container } = renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("hi")]);
        stream.setInterrupt(askUserInterrupt("what next?"));
      });
      typeInComposer(container, "/pa");
      await act(async () => {});
      expect(screen.queryByRole("listbox")).toBeNull();
      // And opens once the answer is in.
      act(() => stream.setInterrupt(undefined));
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(1)
      );
    });

    it("opens the Model page for /model, on the current model's row", async () => {
      // A description that mentions models matches "model" too.
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                skills: [
                  {
                    name: "evo-memory",
                    description: "Remember model training runs",
                    source: "global",
                  },
                ],
              })
            )
        )
      );
      const { container } = renderChatInterface();
      const textarea = typeInComposer(container, "/model");
      await act(async () => {});
      expect(screen.queryByRole("listbox")).toBeNull();
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(screen.getByRole("listbox", { name: "Model" })).toBeTruthy();
      expect(textarea.value).toBe("");
      expect(stream.getSubmitCalls()).toHaveLength(0);
      const active = document.getElementById(
        textarea.getAttribute("aria-activedescendant") ?? ""
      );
      expect(active?.textContent).toContain("claude-sonnet-4-6");
      expect(active?.querySelector("svg.lucide-check")).toBeTruthy();
    });

    it("opens the Model page from the model pill, and closes it from there", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      const pill = screen.getByRole("button", {
        name: "Change model for this chat",
      });
      expect(pill.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(pill);
      expect(screen.getByRole("listbox", { name: "Model" })).toBeTruthy();
      expect(document.activeElement).toBe(textarea);
      expect(pill.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(pill);
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(pill.getAttribute("aria-expanded")).toBe("false");
    });

    it("disables the model pill while the composer can't be used", async () => {
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("hi")]);
        stream.setInterrupt(askUserInterrupt("what next?"));
      });
      expect(
        screen
          .getByRole("button", { name: "Change model for this chat" })
          .hasAttribute("disabled")
      ).toBe(true);
    });

    // Review focus 3: the registry answering while the page is open
    // changes its rows in place, and the highlight stays on its model.
    it("keeps the Model page open while the registry answers, on its row", async () => {
      const { registryStub } = await import("@/test/mocks/chatInterfaceStubs");
      registryStub.value = {
        registry: { entries: [], defaultEntry: null },
        loading: true,
        error: null,
      };
      try {
        const { container } = renderChatInterface();
        const textarea = typeInComposer(container, "/mo");
        await waitFor(() =>
          expect(screen.getAllByRole("option")).toHaveLength(1)
        );
        fireEvent.keyDown(textarea, { key: "Enter" });
        expect(screen.getByText("Loading the backend's models…")).toBeTruthy();
        const active = () =>
          document.getElementById(
            textarea.getAttribute("aria-activedescendant") ?? ""
          );
        // The curated list meanwhile: down to claude-opus-4-8.
        fireEvent.keyDown(textarea, { key: "ArrowDown" });
        fireEvent.keyDown(textarea, { key: "ArrowDown" });
        expect(active()?.textContent).toContain("claude-opus-4-8");
        registryStub.value = {
          registry: {
            entries: [
              { name: "gpt-5.5", model_id: "gpt-5.5", provider: "openai" },
              {
                name: "claude-opus-4-8",
                model_id: "claude-opus-4-8",
                provider: "anthropic",
              },
              {
                name: "claude-sonnet-4-6",
                model_id: "claude-sonnet-4-6",
                provider: "anthropic",
              },
            ],
            defaultEntry: { name: "claude-sonnet-4-6", provider: "anthropic" },
          },
          loading: false,
          error: null,
        };
        act(() => {
          stream.setMessages([]);
        });
        expect(screen.getByRole("listbox", { name: "Model" })).toBeTruthy();
        expect(screen.queryByText("Loading the backend's models…")).toBeNull();
        expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(
          [
            expect.stringContaining("gpt-5.5"),
            expect.stringContaining("claude-opus-4-8"),
            expect.stringContaining("claude-sonnet-4-6"),
          ]
        );
        expect(active()?.textContent).toContain("claude-opus-4-8");
        fireEvent.keyDown(textarea, { key: "Enter" });
        await waitFor(() =>
          expect(toast.success).toHaveBeenCalledWith(
            "Model set to claude-opus-4-8 (anthropic)."
          )
        );
      } finally {
        registryStub.value = null;
      }
    });

    // Agent #7 (checkpoint B): the pill closes a Model page opened by "/mo"
    // too, the word left out (it went back to the root before).
    it("closes a Model page opened by its typed word from the model pill", async () => {
      const { container } = renderChatInterface();
      const textarea = typeInComposer(container, "/mo");
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(1)
      );
      fireEvent.keyDown(textarea, { key: "Enter" });
      const pill = screen.getByRole("button", {
        name: "Change model for this chat",
      });
      expect(pill.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(pill);
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(textarea.value).toBe("");
      expect(pill.getAttribute("aria-expanded")).toBe("false");
    });

    // Confirm round N6: a thread turning read-only under an open page closes
    // it, as an answer waited for does.
    it("closes a page when the thread turns read-only", async () => {
      const ready = readyProjects("/home/you/projA");
      const view = renderChatInterface({ projects: mockProjects(ready) });
      const textarea = typeInComposer(view.container, "/mo");
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(1)
      );
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(screen.getByRole("listbox", { name: "Model" })).toBeTruthy();
      // The project is removed: its threads can't run here any more.
      view.rerender(
        chatInterfaceTree({
          projects: mockProjects(readyProjects(), { current: null }),
        })
      );
      expect(screen.queryByRole("listbox")).toBeNull();
    });

    // Confirm round 2 (A): Send keeps the composer's focus (a press that
    // blurred it put "/mo" back after a chip and sent it), and a send closes
    // an open page (Safari doesn't blur: the page stayed over the empty box).
    it("sends what shows from Send on a page, and closes the page", async () => {
      const { container } = renderChatInterface();
      const textarea = typeInComposer(container, "/paper-writing ");
      await waitFor(() =>
        expect(
          container.querySelector(
            '.mobile-composer [data-slot="composer-chip"]'
          )?.textContent
        ).toBe("paper-writing")
      );
      fireEvent.change(textarea, { target: { value: "/mo" } });
      await waitFor(() =>
        expect(screen.getAllByRole("option").length).toBeGreaterThan(0)
      );
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(screen.getByRole("listbox", { name: "Model" })).toBeTruthy();
      expect(textarea.value).toBe("");
      const send = screen.getByRole("button", { name: "Send message" });
      // A browser moves focus on mousedown unless it is held back.
      if (fireEvent.mouseDown(send)) fireEvent.blur(textarea);
      fireEvent.mouseUp(send);
      fireEvent.click(send);
      expect(
        stream
          .getSubmitCalls()
          .map(
            (c) =>
              (c.values as { messages: Array<{ content: string }> }).messages[0]
                .content
          )
      ).toEqual(["/paper-writing"]);
      expect(screen.queryByRole("listbox")).toBeNull();
    });

    it("opens the Skills marketplace when nothing is installed", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(JSON.stringify({ skills: [] })))
      );
      const onNavigate = vi.fn();
      const { container } = renderChatInterface({ onNavigate });
      // /model first, the way to the marketplace last.
      const textarea = typeInComposer(container, "/");
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(2)
      );
      expect(screen.getAllByRole("option")[1].textContent).toContain(
        "No skills installed"
      );
      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(onNavigate).toHaveBeenCalledWith({ view: "skills" });
    });

    it("sends with Enter once the menu is closed", async () => {
      const { container } = renderChatInterface();
      const textarea = typeInComposer(container, "/pa");
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(1)
      );
      fireEvent.keyDown(textarea, { key: "Escape" });
      fireEvent.keyDown(textarea, { key: "Enter" });
      const calls = stream.getSubmitCalls();
      expect(calls).toHaveLength(1);
      const body = calls[0].values as { messages: Array<{ content: string }> };
      expect(body.messages[0].content).toBe("/pa");
    });
  });

  // A sent message's skills are the pinned_skill markers right after it.
  it("passes the skills pinned after a user message to it", () => {
    renderChatInterface();
    const marker = (name: string, id: string) =>
      ({
        id,
        type: "human",
        content: `<skill name="${name}" path="/skills/${name}/SKILL.md">\nbody\n</skill>`,
        additional_kwargs: {
          lc_source: "pinned_skill",
          skill: { name, path: `/skills/${name}`, description: "d" },
        },
      } as unknown as Message);
    act(() => {
      stream.setMessages([
        humanTurn("/paper-review /evo-memory hi", "u1"),
        marker("paper-review", "p1"),
        marker("evo-memory", "p2"),
        aiTurn("ok", "a1"),
        humanTurn("/paper-review again", "u2"),
      ]);
    });
    const last = (id: string) =>
      getAllProps<{ message: Message; pinnedSkills?: readonly string[] }>(
        "ChatMessage"
      )
        .filter((p) => p.message.id === id)
        .at(-1);
    expect(last("u1")?.pinnedSkills).toEqual(["paper-review", "evo-memory"]);
    expect(last("p1")?.pinnedSkills).toEqual([]);
    expect(last("a1")?.pinnedSkills).toEqual([]);
    // No marker after it: nothing was pinned.
    expect(last("u2")?.pinnedSkills).toEqual([]);
  });

  // The chip: the skill a message's first word pins, shown in the box ahead
  // of the text; the composer still holds the one string that is sent.
  describe("composer chips", () => {
    beforeEach(() => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          String(url).includes("/api/skills/pinnable")
            ? new Response(
                JSON.stringify({
                  skills: [
                    {
                      name: "paper-review",
                      description: "Review a paper",
                      source: "global",
                    },
                    {
                      name: "evo-memory",
                      description: "Remember across sessions",
                      source: "global",
                    },
                  ],
                })
              )
            : new Response("{}")
        )
      );
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    // The composer's own chips (a queued message's are in its row).
    const chips = (container: HTMLElement) =>
      [
        ...container.querySelectorAll(
          '.mobile-composer [data-slot="composer-chip"]'
        ),
      ].map((c) => c.textContent);
    const write = (textarea: HTMLTextAreaElement, text: string) => {
      act(() => textarea.focus());
      fireEvent.change(textarea, { target: { value: text } });
    };
    const sent = () =>
      stream
        .getSubmitCalls()
        .map(
          (c) =>
            (c.values as { messages: Array<{ content: string }> }).messages[0]
              .content
        );

    it("shows a picked skill as a chip and keeps the text after it", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/pa");
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(1)
      );
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(chips(container)).toEqual(["paper-review"]);
      expect(textarea.value).toBe("");
      expect(textarea.placeholder).toBe("Add your message…");
      write(textarea, "hi");
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(sent()).toEqual(["/paper-review hi"]);
      expect(chips(container)).toEqual([]);
    });

    it("replaces the chip's skill when another is picked or typed", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/pa");
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(1)
      );
      fireEvent.keyDown(textarea, { key: "Enter" });
      // Picked: the chip's own skill isn't offered again.
      write(textarea, "/");
      await waitFor(() =>
        expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(
          [
            expect.stringContaining("Model"),
            expect.stringContaining("/evo-memory"),
          ]
        )
      );
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(chips(container)).toEqual(["evo-memory"]);
      expect(textarea.value).toBe("");
      // Typed out with a space after it.
      write(textarea, "/paper-review ");
      expect(chips(container)).toEqual(["paper-review"]);
      expect(textarea.value).toBe("");
      write(textarea, "go");
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(sent()).toEqual(["/paper-review go"]);
    });

    it("turns a typed skill name into a chip at the space", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/paper-review");
      await waitFor(() =>
        expect(screen.getAllByRole("option").length).toBeGreaterThan(0)
      );
      expect(chips(container)).toEqual([]);
      write(textarea, "/paper-review please");
      expect(chips(container)).toEqual(["paper-review"]);
      expect(textarea.value).toBe("please");
    });

    it("removes the chip with Backspace at the start, or its remove button", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/paper-review hi");
      await waitFor(() => expect(chips(container)).toEqual(["paper-review"]));
      textarea.setSelectionRange(0, 0);
      // An input method's Backspace is its own.
      fireEvent.keyDown(textarea, { key: "Backspace", isComposing: true });
      expect(chips(container)).toEqual(["paper-review"]);
      fireEvent.keyDown(textarea, { key: "Backspace" });
      expect(chips(container)).toEqual([]);
      expect(textarea.value).toBe("hi");
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(sent()).toEqual(["hi"]);
      write(textarea, "/paper-review again");
      expect(chips(container)).toEqual(["paper-review"]);
      fireEvent.click(
        screen.getByRole("button", { name: "Remove /paper-review" })
      );
      expect(chips(container)).toEqual([]);
      expect(textarea.value).toBe("again");
    });

    // @tailwindcss/forms rings a focused textarea in blue: next to a chip
    // it boxed the text alone. The composer box's ring shows the focus.
    it("draws no focus ring of the box's own", () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      expect(textarea.className.split(" ")).toContain("focus:ring-0");
      expect(
        container.querySelector(".mobile-composer")!.parentElement!.className
      ).toContain("focus-within:ring-2");
    });

    // Agent #2 (checkpoint B): a skill typed ahead of a draft takes the
    // chip's place, and the caret stays where the typing was (it jumped to
    // the end).
    it("keeps the caret where a skill was typed ahead of the draft", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/paper-reviewhello world");
      await act(async () => {});
      await act(async () => {});
      fireEvent.change(textarea, {
        target: {
          value: "/paper-review hello world",
          selectionStart: 14,
          selectionEnd: 14,
        },
      });
      expect(chips(container)).toEqual(["paper-review"]);
      expect(textarea.value).toBe("hello world");
      expect(textarea.selectionStart).toBe(0);
    });

    // Codex C1, live: a text that starts with whitespace and a skill reads
    // the names too (the chip waited for a "/" at index 0 to ask for them).
    it("shows the chip of a skill after leading whitespace", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, " /paper-review hi");
      await waitFor(() => expect(chips(container)).toEqual(["paper-review"]));
      expect(textarea.value).toBe("hi");
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(sent()).toEqual(["/paper-review hi"]);
    });

    // Codex, confirm round B: a paste made before the skill names arrived
    // gets the one-skill rule when they do (it pinned both).
    // CodeRabbit on #103: a chip that forms as the names arrive leaves the
    // caret where the typing was, not at the box's end.
    it("keeps the caret in place when a chip forms late", async () => {
      let answer: (r: Response) => void = () => {};
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          String(url).includes("/api/skills/pinnable")
            ? new Promise<Response>((resolve) => {
                answer = resolve;
              })
            : Promise.resolve(new Response("{}"))
        )
      );
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      act(() => textarea.focus());
      fireEvent.change(textarea, { target: { value: "/paper-review hello" } });
      textarea.setSelectionRange(14, 14);
      fireEvent.select(textarea);
      await act(async () =>
        answer(
          new Response(
            JSON.stringify({
              skills: [
                { name: "paper-review", description: "x", source: "global" },
              ],
            })
          )
        )
      );
      expect(chips(container)).toEqual(["paper-review"]);
      expect(textarea.value).toBe("hello");
      expect(textarea.selectionStart).toBe(0);
    });

    it("keeps one skill of a paste made before the names arrived", async () => {
      let answer: (r: Response) => void = () => {};
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          String(url).includes("/api/skills/pinnable")
            ? new Promise<Response>((resolve) => {
                answer = resolve;
              })
            : Promise.resolve(new Response("{}"))
        )
      );
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/paper-review /evo-memory hi");
      expect(chips(container)).toEqual([]);
      await act(async () =>
        answer(
          new Response(
            JSON.stringify({
              skills: [
                { name: "paper-review", description: "x", source: "global" },
                { name: "evo-memory", description: "y", source: "global" },
              ],
            })
          )
        )
      );
      expect(chips(container)).toEqual(["evo-memory"]);
      expect(textarea.value).toBe("hi");
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(sent()).toEqual(["/evo-memory hi"]);
    });

    // Codex, confirm round 2 (B): a paste of several skills sent before the
    // names arrive waits for them (which one stays needs them: the backend
    // skips /words that aren't skills), then goes with one; a second Enter
    // sends it as typed (a failed read never strands it).
    it("holds a send of several skills until the names arrive", async () => {
      let answer: (r: Response) => void = () => {};
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          String(url).includes("/api/skills/pinnable")
            ? new Promise<Response>((resolve) => {
                answer = resolve;
              })
            : Promise.resolve(new Response("{}"))
        )
      );
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/paper-review /evo-memory hi");
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(sent()).toEqual([]);
      expect(toast.info).toHaveBeenCalledWith(
        "Checking which skill this pins: it sends once the skills are read.",
        { id: "skills-pending" }
      );
      await act(async () =>
        answer(
          new Response(
            JSON.stringify({
              skills: [
                { name: "paper-review", description: "x", source: "global" },
                { name: "evo-memory", description: "y", source: "global" },
              ],
            })
          )
        )
      );
      expect(sent()).toEqual(["/evo-memory hi"]);
      expect(textarea.value).toBe("");
    });

    it("sends a held text as typed on a second Enter", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          String(url).includes("/api/skills/pinnable")
            ? new Promise<Response>(() => {})
            : Promise.resolve(new Response("{}"))
        )
      );
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/paper-review /evo-memory hi");
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(sent()).toEqual([]);
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(sent()).toEqual(["/paper-review /evo-memory hi"]);
      // The notice promised a send that went otherwise (Codex, round 3).
      expect(toast.dismiss).toHaveBeenCalledWith("skills-pending");
    });

    // Codex, confirm round 3 (B): a held send let go while a queued message
    // is being started (the drain's latch, before isLoading) waits its turn
    // in the queue rather than racing it onto the thread.
    it("queues a held send let go while a queued message is starting", async () => {
      let answer: (r: Response) => void = () => {};
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          String(url).includes("/api/skills/pinnable")
            ? new Promise<Response>((resolve) => {
                answer = resolve;
              })
            : Promise.resolve(new Response("{}"))
        )
      );
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      act(() => {
        stream.setLoading(true);
      });
      write(textarea, "first");
      fireEvent.keyDown(textarea, { key: "Enter" });
      write(textarea, "/paper-review /evo-memory hi");
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(sent()).toEqual([]);
      // The turn ends: the drain starts "first" (isLoading not yet true),
      // and the names arrive in that gap.
      act(() => {
        stream.setLoading(false);
      });
      expect(sent()).toEqual(["first"]);
      await act(async () =>
        answer(
          new Response(
            JSON.stringify({
              skills: [
                { name: "paper-review", description: "x", source: "global" },
                { name: "evo-memory", description: "y", source: "global" },
              ],
            })
          )
        )
      );
      expect(sent()).toEqual(["first"]);
      expect(screen.getByLabelText("Queued messages").textContent).toContain(
        "hi"
      );
    });

    // Codex, confirm round B: Python whitespace ahead of a skill (U+0085)
    // asks for the names too.
    it("reads the names for a skill after any whitespace the backend skips", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "\u0085/paper-review hi");
      await waitFor(() => expect(chips(container)).toEqual(["paper-review"]));
      expect(textarea.value).toBe("hi");
    });

    // Codex C2 / agent #9: one skill a message, a paste of several included:
    // the last stays.
    it("keeps the last of several skills pasted in at once", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/");
      await act(async () => {});
      await act(async () => {});
      fireEvent.change(textarea, {
        target: { value: "/paper-review /evo-memory hi" },
      });
      expect(chips(container)).toEqual(["evo-memory"]);
      expect(textarea.value).toBe("hi");
      // What came off is said (agent, confirm round B: it went silently).
      expect(toast.info).toHaveBeenCalledWith(
        "A message takes one skill, so /paper-review came off."
      );
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(sent()).toEqual(["/evo-memory hi"]);
    });

    // Codex C4: a chip removed while the last one still folds takes its own
    // element; the old fold stops and doesn't clear the new one.
    it("folds each removed chip on its own", async () => {
      const folds: Array<() => void> = [];
      Object.defineProperty(Element.prototype, "animate", {
        configurable: true,
        value: () => {
          const animation = {
            onfinish: null as null | (() => void),
            cancel: () => {},
          };
          folds.push(() => animation.onfinish?.());
          return animation;
        },
      });
      try {
        const { container } = renderChatInterface();
        const textarea = container.querySelector("textarea")!;
        const leaving = () =>
          document.querySelector('[data-slot="composer-chip-leaving"]');
        write(textarea, "/paper-review hi");
        await waitFor(() => expect(chips(container)).toEqual(["paper-review"]));
        textarea.setSelectionRange(0, 0);
        fireEvent.keyDown(textarea, { key: "Backspace" });
        expect(leaving()?.textContent).toBe("paper-review");
        write(textarea, "/evo-memory hi");
        expect(chips(container)).toEqual(["evo-memory"]);
        textarea.setSelectionRange(0, 0);
        fireEvent.keyDown(textarea, { key: "Backspace" });
        expect(leaving()?.textContent).toBe("evo-memory");
        expect(folds).toHaveLength(2);
        act(() => folds[0]());
        expect(leaving()?.textContent).toBe("evo-memory");
        act(() => folds[1]());
        expect(leaving()).toBeNull();
      } finally {
        delete (Element.prototype as { animate?: unknown }).animate;
      }
    });

    // Agent #5: a chip flies in from the row it was picked from once; the same
    // skill coming back later (typed again) doesn't fly from that row again.
    it("flies a picked chip in once", async () => {
      const flights: Keyframe[][] = [];
      Object.defineProperty(Element.prototype, "animate", {
        configurable: true,
        value: (keyframes: Keyframe[]) => {
          if (String(keyframes[0]?.transform ?? "").includes("translate("))
            flights.push(keyframes);
          return { onfinish: null, cancel: () => {} };
        },
      });
      try {
        const { container } = renderChatInterface();
        const textarea = container.querySelector("textarea")!;
        write(textarea, "/pa");
        await waitFor(() =>
          expect(screen.getAllByRole("option")).toHaveLength(1)
        );
        fireEvent.keyDown(textarea, { key: "Enter" });
        expect(flights).toHaveLength(1);
        textarea.setSelectionRange(0, 0);
        fireEvent.keyDown(textarea, { key: "Backspace" });
        write(textarea, "/paper-review again");
        expect(chips(container)).toEqual(["paper-review"]);
        expect(flights).toHaveLength(1);
      } finally {
        delete (Element.prototype as { animate?: unknown }).animate;
      }
    });

    // Agent #11: while the composer can't be used, neither can its chip.
    it("disables the chip's remove button while the composer is locked", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/paper-review hi");
      await waitFor(() => expect(chips(container)).toEqual(["paper-review"]));
      act(() => {
        stream.setMessages([humanTurn("hi")]);
        stream.setInterrupt(askUserInterrupt("what next?"));
      });
      expect(
        screen
          .getByRole("button", { name: "Remove /paper-review" })
          .hasAttribute("disabled")
      ).toBe(true);
    });

    // Agent #3: a chip's fold leaves the text where it stays: with a chip the
    // row holds the left padding and the chip keeps its gap on its right.
    // Without one the padding is the box's again (confirm round B, R1: as
    // the row's, a press there didn't reach the box); a press on the row
    // focuses the box either way.
    it("keeps the text's left edge, the padding the box's without a chip", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      const row = textarea.parentElement!;
      const classes = (el: Element) => el.className.split(" ");
      expect(classes(textarea)).toContain("pl-3.5");
      expect(classes(row)).not.toContain("pl-3.5");
      write(textarea, "/paper-review hi");
      await waitFor(() => expect(chips(container)).toEqual(["paper-review"]));
      expect(classes(textarea)).toContain("pl-0");
      expect(classes(row)).toContain("pl-3.5");
      expect(
        classes(
          container.querySelector(
            '.mobile-composer [data-slot="composer-chip"]'
          )!
        )
      ).toContain("mr-2");
      act(() => textarea.blur());
      expect(fireEvent.mouseDown(row)).toBe(false);
      expect(document.activeElement).toBe(textarea);
    });

    // Agent, confirm round B (T1): /model after a chip sets the model (a new
    // chat stages it), the chip staying.
    it("sets the model from /model typed after a chip", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/paper-review hi");
      await waitFor(() => expect(chips(container)).toEqual(["paper-review"]));
      fireEvent.change(textarea, { target: { value: "/model gpt-5.5" } });
      fireEvent.keyDown(textarea, { key: "Enter" });
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Model set to gpt-5.5.")
      );
      expect(chips(container)).toEqual(["paper-review"]);
      expect(textarea.value).toBe("");
      expect(sent()).toEqual([]);
    });

    // Agent, confirm round B (T2): the caret stays where the typing was, the
    // end of a pasted skill and text included.
    it("keeps the caret at the end of a pasted skill and text", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      write(textarea, "/");
      await act(async () => {});
      await act(async () => {});
      fireEvent.change(textarea, {
        target: {
          value: "/paper-review please review",
          selectionStart: 27,
          selectionEnd: 27,
        },
      });
      expect(chips(container)).toEqual(["paper-review"]);
      expect(textarea.value).toBe("please review");
      expect(textarea.selectionStart).toBe(13);
    });

    it("keeps the composer's text as one string for the queue", async () => {
      const { container } = renderChatInterface();
      const textarea = container.querySelector("textarea")!;
      act(() => {
        stream.setLoading(true);
      });
      write(textarea, "/paper-review hi");
      await waitFor(() => expect(chips(container)).toEqual(["paper-review"]));
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(stream.getSubmitCalls()).toHaveLength(0);
      expect(chips(container)).toEqual([]);
      // The queued row shows its skill as a chip too.
      const queue = screen.getByLabelText("Queued messages");
      expect(
        [...queue.querySelectorAll('[data-slot="composer-chip"]')].map(
          (c) => c.textContent
        )
      ).toEqual(["paper-review"]);
      expect(queue.textContent).toContain("hi");
      // A selection copies the text as sent: the chip isn't selectable.
      expect(
        queue
          .querySelector('[data-slot="composer-chip"]')!
          .closest('[aria-hidden="true"]')!
          .className.split(" ")
      ).toContain("select-none");
      // ↑ on the empty composer takes it back to edit, chip and all.
      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(chips(container)).toEqual(["paper-review"]);
      expect(textarea.value).toBe("hi");
    });
  });

  describe("jump to the latest message", () => {
    const scrollToBottom = vi.fn();

    beforeEach(() => {
      scrollToBottom.mockClear();
      stickToBottomStub.scrollToBottom = scrollToBottom;
    });

    afterEach(() => {
      stickToBottomStub.isAtBottom = true;
      stickToBottomStub.scrollToBottom = () => {};
    });

    const jumpButton = () =>
      screen.queryByRole("button", { name: "Jump to latest message" });

    it("appears when the user has scrolled up and scrolls down on click", () => {
      stickToBottomStub.isAtBottom = false;
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("hi"), aiTurn("hello")]);
      });

      fireEvent.click(
        screen.getByRole("button", { name: "Jump to latest message" })
      );

      expect(scrollToBottom).toHaveBeenCalledTimes(1);
    });

    // At the bottom the button unmounts, which would drop a keyboard user's
    // focus on <body>. A keyboard press fires a click with `detail` 0.
    it("hands focus to the composer when pressed from the keyboard", () => {
      stickToBottomStub.isAtBottom = false;
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("hi"), aiTurn("hello")]);
      });
      const button = screen.getByRole("button", {
        name: "Jump to latest message",
      });
      button.focus();

      fireEvent.click(button, { detail: 0 });

      expect(document.activeElement).toBe(screen.getByRole("textbox"));
    });

    // Browsers focus a button on mouse press; the button then unmounts and the
    // draft in the composer loses its caret. The press must not take focus.
    it("does not take focus on a mouse press", () => {
      stickToBottomStub.isAtBottom = false;
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("hi"), aiTurn("hello")]);
      });

      const notCancelled = fireEvent.mouseDown(
        screen.getByRole("button", { name: "Jump to latest message" })
      );

      expect(notCancelled).toBe(false);
    });

    // A tap must not focus the composer: on a phone that opens the keyboard.
    it("leaves focus alone on a pointer click", () => {
      stickToBottomStub.isAtBottom = false;
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("hi"), aiTurn("hello")]);
      });

      fireEvent.click(
        screen.getByRole("button", { name: "Jump to latest message" }),
        { detail: 1 }
      );

      expect(document.activeElement).not.toBe(screen.getByRole("textbox"));
    });

    it("stays hidden at the bottom", () => {
      renderChatInterface();
      act(() => {
        stream.setMessages([humanTurn("hi"), aiTurn("hello")]);
      });

      expect(jumpButton()).toBeNull();
    });

    // The empty state's dashboard can be taller than the window; there is no
    // message to jump to while it is scrolled.
    it("stays hidden in an empty conversation", () => {
      stickToBottomStub.isAtBottom = false;
      renderChatInterface();

      expect(jumpButton()).toBeNull();
    });
  });

  describe("project switch", () => {
    const A = "/home/you/projA";
    const B = "/srv/projB";

    beforeEach(() => {
      vi.mocked(toast.warning).mockClear();
      vi.mocked(toast.success).mockClear();
      // Radix Popper measures its anchor; jsdom has no ResizeObserver.
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          unobserve() {}
          disconnect() {}
        }
      );
    });

    afterEach(() => {
      mockThreadId = null;
      vi.unstubAllGlobals();
    });

    it("moves a new chat to another project before its first message", async () => {
      const projects = mockProjects(readyProjects(A, B), { current: A });
      renderChatInterface({ projects });

      fireEvent.keyDown(
        screen.getByRole("button", { name: /Change project/ }),
        { key: "Enter" }
      );
      expect(
        (
          await screen.findByRole("menuitemradio", { name: /projA/ })
        ).getAttribute("aria-checked")
      ).toBe("true");
      fireEvent.click(screen.getByRole("menuitemradio", { name: /projB/ }));

      expect(projects.selectProject).toHaveBeenCalledWith(B, {
        remember: true,
      });
    });

    const attach = async (container: HTMLElement) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({ files: [{ name: "a.csv", path: "a.csv", size: 1 }] })
        )
      );
      const input = container.querySelector(
        'input[type="file"]'
      ) as HTMLInputElement;
      fireEvent.change(input, {
        target: { files: [new File(["x"], "a.csv")] },
      });
      await screen.findByLabelText("Attached files");
    };

    const fileOf = (key: string, path = "a.csv") => ({
      name: path,
      path,
      size: 1,
      project: workspaceAssistantId("EvoScientist", key),
    });
    const typeAndSend = (container: HTMLElement, text: string) => {
      const textarea = container.querySelector("textarea")!;
      fireEvent.change(textarea, { target: { value: text } });
      fireEvent.keyDown(textarea, { key: "Enter" });
      return textarea;
    };
    // Nothing went out, and the message and its files are still there.
    const expectRefused = (textarea: HTMLTextAreaElement, text: string) => {
      expect(stream.getSubmitCalls()).toHaveLength(0);
      expect(toast.warning).toHaveBeenCalled();
      expect(textarea.value).toBe(text);
      expect(screen.getByLabelText("Attached files")).toBeTruthy();
    };

    it("refuses to send a file whose upload lands after the chat moved", async () => {
      let answer: (response: Response) => void = () => {};
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)))
      );
      const { container, rerender } = renderChatInterface({
        projects: mockProjects(readyProjects(A, B), { current: A }),
      });
      const input = container.querySelector(
        'input[type="file"]'
      ) as HTMLInputElement;
      fireEvent.change(input, {
        target: { files: [new File(["x"], "a.csv")] },
      });
      rerender(
        chatInterfaceTree({
          projects: mockProjects(readyProjects(B), { current: B }),
        })
      );

      await act(async () => {
        answer(
          Response.json({ files: [{ name: "a.csv", path: "a.csv", size: 1 }] })
        );
      });

      await screen.findByLabelText("Attached files");
      const textarea = typeAndSend(container, "Analyse it");

      expectRefused(textarea, "Analyse it");
    });

    it("refuses to send or queue a file handed back from another project", () => {
      const { container } = renderChatInterface({
        projects: mockProjects(readyProjects(A, B), { current: B }),
        draftSeed: { text: "hi", files: [fileOf(A)] },
      });

      expect(
        screen
          .getByRole("button", { name: "Send message" })
          .hasAttribute("disabled")
      ).toBe(true);
      expect(screen.getByText(/another project/)).toBeTruthy();
      const textarea = typeAndSend(container, "hi");
      expectRefused(textarea, "hi");

      // Said at once while a run goes, not when the queue would drain.
      vi.mocked(toast.warning).mockClear();
      act(() => stream.setLoading(true));
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(toast.warning).toHaveBeenCalled();
      expect(screen.queryByLabelText("Queued messages")).toBeNull();
      // Stop is never held back by the files.
      expect(
        screen
          .getByRole("button", { name: "Stop generating" })
          .hasAttribute("disabled")
      ).toBe(false);
    });

    it("keeps queued messages in order behind one held for its files", async () => {
      const { container, rerender } = renderChatInterface({
        projects: mockProjects(readyProjects(A, B), { current: A }),
      });
      await attach(container);
      act(() => stream.setLoading(true));
      typeAndSend(container, "first");
      typeAndSend(container, "second");
      expect(screen.getByLabelText("Queued messages")).toBeTruthy();

      // The chat's project goes away before the run ends.
      rerender(
        chatInterfaceTree({
          projects: mockProjects(readyProjects(B), { current: B }),
        })
      );
      act(() => stream.setLoading(false));

      await waitFor(() =>
        expect(screen.queryByLabelText("Queued messages")).toBeNull()
      );
      expect(stream.getSubmitCalls()).toHaveLength(0);
      const textarea = container.querySelector("textarea")!;
      expect(textarea.value).toMatch(/first[\s\S]*second/);
    });

    it("lets a draft with another project's files move to another project", () => {
      renderChatInterface({
        projects: mockProjects(readyProjects(A, B), { current: B }),
        draftSeed: { text: "hi", files: [fileOf(A)] },
      });

      expect(
        screen.getByRole("button", { name: /Change project/ })
      ).toBeTruthy();
    });

    it("brings a refused first message back with its files, keeping the project", async () => {
      const { container } = renderChatInterface({
        projects: mockProjects(readyProjects(A, B), { current: A }),
      });
      await attach(container);
      typeAndSend(container, "first");
      const sent = stream.getSubmitCalls()[0].values as {
        messages: Message[];
      };
      expect(screen.queryByLabelText("Attached files")).toBeNull();

      act(() => {
        stream.setMessages([...sent.messages]);
        stream.setLoading(true);
      });
      act(() => {
        stream.emitError(
          new Error('HTTP 404: {"detail":"Thread or assistant not found."}')
        );
        stream.setLoading(false);
      });

      expect(container.querySelector("textarea")!.value).toBe("first");
      expect(screen.getByText("a.csv")).toBeTruthy();
      // The file is A's again: the chat stays in A.
      expect(
        screen.queryByRole("button", { name: /Change project/ })
      ).toBeNull();
    });

    it("keeps same-path files of two projects apart", async () => {
      const { container } = renderChatInterface({
        projects: mockProjects(readyProjects(A, B), { current: B }),
        draftSeed: { text: "hi", files: [fileOf(A, "data.csv")] },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({
            files: [{ name: "data.csv", path: "data.csv", size: 1 }],
          })
        )
      );
      fireEvent.change(container.querySelector('input[type="file"]')!, {
        target: { files: [new File(["x"], "data.csv")] },
      });
      const removers = () =>
        screen.queryAllByRole("button", {
          name: "Remove data.csv from this message",
        });
      await waitFor(() => expect(removers()).toHaveLength(2));

      // The first is A's: without it the message goes, with B's file.
      fireEvent.click(removers()[0]);
      expect(removers()).toHaveLength(1);
      typeAndSend(container, "hi");

      expect(stream.getSubmitCalls()).toHaveLength(1);
      expect(
        (
          stream.getSubmitCalls()[0].values as { messages: Message[] }
        ).messages.at(-1)?.content
      ).toContain("data.csv");
    });

    it("keeps a new chat in its project while a file is attached", async () => {
      const { container } = renderChatInterface({
        projects: mockProjects(readyProjects(A, B), { current: A }),
      });

      await attach(container);

      expect(
        screen.queryByRole("button", { name: /Change project/ })
      ).toBeNull();
    });

    it("refuses to send files attached in another project when the chat moves", async () => {
      const { container, rerender } = renderChatInterface({
        projects: mockProjects(readyProjects(A, B), { current: A }),
      });
      await attach(container);

      // Its project went away (removed in another tab): the chat moves on.
      rerender(
        chatInterfaceTree({
          projects: mockProjects(readyProjects(B), { current: B }),
        })
      );
      const textarea = typeAndSend(container, "Analyse it");

      expectRefused(textarea, "Analyse it");
    });

    it("offers no switch while the first run goes", () => {
      renderChatInterface({
        projects: mockProjects(readyProjects(A, B), { current: A }),
      });
      act(() => {
        stream.setLoading(true);
      });

      expect(
        screen.queryByRole("button", { name: /Change project/ })
      ).toBeNull();
    });

    it("can't move a new chat to a project whose folder is missing", async () => {
      renderChatInterface({
        projects: mockProjects(
          readyProjects(A, { key: B, name: "projB", missing: true }),
          { current: A }
        ),
      });

      fireEvent.keyDown(
        screen.getByRole("button", { name: /Change project/ }),
        { key: "Enter" }
      );

      expect(
        (
          await screen.findByRole("menuitemradio", { name: /projB/ })
        ).getAttribute("aria-disabled")
      ).toBe("true");
    });

    it("offers no switch with one project", () => {
      renderChatInterface({ projects: mockProjects(readyProjects(A)) });

      expect(
        screen.queryByRole("button", { name: /Change project/ })
      ).toBeNull();
    });

    it("keeps a conversation in its project", async () => {
      mockThreadId = "t-1";
      getActiveMockClient().setThreadRecord("t-1", {
        metadata: { graph_id: "EvoScientist", workspace_dir: B },
      });
      renderChatInterface({
        projects: mockProjects(readyProjects(A, B), { current: A }),
        onNavigate: vi.fn(),
      });

      expect(
        await screen.findByRole("button", { name: /workspace: \/srv\/projB/ })
      ).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: /Change project/ })
      ).toBeNull();
    });

    it("lets a conversation with no folder pick its project", async () => {
      mockThreadId = "t-1";
      getActiveMockClient().setThreadRecord("t-1", {
        metadata: { graph_id: "EvoScientist" },
      });
      renderChatInterface({
        projects: mockProjects(readyProjects(A, B), { current: A }),
      });

      expect(
        await screen.findByRole("button", { name: /Change project/ })
      ).toBeTruthy();
    });

    it("offers to add the folder of a conversation that isn't in a project", async () => {
      mockThreadId = "t-1";
      getActiveMockClient().setThreadRecord("t-1", {
        metadata: {
          graph_id: "EvoScientist",
          workspace_dir: "/home/you/projC",
        },
      });
      const dialogs = { openAddProject: vi.fn(), openRemoveProject: vi.fn() };
      render(
        <ProjectDialogsContext.Provider value={dialogs}>
          {chatInterfaceTree({
            projects: mockProjects(readyProjects(A, B), { current: A }),
          })}
        </ProjectDialogsContext.Provider>
      );

      fireEvent.click(
        await screen.findByRole("button", {
          name: "Add this folder as a project",
        })
      );

      expect(dialogs.openAddProject).toHaveBeenCalledWith("/home/you/projC");
    });
  });
});
