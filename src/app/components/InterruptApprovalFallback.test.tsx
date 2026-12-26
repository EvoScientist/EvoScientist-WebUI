// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { InterruptApprovalFallback } from "@/app/components/InterruptApprovalFallback";

const requests = [
  { name: "execute", args: { command: "pwd" } },
  { name: "execute", args: { command: "ls" } },
];

describe("InterruptApprovalFallback", () => {
  it("shows the requesting sub-agent and one card per request", () => {
    render(
      <InterruptApprovalFallback
        actionRequests={requests}
        answers={{}}
        onAnswer={vi.fn()}
        reviewConfigsMap={new Map()}
        requestedBy="research-agent"
      />
    );
    expect(
      screen.getByText(/Approval requested by research-agent/)
    ).toBeDefined();
    expect(screen.getAllByText("Approval Required")).toHaveLength(2);
  });

  it("leaves out an answered request and hands on the next one's place", () => {
    const onAnswer = vi.fn();
    render(
      <InterruptApprovalFallback
        actionRequests={requests}
        answers={{ 0: { type: "approve" } }}
        onAnswer={onAnswer}
        reviewConfigsMap={new Map()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    expect(onAnswer).toHaveBeenCalledWith(1, { type: "approve" });
  });
});
