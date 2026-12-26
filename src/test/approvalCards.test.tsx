// @vitest-environment jsdom
//
// The approval cards as the user meets them: the real chat, action group, rows
// and cards on a mocked stream.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import type { Message } from "@langchain/langgraph-sdk";
import { normalizeInterruptForClient } from "@langchain/langgraph-sdk/ui";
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
    useDeployment: () => ({ deploymentUrl: null, apiKey: "" }),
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

import { renderChatInterface } from "@/test/renderChatInterface";
import { mockProjects } from "@/test/mockProjects";
import { humanTurn } from "@/test/fixtures/messages";
import { multiActionInterrupt } from "@/test/fixtures/interrupts";
import { executeActionRequest } from "@/test/fixtures/actionRequests";
import type { ActionRequest } from "@/app/types/types";
import { setThreadAutoApprove } from "@/lib/autoApprove";

const LS = executeActionRequest("ls");
const PWD = executeActionRequest("pwd");
const APPROVE = { type: "approve" };
const REJECT = { type: "reject", message: "" };

describe("approval cards", () => {
  let stream: MockStreamStore;
  beforeEach(() => {
    stream = new MockStreamStore();
    installMockStreamStore(stream);
    installMockClient(new MockClient());
  });
  afterEach(() => {
    clearMockStreamStore();
    clearMockClient();
    setThreadAutoApprove("t-1", false);
  });

  /** The chat paused on `requests`: the main agent's own calls, or a
   *  sub-agent's. */
  const pauseOn = async (
    requests: ActionRequest[],
    options: { subAgent?: boolean; id?: string; turn?: string } = {}
  ) => {
    const calls = options.subAgent
      ? [{ name: "task", args: { subagent_type: "code-agent" } }]
      : requests;
    const interrupt = multiActionInterrupt(requests, options.id);
    const turn = options.turn ?? options.id;
    const messages = [
      humanTurn("go"),
      {
        id: `ai-${turn}`,
        type: "ai",
        content: "",
        tool_calls: calls.map((call, i) => ({
          id: `call-${turn}-${i}`,
          ...call,
        })),
      } as unknown as Message,
    ];
    const client = getActiveMockClient();
    client.setThreadState("t-1", {
      metadata: { run_id: "run-1" },
      next: ["tools"],
      tasks: [{ interrupts: [interrupt] }],
      values: { messages },
    });
    client.setThreadRecord("t-1", { status: "interrupted" });
    client.setRuns("t-1", { run_id: "run-1", status: "success" });
    act(() => {
      stream.setMessages(messages);
      // The SDK adds an alias to what it streams, not to what getState returns.
      stream.setInterrupt(normalizeInterruptForClient(interrupt));
      stream.setLoading(false);
    });
    await settle();
  };
  const settle = async () => {
    for (let i = 0; i < 5; i++) await act(async () => {});
  };
  /** The run with the answers. A stream that the page joined goes on holding
   *  the approval that they are for. */
  const run = (state: "starts" | "ends", { joined = false } = {}) =>
    act(() => {
      if (!joined) stream.setInterrupt(undefined);
      stream.setLoading(state === "starts");
    });
  const cards = () =>
    screen
      .queryAllByRole("region", { name: /^Approval required/ })
      .map((card) => card.querySelector("pre")?.textContent);
  const press = (name: string | RegExp, nth = 0) =>
    fireEvent.click(screen.getAllByRole("button", { name })[nth]);
  const GROUP = /^(Expand|Collapse) \d actions? —/;
  const reject = (nth = 0) => {
    press("Reject", nth);
    press("Confirm Reject");
  };
  const autoApprove = () => {
    press("Auto-approve");
    press("Enable Auto-approve");
  };
  /** The answers, by the approval that they are for. */
  const sent = () =>
    stream.getSubmitCalls().map((call) => (call.options as any).command.resume);

  it("keeps an answer while the group is opened and closed", async () => {
    renderChatInterface();
    await pauseOn([LS, PWD]);
    expect(cards()).toHaveLength(2);

    reject(1);
    expect(cards()).toEqual([expect.stringContaining("ls")]);
    for (const _toggle of ["opened", "closed"]) {
      press(GROUP);
      expect(cards()).toEqual([expect.stringContaining("ls")]);
    }
    press("Approve");
    run("starts");

    expect(sent()).toEqual([{ "int-1": { decisions: [APPROVE, REJECT] } }]);
    expect(cards()).toEqual([]);
  });

  it("sends a sub-agent's answers together, in the order it asked", async () => {
    renderChatInterface();
    await pauseOn([LS, PWD], { subAgent: true });

    reject(1);
    expect(sent()).toEqual([]);
    expect(cards()).toEqual([expect.stringContaining("ls")]);
    press("Approve");
    run("starts");

    expect(sent()).toEqual([{ "int-1": { decisions: [APPROVE, REJECT] } }]);
    expect(cards()).toEqual([]);
  });

  it("gives a call without arguments a card", async () => {
    renderChatInterface();
    await pauseOn([{ name: "execute", args: {} }]);
    expect(cards()).toEqual(["{}"]);

    press("Approve");
    expect(sent()).toEqual([{ "int-1": { decisions: [APPROVE] } }]);
  });

  it.each([{ subAgent: false }, { subAgent: true }])(
    "keeps the card when its answer can't be sent yet ($subAgent)",
    async ({ subAgent }) => {
      let ready = true;
      const projects = { ...mockProjects(), isReady: () => ready };
      renderChatInterface({ projects });
      await pauseOn([LS], { subAgent });

      ready = false;
      press("Approve");
      expect(sent()).toEqual([]);
      expect(cards()).toHaveLength(1);

      ready = true;
      press("Approve");
      run("starts");
      expect(sent()).toEqual([{ "int-1": { decisions: [APPROVE] } }]);
      expect(cards()).toEqual([]);
    }
  );

  it.each([{ subAgent: false }, { subAgent: true }])(
    "asks again when the same command comes back ($subAgent)",
    async ({ subAgent }) => {
      renderChatInterface();
      await pauseOn([LS], { subAgent });
      press("Approve");
      run("starts");
      expect(cards()).toEqual([]);

      await pauseOn([LS], { subAgent, id: "int-2" });
      expect(cards()).toHaveLength(1);
    }
  );

  // Answered elsewhere, say, while the user was about to reject it here.
  it.each([{ subAgent: false }, { subAgent: true }])(
    "starts the next request with a card of its own ($subAgent)",
    async ({ subAgent }) => {
      renderChatInterface();
      await pauseOn([LS], { subAgent, turn: "same" });
      press("Reject");
      await pauseOn([PWD], { subAgent, turn: "same", id: "int-2" });
      expect(cards()).toEqual([expect.stringContaining("pwd")]);
      expect(screen.queryByLabelText("Rejection message")).toBeNull();
    }
  );

  it("keeps an answer while another approval is on the page", async () => {
    renderChatInterface();
    await pauseOn([LS, PWD], { subAgent: true });
    reject();
    await pauseOn([LS], { subAgent: true, id: "int-2" });
    press("Approve");
    await pauseOn([LS, PWD], { subAgent: true });
    expect(cards()).toEqual([expect.stringContaining("pwd")]);
  });

  it("keeps an answer that was given before the server's copy of the approval arrives", async () => {
    let arrive = () => {};
    const { threads } = getActiveMockClient();
    const read = threads.getState.getMockImplementation()!;
    threads.getState.mockImplementation(async (...args) => {
      await new Promise<void>((resolve) => (arrive = resolve));
      return read(...args);
    });
    renderChatInterface();
    await pauseOn([LS, PWD]);
    press("Approve");
    expect(cards()).toEqual([expect.stringContaining("pwd")]);

    arrive();
    await settle();
    expect(cards()).toEqual([expect.stringContaining("pwd")]);
  });

  it.each([
    { subAgent: false, joined: false },
    { subAgent: true, joined: true },
  ])(
    "asks again when the answers don't get through ($subAgent)",
    async ({ subAgent, joined }) => {
      renderChatInterface();
      await pauseOn([LS, PWD], { subAgent });
      press("Approve");
      press("Approve");
      run("starts", { joined });
      expect(cards()).toEqual([]);

      run("ends", { joined });
      await settle();
      expect(cards()).toHaveLength(2);
      press("Approve", 1);
      expect(cards()).toEqual([expect.stringContaining("ls")]);
    }
  );

  it("asks again when the server can't be reached", async () => {
    renderChatInterface();
    await pauseOn([LS]);
    press("Approve");
    run("starts", { joined: true });
    getActiveMockClient().threads.getState.mockRejectedValue(
      new Error("Failed to fetch")
    );
    run("ends", { joined: true });
    await settle();
    expect(cards()).toHaveLength(1);
  });

  it("doesn't ask again while the server still works on the answer", async () => {
    renderChatInterface();
    await pauseOn([LS]);
    press("Approve");
    run("starts");
    getActiveMockClient().setRuns(
      "t-1",
      { run_id: "run-1", status: "success" },
      { run_id: "run-2", status: "running" }
    );
    run("ends");
    await settle();
    expect(cards()).toEqual([]);
  });

  it("keeps a rejection when Auto-approve is switched on after it", async () => {
    renderChatInterface();
    await pauseOn([LS, PWD]);
    reject();
    autoApprove();
    await settle();
    expect(sent()).toEqual([{ "int-1": { decisions: [REJECT, APPROVE] } }]);

    run("starts");
    await pauseOn([LS, PWD], { id: "int-2" });
    expect(sent()[1]).toEqual({ "int-2": { decisions: [APPROVE, APPROVE] } });
  });

  it("keeps a rejection that didn't get through", async () => {
    renderChatInterface();
    await pauseOn([LS]);
    reject();
    run("starts");
    autoApprove();

    run("ends");
    await settle();
    const rejected = { "int-1": { decisions: [REJECT] } };
    expect(sent()).toEqual([rejected, rejected]);
  });

  it("keeps a rejection that didn't get through when only the other card is answered again", async () => {
    renderChatInterface();
    await pauseOn([LS, PWD]);
    reject();
    press("Approve");
    run("starts");
    run("ends");
    await settle();
    expect(cards()).toHaveLength(2);
    reject(1);
    autoApprove();
    await settle();

    expect(sent()).toEqual([
      { "int-1": { decisions: [REJECT, APPROVE] } },
      { "int-1": { decisions: [REJECT, REJECT] } },
    ]);
  });
});
