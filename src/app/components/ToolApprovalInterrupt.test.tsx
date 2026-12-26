// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ToolApprovalInterrupt } from "./ToolApprovalInterrupt";
import {
  executeActionRequest,
  actionRequestWithDescription,
} from "@/test/fixtures/actionRequests";
import {
  clickApprove,
  clickEdit,
  clickReject,
  clickSaveApprove,
  confirmReject,
  getApproveButton,
  getEditButton,
  getRejectButton,
  getSaveApproveButton,
  setEditedArg,
  typeRejectionMessage,
} from "@/test/interactions/approvalCard";

describe("ToolApprovalInterrupt", () => {
  it("renders the approval header, tool name, and args", () => {
    const onResume = vi.fn();
    const { container } = render(
      <ToolApprovalInterrupt
        actionRequest={executeActionRequest("ls -la")}
        onResume={onResume}
      />
    );
    expect(screen.getByText(/approval required/i)).toBeDefined();
    expect(screen.getByText("execute")).toBeDefined();
    // Args block is a <pre> with JSON-formatted content.
    expect(container.textContent).toContain("ls -la");
  });

  /** What the card shows for a command, as JSON. */
  const shown = (command: string) => {
    const { container } = render(
      <ToolApprovalInterrupt
        actionRequest={executeActionRequest(command)}
        onResume={vi.fn()}
      />
    );
    return container.querySelector("pre")?.textContent ?? "";
  };
  const char = String.fromCodePoint;

  it.each([
    ["a right-to-left override", 0x202e],
    ["a zero-width space", 0x200b],
    ["a zero-width joiner", 0x200d],
    ["a variation selector", 0xfe0f],
    ["a tag character", 0xe0041],
    ["a no-break space", 0xa0],
    ["a line separator", 0x2028],
    ["a delete character", 0x7f],
    ["a blank braille cell", 0x2800],
    ["an object replacement character", 0xfffc],
  ])("shows %s as an escape", (_name, code) => {
    const command = `rm a${char(code)}b`;
    const text = shown(command);
    expect(text).not.toContain(char(code));
    expect(text).toMatch(/rm a(\\u[0-9a-f]{4})+b/);
    expect(JSON.parse(text)).toEqual({ command });
  });

  it("shows readable text as it is", () => {
    const warning = `${char(0x26a0, 0xfe0f)} 1${char(0xfe0f, 0x20e3)}`;
    const scientist = char(0x1f469, 0x1f3fd, 0x200d, 0x1f52c);
    const command = `echo "${warning} ${scientist} ${char(0x4fee, 0x590d)}"`;
    expect(shown(command)).toBe(JSON.stringify({ command }, null, 2));
  });

  it("shows a joiner or selector that belongs to no emoji", () => {
    const warning = char(0x26a0, 0xfe0f);
    const woman = char(0x1f469, 0x1f3fd);
    const text = shown(
      `${warning}${char(0xfe0f)} ${woman}${char(0xfe0f)} ${woman}${char(
        0x200d
      )} 1${char(0xfe0f)}`
    );
    expect(text).toContain(
      `${warning}\\ufe0f ${woman}\\ufe0f ${woman}\\u200d 1\\ufe0f`
    );
  });

  it("renders the description when one is provided", () => {
    render(
      <ToolApprovalInterrupt
        actionRequest={actionRequestWithDescription()}
        onResume={vi.fn()}
      />
    );
    expect(screen.getByText(/save the draft to the workspace/i)).toBeDefined();
  });

  it("hides backend descriptions that only repeat the tool name and args", () => {
    const { container } = render(
      <ToolApprovalInterrupt
        actionRequest={{
          name: "execute",
          args: { command: "pwd" },
          description:
            "Tool execution requires approval Tool: execute Args: {'command': 'pwd'}",
        }}
        onResume={vi.fn()}
      />
    );
    expect(container.textContent).not.toContain("Tool execution requires");
    expect(container.textContent).toContain("pwd");
  });

  it("Approve fires onResume with an approve decision", () => {
    const onResume = vi.fn();
    const { container } = render(
      <ToolApprovalInterrupt
        actionRequest={executeActionRequest()}
        onResume={onResume}
      />
    );
    clickApprove(container);
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onResume).toHaveBeenCalledWith({ type: "approve" });
  });

  it("Reject first click reveals the rejection message input, second confirms", () => {
    const onResume = vi.fn();
    const { container } = render(
      <ToolApprovalInterrupt
        actionRequest={executeActionRequest()}
        onResume={onResume}
      />
    );
    clickReject(container);
    // Now the confirm-reject button + textarea are visible.
    expect(onResume).not.toHaveBeenCalled();
    expect(
      screen.getByPlaceholderText(/explain why you're rejecting/i)
    ).toBeDefined();

    typeRejectionMessage(container, "not now");
    confirmReject(container);

    expect(onResume).toHaveBeenCalledWith({
      type: "reject",
      message: "not now",
    });
  });

  it("Reject with an empty message still fires a reject decision (trimmed)", () => {
    const onResume = vi.fn();
    const { container } = render(
      <ToolApprovalInterrupt
        actionRequest={executeActionRequest()}
        onResume={onResume}
      />
    );
    clickReject(container);
    confirmReject(container);
    expect(onResume).toHaveBeenCalledWith({ type: "reject", message: "" });
  });

  it("Edit reveals arg textareas; Save & Approve fires an edit decision with new args", () => {
    const onResume = vi.fn();
    const { container } = render(
      <ToolApprovalInterrupt
        actionRequest={executeActionRequest("ls")}
        onResume={onResume}
      />
    );
    clickEdit(container);
    // Now the textarea for the `command` arg is visible.
    setEditedArg(container, "command", "ls -la");
    clickSaveApprove(container);
    expect(onResume).toHaveBeenCalledWith({
      type: "edit",
      edited_action: { name: "execute", args: { command: "ls -la" } },
    });
  });

  it("keeps arg editor ids unique across two cards sharing an arg name", () => {
    const first = render(
      <ToolApprovalInterrupt
        actionRequest={executeActionRequest("ls")}
        onResume={vi.fn()}
      />
    );
    const onResumeSecond = vi.fn();
    const second = render(
      <ToolApprovalInterrupt
        actionRequest={executeActionRequest("pwd")}
        onResume={onResumeSecond}
      />
    );
    clickEdit(first.container);
    clickEdit(second.container);

    const ids = Array.from(document.querySelectorAll("textarea[id]")).map(
      (t) => t.id
    );
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(ids.length);

    setEditedArg(second.container, "command", "echo hi");
    clickSaveApprove(second.container);
    expect(onResumeSecond).toHaveBeenCalledWith({
      type: "edit",
      edited_action: { name: "execute", args: { command: "echo hi" } },
    });
  });

  it("preserves non-string argument types and blocks invalid JSON edits", () => {
    const onResume = vi.fn();
    const { container } = render(
      <ToolApprovalInterrupt
        actionRequest={{
          name: "custom_tool",
          args: { count: 1, enabled: true },
        }}
        onResume={onResume}
      />
    );
    clickEdit(container);

    setEditedArg(container, "count", "not-json");
    expect(screen.getByText(/enter valid json/i)).toBeDefined();
    expect(getSaveApproveButton(container).hasAttribute("disabled")).toBe(true);

    setEditedArg(container, "count", "2");
    setEditedArg(container, "enabled", "false");
    clickSaveApprove(container);
    expect(onResume).toHaveBeenCalledWith({
      type: "edit",
      edited_action: {
        name: "custom_tool",
        args: { count: 2, enabled: false },
      },
    });
  });

  it("filters buttons by allowedDecisions from reviewConfig", () => {
    const { container } = render(
      <ToolApprovalInterrupt
        actionRequest={executeActionRequest()}
        reviewConfig={{ allowedDecisions: ["approve"] }}
        onResume={vi.fn()}
      />
    );
    expect(getApproveButton(container)).toBeDefined();
    expect(() => getRejectButton(container)).toThrow();
    expect(() => getEditButton(container)).toThrow();
  });

  it("accepts snake_case `allowed_decisions` too (backend uses the Python casing)", () => {
    const { container } = render(
      <ToolApprovalInterrupt
        actionRequest={executeActionRequest()}
        reviewConfig={{ allowed_decisions: ["reject"] }}
        onResume={vi.fn()}
      />
    );
    expect(getRejectButton(container)).toBeDefined();
    expect(() => getApproveButton(container)).toThrow();
  });

  it("disables all buttons and shows loading labels while isLoading is true", () => {
    const { container } = render(
      <ToolApprovalInterrupt
        actionRequest={executeActionRequest()}
        onResume={vi.fn()}
        isLoading
      />
    );
    const approve = getApproveButton(container);
    expect(approve.hasAttribute("disabled")).toBe(true);
    // A fresh card mounting mid-stream has NOT been approved: it is waiting
    // for the run to settle, so the label must not claim "Approving…".
    expect(approve.textContent?.toLowerCase()).toContain("waiting for run");
    expect(approve.textContent?.toLowerCase()).not.toContain("approving");
    expect(getRejectButton(container).hasAttribute("disabled")).toBe(true);
    expect(getEditButton(container).hasAttribute("disabled")).toBe(true);
  });
});
