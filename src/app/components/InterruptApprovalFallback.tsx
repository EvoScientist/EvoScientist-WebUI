"use client";

import { Bot } from "lucide-react";
import { ToolApprovalInterrupt } from "@/app/components/ToolApprovalInterrupt";
import type { ApprovalAnswers } from "@/app/hooks/useApprovalAnswers";
import type { ActionRequest, ReviewConfig } from "@/app/types/types";
import type { Decision } from "@/lib/hitl";

interface InterruptApprovalFallbackProps {
  actionRequests: ActionRequest[];
  /** The answers they have so far: an answered request gets no card. */
  answers: ApprovalAnswers;
  onAnswer: (index: number, decision: Decision) => void;
  reviewConfigsMap: Map<string, ReviewConfig>;
  requestedBy?: string | null;
  isLoading?: boolean;
}

export function InterruptApprovalFallback({
  actionRequests,
  answers,
  onAnswer,
  reviewConfigsMap,
  requestedBy,
  isLoading,
}: InterruptApprovalFallbackProps) {
  return (
    <div className="mt-4 flex w-full flex-col gap-3">
      <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <Bot
          size={14}
          aria-hidden="true"
        />
        {requestedBy
          ? `Approval requested by ${requestedBy}`
          : "Approval requested by a sub-agent"}
      </div>
      {actionRequests.map(
        (actionRequest, index) =>
          !answers[index] && (
            <ToolApprovalInterrupt
              key={index}
              actionRequest={actionRequest}
              reviewConfig={reviewConfigsMap.get(actionRequest.name)}
              onResume={(decision) => onAnswer(index, decision)}
              isLoading={isLoading}
            />
          )
      )}
    </div>
  );
}
