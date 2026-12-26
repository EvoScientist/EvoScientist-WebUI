"use client";

import { useCallback, useState } from "react";
import { interruptValueKey } from "@/app/hooks/useChat";
import {
  buildToolApprovalResume,
  interruptIdOf,
  type ActionRequest,
  type Decision,
} from "@/lib/hitl";

/** The user's answers so far, by the request's place in the interrupt. */
export type ApprovalAnswers = Readonly<Record<number, Decision>>;

const NO_ANSWERS: ApprovalAnswers = {};
const NOTHING = { answers: NO_ANSWERS, byHand: NO_ANSWERS };

interface UseApprovalAnswersArgs {
  interrupt: unknown;
  requests: ActionRequest[];
  /** The answers may be on their way, or a run at work on them. */
  underway: boolean;
  resumeInterrupt: (value: unknown) => void;
}

/**
 * The user's answers to the pending approval. The run resumes with all of them
 * at once, so an answer waits here for the others: a card can't keep it, as it
 * goes away when its action group is opened or closed.
 */
export function useApprovalAnswers({
  interrupt,
  requests,
  underway,
  resumeInterrupt,
}: UseApprovalAnswersArgs) {
  // By approval: two sub-agents can wait at once, and the page changes between
  // the two.
  const [given, setGiven] = useState<Record<string, typeof NOTHING>>({});
  const key = interruptValueKey(interrupt) ?? "";
  const { answers: latest, byHand } = given[key] ?? NOTHING;
  // All answered means sent. If the approval still waits after that, they
  // didn't get through, and the cards are back.
  const failed = !underway && requests.every((_, i) => latest[i]);
  const answers = failed ? NO_ANSWERS : latest;

  const answer = useCallback(
    (index: number, decision: Decision) => {
      const next = { ...answers, [index]: decision };
      setGiven((others) => ({
        ...others,
        [key]: { answers: next, byHand: { ...byHand, [index]: decision } },
      }));
      const decisions = requests.map((_, i) => next[i]);
      if (decisions.every(Boolean)) {
        resumeInterrupt(
          buildToolApprovalResume(interruptIdOf(interrupt), { decisions })
        );
      }
    },
    [answers, byHand, interrupt, key, requests, resumeInterrupt]
  );

  return {
    /** Those that count now: an answered request gets no card. */
    answers,
    /** The last one for each request, also if it didn't get through. */
    byHand,
    answer,
  };
}
