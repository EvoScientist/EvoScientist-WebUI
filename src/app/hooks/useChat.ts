"use client";

import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import {
  useStream,
  type UseStreamOptions,
  type UseStreamThread,
} from "@langchain/langgraph-sdk/react";
import { type Message, type Run } from "@langchain/langgraph-sdk";
import { v4 as uuidv4 } from "uuid";
import type { TodoItem } from "@/app/types/types";
import { useClient } from "@/providers/ClientProvider";
import { useQueryState } from "nuqs";
import { pickThreadMessages } from "@/lib/threadMessages";
import { withoutNestedRuns } from "@/lib/nestedRuns";
import type { GoalRequest } from "@/lib/goalCommand";
import {
  goalEventKey,
  goalEventNotice,
  parseGoalEvent,
  type GoalEvent,
} from "@/lib/goalEvents";
import {
  lastRubricVerdict,
  threadGoal,
  type RubricVerdict,
  type ThreadGoal,
} from "@/lib/goalState";
import { useGoalSupport } from "@/app/hooks/useGoalSupport";
import {
  parseSummarizationEvent,
  type SummarizationEvent,
} from "@/lib/summarization";
import {
  applySubagentEvent,
  finalizeRunning,
  mergeWorkflowMaps,
  parseSubagentEvent,
  type WorkflowMap,
} from "@/lib/dynamicWorkflow";
import { loadThreadWorkflows, saveThreadWorkflows } from "@/lib/workflowStore";
import { subAgentStreamsToSteps } from "@/lib/subAgentActivity";
import { toast } from "sonner";
import { parseFallbackNotice } from "@/lib/middlewareEvents";
import { createRetryToasts, ModelRetryTracker } from "@/lib/modelRetry";
import { createThinkingClock, streamedModel } from "@/lib/thinkingTimer";
import {
  defaultModelPick,
  MODEL_OVERRIDE_METADATA_KEY,
  pinnedModelHint,
  storedModelPick,
  type ModelOverride,
} from "@/lib/modelCommand";
import type { ModelRegistry } from "@/app/hooks/useAvailableModels";
import {
  deriveThreadMetadata,
  persistThreadDerivedMetadata,
  setThreadModelOverride,
  stampThreadWorkspace,
} from "@/app/hooks/useThreads";
import { useProjects } from "@/providers/ProjectsProvider";
import { usableProjectKey } from "@/lib/projects";
import { retryWithBackoff } from "@/lib/retry";
import {
  abortError,
  assistantIsMissing,
  formatStreamError,
  getHttpStatus,
  folderRefusal,
  isMissingThreadOrAssistantError,
  isStoppedRunError,
  isUnbuiltModelError,
  missingThreadIdFromError,
} from "@/lib/streamError";
import { CHAT_GRAPH_ID, workspaceAssistantId } from "@/lib/workspaceAssistant";
import {
  CHAT_GRAPHS,
  canRun,
  threadBinding,
  threadFolders,
  runFolderIn,
  type ThreadFolders,
} from "@/lib/threadBinding";
import { stopChatRuns, STOP_TIMEOUT_MS } from "@/lib/threadLifecycle";
import { noteStoppedRuns, stoppedRuns, type RunRef } from "@/lib/stoppedRuns";

export type StateType = {
  messages: Message[];
  // A /goal request (core middleware/goal.py). Only in run inputs: every
  // message writes null so a leftover request is not drafted again.
  goal_request?: GoalRequest | null;
  todos: TodoItem[];
  files: Record<string, string>;
  email?: {
    id?: string;
    subject?: string;
    page_content?: string;
  };
  // Background async sub-agents (writing-agent / data-analysis-agent) this
  // conversation launched, keyed by task_id. Shape = deepagents' AsyncTask.
  async_tasks?: Record<string, unknown>;
  // Private state field set by the deepagents SummarizationMiddleware when the
  // conversation is compacted. langgraph dev exposes it over the SDK; the UI
  // surfaces it as a collapsible "Conversation compacted" block.
  _summarization_event?: unknown;
  ui?: any;
};

/**
 * Sanitize a raw interrupt pulled from `client.threads.getState` before it is
 * surfaced to the UI. The live SDK normalizes `stream.interrupt`, but the raw
 * persisted task interrupt is unvalidated — if its `value.action_requests`
 * (or `review_configs`) is present but NOT an array, ChatInterface's
 * `actionRequests.map(...)` / `for (const rc of review_configs)` throws and
 * blanks the entire page (the hard crash seen when deleting a file). Require an
 * object with an object `value`, and coerce any malformed list field to `[]` so
 * the worst case is "no card" instead of a render crash.
 */
function normalizePendingInterrupt(
  pending: unknown
): { value: Record<string, unknown> } | undefined {
  if (!pending || typeof pending !== "object") return undefined;
  const value = (pending as { value?: unknown }).value;
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  const normalizedValue: Record<string, unknown> = { ...v };
  if ("action_requests" in v && !Array.isArray(v.action_requests)) {
    normalizedValue.action_requests = [];
  }
  if ("review_configs" in v && !Array.isArray(v.review_configs)) {
    normalizedValue.review_configs = [];
  }
  // Preserve the interrupt's other fields (id, ns, …); only the value is fixed.
  return { ...(pending as object), value: normalizedValue } as {
    value: Record<string, unknown>;
  };
}

/**
 * Total visible text length across a message list. Used to detect when the live
 * stream dropped tail CONTENT without dropping the message COUNT — e.g. the
 * final assistant turn arrives as an empty/partial AI message (same count) while
 * the persisted server snapshot has the full text. A pure length compare misses
 * that; comparing total text catches it.
 */
function totalTextLength(msgs: Message[]): number {
  let n = 0;
  for (const m of msgs) {
    const c = (m as { content?: unknown }).content;
    if (typeof c === "string") {
      n += c.length;
    } else if (Array.isArray(c)) {
      for (const part of c) {
        const t = (part as { text?: unknown })?.text;
        if (typeof t === "string") n += t.length;
      }
    }
  }
  return n;
}

/**
 * A stable key for an interrupt, used to tell "the stale interrupt the server
 * already resolved" apart from "a genuinely new interrupt". Prefer the
 * backend-supplied `Interrupt.id` (unique per logical interrupt, populated
 * consistently by LangGraph's checkpoint state on both the live
 * `values.__interrupt__` path and the getState-fetched path). Falling back to
 * a `value` content hash would collapse two calls to the same tool with the
 * same args - the "repeat the same action" scenario - making auto-approve
 * skip legitimate re-approvals. Object identity alone can't be trusted
 * because the SDK's getter re-derives the object per render.
 */
function coerceInterrupt(i: unknown): unknown {
  return Array.isArray(i) ? i[i.length - 1] : i;
}

export function interruptValueKey(i: unknown): string | null {
  if (!i || typeof i !== "object") return null;
  const asObj = i as { id?: unknown; value?: unknown };
  if (typeof asObj.id === "string" && asObj.id.length > 0) {
    return `id:${asObj.id}`;
  }
  try {
    return `v:${JSON.stringify(asObj.value ?? null)}`;
  } catch {
    return null;
  }
}

// Thread statuses under which no run can still be producing tool results.
// "busy" is a run in flight; anything unlisted is a state we do not know.
const SETTLED_THREAD_STATUSES = new Set(["idle", "interrupted", "error"]);

/** A run as the server lists it: the SDK's type leaves out what it was sent. */
type ListedRun = Run & {
  kwargs?: {
    input?: Partial<StateType> | null;
    command?: { resume?: unknown } | null;
  };
};

/** The id of what a run was sent: a message, a goal, or the approval that an
 *  answer is for. */
const sentId = (kwargs: ListedRun["kwargs"]) =>
  kwargs?.input?.messages?.[0]?.id ??
  kwargs?.input?.goal_request?.id ??
  Object.keys(kwargs?.command?.resume ?? {})[0];

/** A run that Stop here ends, known by its id or by what it was sent: it has no
 *  id until the server has named it, and never gets one if the connection breaks
 *  before that. The SDK then sends the request again, which makes another run. */
type StreamedRun = RunRef & {
  /** For the composer, if the thread never gets what was sent. */
  text?: string;
  /** Whether Stop was pressed here since it was sent. */
  stopped?: boolean;
  /** Whether the server refused the submission before it had a run id. */
  refused?: boolean;
};

const isOneOf = (
  runs: RunRef[],
  { run_id, kwargs }: { run_id: string; kwargs?: ListedRun["kwargs"] }
) => {
  const sent = sentId(kwargs);
  return runs.some((run) => run.id === run_id || (sent && run.sent === sent));
};

/** The stopped runs whose message isn't among those `saved` in the thread.
 *  Also forgets the text of every run whose message is. */
const unsavedOf = (runs: StreamedRun[], saved: Message[]) => {
  for (const run of runs) {
    if (saved.some(({ id }) => id === run.sent)) run.text = undefined;
  }
  return runs.filter(({ text, stopped }) => stopped && text);
};

function hasActionableInterrupt(i: unknown): boolean {
  if (!i || typeof i !== "object") return false;
  const value = (i as { value?: unknown }).value;
  if (!value || typeof value !== "object") return false;
  const v = value as { type?: unknown; action_requests?: unknown };
  return (
    v.type === "ask_user" ||
    (Array.isArray(v.action_requests) && v.action_requests.length > 0)
  );
}

export function latestTaskInterrupt(
  tasks:
    | Array<{ interrupts?: unknown[]; result?: unknown; error?: unknown }>
    | undefined
): unknown {
  if (!Array.isArray(tasks)) return undefined;
  for (let i = tasks.length - 1; i >= 0; i--) {
    const task = tasks[i];
    if (!task || task.result != null || task.error != null) continue;
    const interrupts = task.interrupts;
    if (Array.isArray(interrupts) && interrupts.length > 0) {
      return interrupts[interrupts.length - 1];
    }
  }
  return undefined;
}

/** Make `useStream` forget `run`. With `reconnectOnMount` it joins the run it
 *  remembers for a thread once each time the thread opens, at once or after
 *  the first run that fails there, and it forgets one only when it ends well
 *  or on this page's Stop. A newer run is left alone. */
function forgetStreamedRun(run: { run_id: string; thread_id: string }): void {
  const key = `lg:stream:${run.thread_id}`;
  if (window.sessionStorage.getItem(key) === run.run_id) {
    window.sessionStorage.removeItem(key);
  }
}

/** What a run refused for its project's sake says. `back`: the message is
 *  back in the composer; `newChat`: in a new chat. */
function projectGoneMessage(back: boolean, newChat: boolean): string {
  const gone =
    "This project is no longer served: it was removed from the backend, or its folder is missing.";
  if (!back) return gone;
  return newChat
    ? `${gone} Started a new chat; your message is back in the composer.`
    : `${gone} Your message is back in the composer.`;
}

/** Puts texts that weren't sent back in the composer, in their order, with what
 *  was queued after them unless `queueGoesOn`. False: the first did not come
 *  back, and a notice shows it instead. */
type HandBack = (texts: string[], queueGoesOn?: boolean) => boolean | void;

/** Payload handed to `onThreadUnavailable` when the open thread is gone. */
export interface ThreadUnavailableInfo {
  /** The thread the URL pointed at when the backend reported it missing. */
  threadId: string;
  /**
   * Text of the message whose submit triggered the 404 (the thread vanished
   * between page load and send). Null when nothing was pending (the 404 came
   * from the initial history fetch), or the composer has dealt with the text.
   */
  unsentMessage: string | null;
}

/** A run's grading mode (the core's `configurable.rubric_run.mode`): the
 *  user's turns and /goal requests are "thread"; a report the WebUI sends
 *  for finished background work is "followup", which only completes a
 *  grading that was waiting for it. */
export type RunMode = "thread" | "followup";
/** A goal run's step the goal pill shows while it lasts. */
export type GoalBusy = "drafting" | "checking" | null;

function goalBusyAfter(event: GoalEvent): GoalBusy {
  if (event.type === "goal_state") {
    return event.change === "drafting" ? "drafting" : null;
  }
  return event.type === "rubric_evaluation_start" ? "checking" : null;
}

export function useChat({
  defaultModel = null,
  onHistoryRevalidate,
  onThreadUnavailable,
  thread,
}: {
  /** The model registry's default (`/api/models`): a chat thread without a
   *  pick is pinned to it at its next run. Null while unknown. */
  defaultModel?: ModelRegistry["defaultEntry"];
  onHistoryRevalidate?: () => void;
  /**
   * Called instead of the local `setThreadId(null)` fallback when the
   * backend says the open thread/assistant no longer exists. The page uses it
   * to route through its regular New-Chat reset (auto-approve sentinel,
   * view, ChatProvider remount) and to re-seed the composer with any unsent
   * message. Return `false` to reject the report (it was about a thread the
   * user has already left) — nothing is reset or toasted then.
   */
  /** False: the report was ignored. `unsentBack`: whether the unsent
   *  message reached the new chat's composer. */
  onThreadUnavailable?: (
    info: ThreadUnavailableInfo
  ) => boolean | void | { unsentBack: boolean };
  thread?: UseStreamThread<StateType>;
}) {
  const [threadId, setThreadId] = useQueryState("threadId");
  // The SDK runs a run's callbacks from the render that submitted it, which
  // for a new chat's first run knew no thread yet.
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const client = useClient();
  // useStream reads through this one: a middleware's nested run (goal
  // drafter, rubric grader) would otherwise take over the chat's values.
  const streamClient = useMemo(() => withoutNestedRuns(client), [client]);
  const {
    projects,
    refreshing,
    isReady,
    refresh: refreshProjects,
    current,
    selectProject,
    arrivedMoves,
  } = useProjects();
  const goalSupported = useGoalSupport();
  // The mode of the run a resume continues; null after a reload, which
  // resumes as "thread" (a goal review only pauses a thread run).
  const lastRunModeRef = useRef<RunMode | null>(null);
  // Goal events shown in this run: a replay on reconnect shows nothing twice.
  const goalEventKeysRef = useRef(new Set<string>());
  // Every goal read takes a number; only the latest one is kept.
  const goalReadRef = useRef(0);
  const [goalState, setGoalState] = useState<{
    threadId: string;
    goal: ThreadGoal | null;
    verdict: RubricVerdict | null;
  } | null>(null);
  const [goalBusy, setGoalBusy] = useState<GoalBusy>(null);
  const applyGoalRead = useCallback(
    (read: number, id: string, values: unknown) => {
      if (read !== goalReadRef.current) return;
      setGoalState({
        threadId: id,
        goal: threadGoal(values),
        verdict: lastRubricVerdict(values),
      });
    },
    []
  );
  // The goal lives in thread state (getState), not in the streamed values.
  const refreshGoal = useCallback(
    (id: string | null) => {
      if (!id) return;
      const read = ++goalReadRef.current;
      client.threads
        .getState(id)
        .then((state) =>
          applyGoalRead(read, id, (state as { values?: unknown }).values)
        )
        .catch(() => {
          // The next read (the run's end, a thread load) tries again.
        });
    },
    [client, applyGoalRead]
  );
  // The open thread's own metadata: its graph and the folders it records.
  // It holds for the backend it was read from (`openMeta`).
  const [threadMeta, setThreadMeta] = useState<{
    threadId: string;
    client: typeof client;
    metadata: Record<string, unknown>;
  } | null>(null);
  const openMeta =
    threadMeta &&
    threadMeta.threadId === threadId &&
    threadMeta.client === client
      ? threadMeta
      : null;
  // Counts the reads asked after the thread's project moved (see below):
  // the move rewrote its folder. The last answer holds meanwhile.
  const [metaRereads, setMetaRereads] = useState(0);
  useEffect(() => {
    if (!threadId) return;
    // Until it is read the thread stays pending, so a failed read is retried
    // rather than guessed. A missing thread (404) is final: the stream's 404
    // handling takes it from there.
    const controller = new AbortController();
    let gone = false;
    void retryWithBackoff(
      () => client.threads.get(threadId),
      controller.signal,
      10_000,
      (error) => {
        gone = getHttpStatus(error) === 404;
        return gone ? false : undefined;
      }
    ).then((t) => {
      if (controller.signal.aborted || (!t && !gone)) return;
      setThreadMeta({
        threadId,
        client,
        metadata: (t?.metadata ?? {}) as Record<string, unknown>,
      });
    });
    return () => controller.abort();
  }, [client, threadId, metaRereads]);
  // The runs this page streamed, the latest first, and those whose pause it
  // answered.
  const streamedRunsRef = useRef<StreamedRun[]>([]);
  // What wrote the state that the follow-up poll read last: a run's id, or the
  // time of a terminal's turn. A pause in that state is the writer's.
  const writerRef = useRef<string>(undefined);
  // Settles when the stream of the latest run sent here has ended.
  const submissionRef = useRef(Promise.resolve());

  const [dynamicWorkflows, setDynamicWorkflows] = useState<WorkflowMap>({});
  const workflowThreadIdRef = useRef(threadId);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Model-call retries (lib/modelRetry.ts): announces each retry and drops the
  // main agent's failed-call output from the live view. Its state lasts one
  // run; the reset sites are the run ending (`isLoading` falling, below), Stop,
  // a new submit and unmount.
  const [retryTracker] = useState(
    () => new ModelRetryTracker(createRetryToasts(toast))
  );
  useEffect(() => () => retryTracker.reset(), [retryTracker]);

  // The chat runs on the chat graph's assistant for the thread's project; a
  // thread of another chat graph (a scheduled task's thread) runs on that
  // graph's assistant for the same project. The graph and the project come
  // from the thread's own metadata: the stream needs the assistant before it
  // loads the history that carries the checkpoint's copy, and the SDK, the
  // server and this WebUI set them on the thread. A new chat runs in the
  // current project.
  const openGraph = openMeta?.metadata["graph_id"] as string | undefined;
  const threadGraph =
    openGraph && CHAT_GRAPHS.has(openGraph) ? openGraph : CHAT_GRAPH_ID;
  // The project the latest run here was sent in. A new chat's first run
  // creates its thread, whose metadata is read only after: until then the
  // run's own project keeps the assistant, so it doesn't change mid-stream.
  const [sentIn, setSentIn] = useState<{
    threadId: string | null;
    key: string;
    /** The run made the thread (a new chat's first run). */
    created?: boolean;
  } | null>(null);
  const sentInRef = useRef(sentIn);
  sentInRef.current = sentIn;
  const metaBinding = threadBinding(
    projects,
    !threadId
      ? null
      : openMeta
      ? threadFolders(openMeta.metadata, undefined)
      : undefined,
    CHAT_GRAPHS,
    current?.key ?? null
  );
  const assistantKey =
    metaBinding.kind === "open" || metaBinding.kind === "unbound"
      ? metaBinding.key
      : sentIn && sentIn.threadId === threadId
      ? sentIn.key
      : null;
  // Computed from the project list this render carries, so it can never
  // belong to another project than the one the gate was opened for.
  const threadAssistantId = assistantKey
    ? workspaceAssistantId(threadGraph, assistantKey)
    : "";
  // Goals only on the chat graph: the scheduler graph has no goal
  // middleware, so a goal request on a scheduled task's thread would be
  // dropped and the agent would answer its last turn again. Unknown while an
  // open thread's own metadata is out, since until then a scheduled task's
  // thread reads as the chat graph's. The run marker still follows
  // goalSupported: a graph without the middleware ignores it.
  const goalsHere =
    threadId !== null && !openMeta
      ? undefined
      : threadGraph === CHAT_GRAPH_ID
      ? goalSupported
      : false;

  // A message the backend refused before running it, or whose run was stopped
  // before that, goes back to the composer, which registers how.
  const refusalHandlerRef = useRef<HandBack | null>(null);
  const setRefusalHandler = useCallback((handler: HandBack | null) => {
    refusalHandlerRef.current = handler;
  }, []);
  // What the latest run was sent, if the backend refused it: in the chat, nothing
  // follows the message. A goal has none there, and no text here once it was
  // carried out.
  const takeUnsentMessage = (): string | null => {
    const [latest] = streamedRunsRef.current;
    if (!latest?.text) return null;
    const { sent, text } = latest;
    latest.text = undefined;
    const followed = streamRef.current.messages.slice(0, -1);
    return followed.some(({ id }) => id === sent) ? null : text;
  };
  // What stopped runs were sent goes back to the composer, and out of the chat,
  // if it isn't among those `saved` in the thread once the runs are over. Flush
  // it after a read (an effect can't): a key pressed before the text shows
  // would undo it.
  const [returnedIds, setReturnedIds] = useState<Message["id"][]>([]);
  const returnUnsaved = useCallback((runs: StreamedRun[], saved: Message[]) => {
    // In the order in which they were sent: `runs` has the latest first.
    const unsaved = unsavedOf(runs, saved).reverse();
    if (unsaved.length === 0) return;
    refusalHandlerRef.current?.(
      unsaved.map(({ text }) => text!),
      true
    );
    setReturnedIds((ids) => [...ids, ...unsaved.map(({ sent }) => sent)]);
    for (const run of unsaved) run.text = undefined;
  }, []);

  // The thread a refused first message made holds nothing and is bound to a
  // project the backend no longer serves: delete it, so it doesn't come back
  // empty if that folder is added again. Best effort.
  const dropRefusedThread = (id: string) => {
    void client.threads.delete(id).catch(() => {});
  };

  // Cancels this page's runs that work or wait for their turn: the one it
  // streams, by its id once it has one, and those whose stream broke before
  // they had ended. The SDK's `stop()` cancels only the one it noted last.
  const cancelStreamedRuns = useCallback(
    (thread_id: string, run_id?: string) => {
      // The next message may be sent before the server has listed these.
      const streamed = streamedRunsRef.current;
      if (run_id) forgetStreamedRun({ thread_id, run_id });
      const warningId = `unconfirmed-stop:${thread_id}`;
      const warn = () =>
        toast.warning(
          "Stop requested, but the server has not confirmed it. The run may still be running.",
          { id: warningId, duration: 10000 }
        );
      // A pending submission can outlive the active-runs lookup. onCreated
      // supplies the id in this same array and sends its own stop then.
      const pending =
        !run_id && streamed[0]
          ? setTimeout(() => {
              const [latest] = streamed;
              if (!latest.id && !latest.refused) warn();
            }, STOP_TIMEOUT_MS)
          : undefined;
      void stopChatRuns(client, thread_id, run_id, (run) =>
        isOneOf(streamed, run)
      ).then((confirmed) => {
        if (!confirmed) {
          clearTimeout(pending);
          warn();
        } else if (run_id) {
          // Stop may have warned before the id arrived.
          toast.dismiss(warningId);
        }
      });
    },
    [client]
  );

  // Whether `id` is the thread a new chat's first run made here.
  const isNewChatThread = useCallback((id: string | null): boolean => {
    const sent = sentInRef.current;
    return (
      id !== null &&
      sent !== null &&
      sent.created === true &&
      sent.threadId === id
    );
  }, []);

  // A run refused because its project is no longer served (removed, or its
  // folder missing). The projects are read again, which moves the current
  // project on. The message goes back to the composer; nothing is sent again
  // by itself, so a run never starts in a project the user didn't choose. A
  // new chat's first message made a thread bound to the gone project: start
  // over in a new chat, with the message.
  const handProjectGone = () => {
    const refusedOn = runStateRef.current.threadId;
    const newThread = isNewChatThread(refusedOn);
    const unsent = takeUnsentMessage();
    void refreshProjects();
    if (newThread && refusedOn && onThreadUnavailable) {
      dropRefusedThread(refusedOn);
      const handled = onThreadUnavailable({
        threadId: refusedOn,
        unsentMessage: unsent,
      });
      if (handled === false) return;
      const back = typeof handled === "object" && handled.unsentBack;
      toast.error(projectGoneMessage(back, true));
      return;
    }
    const handBack = refusalHandlerRef.current;
    const inComposer =
      unsent !== null && handBack !== null && handBack([unsent]) !== false;
    toast.error(projectGoneMessage(inComposer, false));
  };

  // The open thread is gone: hand back an unsent message and start over.
  // `inComposer`: it is back in the composer already, and goes along with
  // the draft.
  const reportThreadUnavailable = (
    threadId: string,
    unsentMessage = takeUnsentMessage(),
    inComposer = false
  ) => {
    let unsentBack = unsentMessage !== null;
    if (onThreadUnavailable) {
      const handled = onThreadUnavailable({ threadId, unsentMessage });
      if (handled === false) return;
      if (typeof handled === "object") unsentBack = handled.unsentBack;
    } else {
      void setThreadId(null);
    }
    toast.error(
      unsentBack || inComposer
        ? onThreadUnavailable || inComposer
          ? "This conversation is no longer available. Started a new chat; your unsent message is back in the composer."
          : "This conversation is no longer available. Started a new chat; your last message was not sent."
        : "This conversation is no longer available. Started a new chat."
    );
  };

  const streamOptions: UseStreamOptions<StateType> & {
    filterSubagentMessages: boolean;
  } = {
    // The open thread's assistant. Every submitter checks `canSend` first,
    // so the empty id is never sent.
    assistantId: threadAssistantId,
    client: streamClient,
    reconnectOnMount: true,
    threadId: threadId ?? null,
    onThreadId: (id) => {
      // Stop came before the chat had a thread: nothing is sent.
      if (userAbortedRef.current) throw abortError();
      // The thread a new chat's first run made: the run's project is that
      // thread's until its metadata is read.
      const sent = sentInRef.current;
      if (sent && sent.threadId === null) {
        const pinned = { threadId: id, key: sent.key, created: true };
        sentInRef.current = pinned;
        setSentIn(pinned);
      }
      // The chat may have been left meanwhile; its message still runs.
      if (mountedRef.current) void setThreadId(id);
    },
    defaultHeaders: { "x-auth-scheme": "langsmith" },
    // NOTE: do NOT set `throttle: <ms>` here. The SDK's `throttle` option
    // (from 1.1.0) is implemented as a debounce in `dist/ui/manager.js` -
    // each notification cancels the previous timer and restarts it. Under
    // continuous streaming (backend emits frames faster than the timer
    // window), the timer never fires and updates accumulate silently until
    // the model briefly pauses, at which point the entire buffer flushes in
    // one avalanche render (visible as "chat freezes for minutes, then
    // suddenly unfolds"). The always-on setTimeout(0) RootMessageProjection
    // coalescing added in SDK 1.9.3 does the actual render-pressure fix we
    // wanted from throttle - flushes every macrotask, not every debounce
    // window - so we don't need the option here.
    // Enable fetching state history when switching to existing threads
    fetchStateHistory: true,
    // Keep synchronous DeepAgent messages out of the root transcript and let
    // the SDK bind them to their exact parent `task` tool-call id. The same
    // option enables SDK checkpoint hydration after refresh/thread switches.
    filterSubagentMessages: true,
    // Revalidate thread list when stream finishes, errors, or creates new
    // thread. Errors additionally surface a toast with the SDK's payload -
    // without this the user only sees React's generic "An internal error
    // occurred" and has to dig into the server log to learn that, e.g., a
    // model provider returned a quota error.
    onFinish: () => onHistoryRevalidate?.(),
    onError: (error, run) => {
      // A Stop timer can outlive this chat. A lost connection or a 5xx
      // leaves it uncertain whether the server made a run.
      const [latest] = streamedRunsRef.current;
      const status = getHttpStatus(error);
      if (latest && !latest.id && status && status >= 400 && status < 500) {
        latest.refused = true;
      }
      const stopped = isStoppedRunError(error);
      // Also for a chat that was left: it would join the run when opened
      // again, and be told once more that it was stopped.
      if (stopped && run) forgetStreamedRun(run);
      // A history fetch or run can reject after this hook instance was torn
      // down (the page remounts ChatProvider on thread switches and on New
      // Chat); the user has moved on, so nothing here applies any more.
      if (!mountedRef.current) return;
      onHistoryRevalidate?.();
      // Another client's stop (this page's own ends the stream first): the run
      // is over, as in `onFinish`, and nothing went wrong.
      if (stopped) return;
      if (isMissingThreadOrAssistantError(error) && !threadId) {
        // With no thread in the URL, a "Thread with ID … not found" can only
        // be a late history-fetch rejection for a thread we already left
        // (dev StrictMode double-fetches, slow backends) — drop it. A run-path
        // "Thread or assistant not found." on a brand-new chat is a genuine
        // assistant misconfiguration and still surfaces below.
        if (/thread with id/i.test(formatStreamError(error))) return;
      }
      const refusal = folderRefusal(error);
      if (refusal === "mismatch") {
        // The thread is bound to another project or run folder than its
        // metadata says: read the projects again (runs wait until they are
        // in) and say why it refused.
        void refreshProjects();
        toast.error(formatStreamError(error));
        return;
      }
      if (refusal === "projectGone") {
        handProjectGone();
        return;
      }
      // The run path answers a missing assistant and a missing thread with
      // the same 404. A new chat's thread was just created, and an open
      // thread that still exists means the assistant is what's missing:
      // resolve it again and keep the conversation.
      if (
        isMissingThreadOrAssistantError(error) &&
        /thread or assistant not found/i.test(formatStreamError(error))
      ) {
        // At once, before the check: the folder read closes the gate, so
        // nothing else runs into the same 404 meanwhile, and the message goes
        // back to the composer, ahead of what was queued after it. The
        // refusal belongs to the thread open now (a new chat's thread was
        // just made).
        const refusedOn = runStateRef.current.threadId;
        const newThread = isNewChatThread(refusedOn);
        const unsent = takeUnsentMessage();
        void refreshProjects();
        const handBack = refusalHandlerRef.current;
        const inComposer =
          unsent !== null && handBack !== null && handBack([unsent]) !== false;
        // Handed to the composer, the text is dealt with there.
        const unsentMessage = handBack !== null ? null : unsent;
        // Only a 404 means the thread is gone; any other failure to check
        // keeps the conversation. One toast, for what the check found.
        void assistantIsMissing(client, refusedOn).then((missing) => {
          // Another thread is open since (a new chat getting its id is not
          // one): it replaced this composer, so there is nothing to say.
          const openNow = runStateRef.current.threadId;
          if (
            !mountedRef.current ||
            (refusedOn !== null && openNow !== refusedOn)
          ) {
            return;
          }
          if (!missing) {
            reportThreadUnavailable(
              refusedOn as string,
              unsentMessage,
              inComposer
            );
            return;
          }
          // The core makes every registered project's assistants, so a
          // missing one means the project is gone. A new chat's thread is
          // bound to it: start over in a new chat, which takes the composer
          // along.
          if (newThread && refusedOn && onThreadUnavailable) {
            dropRefusedThread(refusedOn);
            const handled = onThreadUnavailable({
              threadId: refusedOn,
              unsentMessage,
            });
            if (handled === false) return;
            const back =
              inComposer || (typeof handled === "object" && handled.unsentBack);
            toast.error(projectGoneMessage(back, true));
            return;
          }
          toast.error(projectGoneMessage(inComposer, false));
        });
        return;
      }
      if (threadId && isMissingThreadOrAssistantError(error)) {
        const reported = missingThreadIdFromError(error);
        if (reported && reported !== threadId) return;
        reportThreadUnavailable(threadId);
        return;
      }
      const hint =
        run?.run_id && modelHintRef.current.threadGraph === CHAT_GRAPH_ID
          ? pinnedModelHint(modelHintRef.current)
          : null;
      const text = formatStreamError(error);
      const options = {
        // The SDK can join a failed run again and report the same error once
        // more: the same id makes that one toast. Sonner keeps what such a
        // toast had, so no hint is said outright.
        ...(run?.run_id
          ? { id: `${run.run_id}: ${text}`, description: hint ?? undefined }
          : {}),
        // Long enough to read what to do about it.
        ...(isUnbuiltModelError(error) ? { duration: 15_000 } : {}),
      };
      toast.error(text, Object.keys(options).length > 0 ? options : undefined);
    },
    onCreated: (run) => {
      const [latest] = streamedRunsRef.current;
      streamedRunsRef.current[0] = { ...latest, id: run.run_id };
      onHistoryRevalidate?.();
      // Stop came before the run had an id.
      if (userAbortedRef.current) {
        cancelStreamedRuns(run.thread_id, run.run_id);
        streamRef.current.stop();
        throw abortError();
      }
    },
    onMetadataEvent: async () => {
      // The run begins, so those stopped before it are over.
      const before = unsavedOf(streamedRunsRef.current.slice(1), []);
      if (before.length === 0) return;
      try {
        const { values } = await client.threads.getState<StateType>(
          threadIdRef.current!,
          undefined,
          { signal: pollRef.current?.signal }
        );
        flushSync(() => returnUnsaved(before, values.messages ?? []));
      } catch {
        // The poll that follows the run tries again.
      }
    },
    onCustomEvent: (data, options) => {
      // A fallback chain emits several notices (failed → falling back →
      // succeeded); one toast id lets each replace the last instead of
      // stacking. Sub-agent fallbacks matter too, so this runs before the
      // root-namespace gate below.
      const notice = parseFallbackNotice(data);
      if (notice) {
        toast[notice.level](notice.text, { id: "model-fallback" });
        return;
      }
      if (retryTracker.handle(data, options)) return;
      // Before the root-namespace gate: "drafting" comes from the drafter's
      // nested namespace.
      const goalEvent = parseGoalEvent(data);
      if (goalEvent) {
        // The SDK doesn't stop a run when its chat unmounts (a thread
        // switch): such a run's events belong to a thread no longer shown.
        if (!mountedRef.current) return;
        const key = goalEventKey(goalEvent);
        if (goalEventKeysRef.current.has(key)) return;
        goalEventKeysRef.current.add(key);
        const notice = goalEventNotice(goalEvent);
        if (notice) toast[notice.level](notice.text);
        setGoalBusy(goalBusyAfter(goalEvent));
        if (
          goalEvent.type === "goal_state" &&
          goalEvent.change !== "drafting"
        ) {
          // It was carried out, so its text isn't sent again.
          const [latest] = streamedRunsRef.current;
          if (latest) latest.text = undefined;
          refreshGoal(threadIdRef.current);
        }
        return;
      }
      if (options?.namespace && options.namespace.length > 0) return;
      const event = parseSubagentEvent(data);
      if (!event) return;
      setDynamicWorkflows((prev) =>
        applySubagentEvent(prev, event, Date.now())
      );
    },
    thread,
  };
  const stream = useStream<StateType>(streamOptions);
  // A run that ends or stops mid-draft or mid-grading leaves no step shown.
  useEffect(() => {
    if (!stream.isLoading) setGoalBusy(null);
  }, [stream.isLoading]);

  // `filterSubagentMessages` is a DeepAgent-only option in the SDK's public
  // type inference, but remote graph clients cannot import the backend agent's
  // phantom TypeScript type. The runtime stream still exposes the documented
  // subagents map, keyed by the parent task tool-call id.
  const subAgentActivity = subAgentStreamsToSteps(
    (
      stream as typeof stream & {
        subagents?: ReadonlyMap<string, { messages: unknown[] }>;
      }
    ).subagents ?? new Map()
  );

  // `stream` is a NEW object every render of `useStream` — depending on it in a
  // `useCallback` makes the callback churn on every stream notification (which
  // fires on each token under fine-grained streaming, e.g. DeepSeek). Any
  // effect that lists such a callback in its deps then re-runs per token,
  // repeatedly hitting React's "Maximum update depth" guard and — pre backend
  // dedup — firing bursts of duplicate `/runs/stream` POSTs. We hold `stream`
  // in a ref that we refresh each render and read `.current.submit(...)` from
  // inside stable callbacks, so downstream callback identity stays constant.
  const streamRef = useRef(stream);
  streamRef.current = stream;

  // Whether the open thread may run here, and on which assistant.
  // The SDK's history runs from the oldest checkpoint to the newest.
  const latestCheckpoint = stream.history?.at(-1);
  const folders: ThreadFolders | null | undefined = !threadId
    ? null
    : !openMeta || stream.isThreadLoading
    ? undefined
    : threadFolders(
        openMeta.metadata,
        latestCheckpoint?.metadata as Record<string, unknown> | undefined
      );
  const binding = threadBinding(
    projects,
    folders,
    CHAT_GRAPHS,
    current?.key ?? null
  );
  // A thread whose own metadata names no folder takes its checkpoint's, so
  // its assistant is that project's too; with its run folder, so a thread
  // working in one stays read-only.
  const checkpointFolder = folders?.workspaceDir ?? null;
  const checkpointRunDir = folders?.runDir ?? null;
  useEffect(() => {
    if (!checkpointFolder) return;
    setThreadMeta((prev) =>
      prev && prev.threadId === threadId && !prev.metadata["workspace_dir"]
        ? {
            ...prev,
            metadata: {
              ...prev.metadata,
              workspace_dir: checkpointFolder,
              ...(checkpointRunDir ? { run_dir: checkpointRunDir } : {}),
            },
          }
        : prev
    );
  }, [checkpointFolder, checkpointRunDir, threadId]);
  // The thread's metadata is read again when its project moved (the move
  // rewrote its folder), only then: by the folder its metadata names, or,
  // once its history is in, the one it shows.
  const foldersRef = useRef<Array<string | null>>([]);
  foldersRef.current = [
    typeof openMeta?.metadata["workspace_dir"] === "string"
      ? openMeta.metadata["workspace_dir"]
      : null,
    checkpointFolder,
  ];
  useEffect(() => {
    if (arrivedMoves.some((move) => foldersRef.current.includes(move.from))) {
      setMetaRereads((n) => n + 1);
    }
  }, [arrivedMoves]);
  // The open thread's own project, registered with its folder in place,
  // whether or not the thread may run here: it is the current one, so the
  // files and a new chat follow it.
  const ownKey = threadId
    ? usableProjectKey(projects, folders?.workspaceDir)
    : null;
  // The project the chat runs in, only while it is registered with its
  // folder: the assistant keeps a project removed after a send, which has
  // no files here.
  const runKey = usableProjectKey(projects, assistantKey);
  useEffect(() => {
    if (ownKey) selectProject(ownKey);
  }, [ownKey, selectProject]);
  // A thread working in a run folder names files from that folder.
  const runFolder =
    ownKey && folders?.runDir ? runFolderIn(ownKey, folders.runDir) : null;
  // One gate for every run: a thread that may run here, its assistant for
  // that project, and no project read in progress.
  const canSend =
    threadAssistantId !== "" &&
    canRun(binding) &&
    "key" in binding &&
    binding.key === assistantKey &&
    !refreshing;
  const runStateRef = useRef({ canSend, binding, threadId });
  runStateRef.current = { canSend, binding, threadId };
  // For every run path: check this, and only then change local state and
  // send, in one synchronous block, so the send can't be refused after the
  // caller has acted on it.
  const canRunNow = useCallback(
    () => isReady() && runStateRef.current.canSend,
    [isReady]
  );
  // Every run on the open thread starts here, once canRunNow() said yes: a Stop
  // before it is over with, as is the poll that followed the last run up. It
  // records the project the run is sent in (and makes it the last used),
  // and a thread with no folder joins that project (the run binds it; its
  // metadata gets the folder so it shows in the project's list). Returns the
  // project's key. Reads only refs and stable setters, so one instance
  // serves every render.
  const startRun = useCallback((): string | null => {
    // Of what was sent before, only what was stopped can still come back.
    for (const run of streamedRunsRef.current) {
      if (!run.stopped) run.text = undefined;
    }
    streamedRunsRef.current = [{}, ...streamedRunsRef.current];
    userAbortedRef.current = false;
    setRunStopped(false);
    pollRef.current?.abort(abortError());
    const run = runStateRef.current;
    const key =
      run.binding.kind === "open" || run.binding.kind === "unbound"
        ? run.binding.key
        : null;
    if (!key) return null;
    const sent = { threadId: run.threadId, key };
    sentInRef.current = sent;
    setSentIn(sent);
    selectProject(key, { remember: true });
    if (run.threadId && run.binding.kind === "unbound") {
      const stamped = run.threadId;
      void stampThreadWorkspace(stamped, key).catch(() => {
        // The next restore stamps it from the run's checkpoint.
      });
      // Stamped once: the thread now reads as bound here.
      setThreadMeta((prev) =>
        prev?.threadId === stamped
          ? { ...prev, metadata: { ...prev.metadata, workspace_dir: key } }
          : prev
      );
    }
    return key;
  }, [selectProject]);

  // The run is over (finished, failed or stopped). The SDK flips `isLoading`
  // back in every case, unlike `onFinish` (success only) and `onError` (also
  // called for a failed history fetch while a run streams).
  const wasLoadingRef = useRef(false);
  useEffect(() => {
    if (wasLoadingRef.current && !stream.isLoading) retryTracker.reset();
    wasLoadingRef.current = stream.isLoading;
  }, [stream.isLoading, retryTracker]);

  // Times the reasoning of the replies to runs started here (thinkingTimer),
  // from the live stream: `messages` below can lag behind `isLoading`.
  const [thinkingClock] = useState(() =>
    createThinkingClock((message) =>
      streamedModel(
        streamRef.current.getMessagesMetadata(message)?.streamMetadata
      )
    )
  );
  useEffect(() => {
    thinkingClock.observe(stream.messages, stream.isLoading);
  }, [thinkingClock, stream.messages, stream.isLoading]);

  useEffect(() => {
    const previousThreadId = workflowThreadIdRef.current;
    workflowThreadIdRef.current = threadId;
    if (!threadId) {
      setDynamicWorkflows({});
      return;
    }
    const stored = loadThreadWorkflows(threadId);
    setDynamicWorkflows((prev) =>
      previousThreadId !== null && previousThreadId !== threadId
        ? stored
        : mergeWorkflowMaps(stored, prev)
    );
  }, [threadId]);

  const prevWorkflowLoadingRef = useRef(stream.isLoading);
  useEffect(() => {
    const was = prevWorkflowLoadingRef.current;
    prevWorkflowLoadingRef.current = stream.isLoading;
    if (was && !stream.isLoading) {
      setDynamicWorkflows((prev) => finalizeRunning(prev, Date.now()));
    }
  }, [stream.isLoading]);

  useEffect(() => {
    if (!threadId || Object.keys(dynamicWorkflows).length === 0) return;
    const timer = setTimeout(() => {
      saveThreadWorkflows(threadId, dynamicWorkflows);
    }, 1000);
    return () => clearTimeout(timer);
  }, [threadId, dynamicWorkflows]);

  const workflowsFlushRef = useRef<{
    threadId: string | null;
    map: WorkflowMap;
  }>({
    threadId: null,
    map: {},
  });
  workflowsFlushRef.current = { threadId, map: dynamicWorkflows };
  useEffect(
    () => () => {
      const { threadId: tid, map } = workflowsFlushRef.current;
      if (tid && Object.keys(map).length > 0) saveThreadWorkflows(tid, map);
    },
    []
  );

  // --- Resilient pending-state fallback ------------------------------------
  // The live SSE stream can end (isLoading flips false) BEFORE the run actually
  // pauses on a tool-approval interrupt server-side — e.g. the backend's
  // auxiliary tool-selector model emits into the stream and desyncs it. When
  // that happens, `stream.interrupt` stays empty AND `stream.messages` is stale
  // (missing the final `execute` tool-call message), so the approval card never
  // renders until a manual thread switch re-fetches history.
  //
  // Bridge it by reading thread state directly once the stream settles: while
  // the run is still pending (`next` non-empty) but no live interrupt is shown,
  // poll a BOUNDED number of times until the interrupt is persisted, then
  // surface BOTH the interrupt and that snapshot's messages. Stops as soon as
  // the interrupt is found or the run is truly done (`next` empty); a new run
  // (isLoading→true) clears it. Not an unbounded poll — that would race the
  // live stream and revive resolved interrupts. Only a run that still works
  // behind an approval, or after Stop, is followed further, to its end.
  const [fetchedInterrupt, setFetchedInterrupt] =
    useState<typeof stream.interrupt>(undefined);
  // Content key of an interrupt known to be RESOLVED: the server confirmed it,
  // or a newer turn was sent. The getter suppresses a stale `stream.interrupt`
  // (e.g. one re-surfaced from SDK history after approving) ONLY when it matches
  // this key — so a genuinely new interrupt is never hidden (the old global-null
  // sentinel hid everything).
  const [resolvedInterruptKey, setResolvedInterruptKey] = useState<
    string | null
  >(null);
  // Content key of the interrupt the server says the latest turn PAUSED on;
  // false when it doesn't say so, null while that is open. An approval stays
  // pending after its run was stopped too, so none is answered for the user
  // until this confirms that it still waits.
  const [pausedInterruptKey, setPausedInterruptKey] = useState<
    string | false | null
  >(null);
  const [fetchedMessages, setFetchedMessages] = useState<Message[] | null>(
    null
  );
  const [fetchedThreadId, setFetchedThreadId] = useState<string | null>(null);
  // The compaction that the poll last found in the thread's state, if any.
  const [fetchedCompaction, setFetchedCompaction] =
    useState<SummarizationEvent | null>(null);
  // The poll under way, given up when the next one starts or a turn is sent.
  const pollRef = useRef<AbortController>(undefined);
  // Set when the user explicitly abandons the current run via the Stop button.
  // Reset when a genuinely new turn starts (`sendMessage` / `resumeInterrupt`),
  // and when the poll finds that another client's run has the thread: its
  // approvals are not ours to hide.
  const userAbortedRef = useRef(false);
  // Whether the latest turn was stopped: with that button, or by another client
  // as the poll below finds out. While set, the exposed `interrupt` is forced
  // to `undefined` so NO approval surfaces - not the one on screen, not the
  // next one the stopped run pauses on, whether it arrives via the live
  // `stream.interrupt` or the poll. Without this, approving one tool call and
  // then hitting Stop drops the user back onto the *next* tool call's approval.
  const [runStopped, setRunStopped] = useState(false);
  // The thread the server last confirmed as "not busy, nothing pending" — see
  // `runSettled` below.
  const [settledThreadId, setSettledThreadId] = useState<string | null>(null);
  // The abandon is scoped to the thread Stop was pressed on. ChatProvider is
  // remounted on thread switches today (chatSessionRevision), so this reset is
  // belt-and-braces for any future path that swaps `threadId` inside a mounted
  // instance — without it the recovery poll would end the next thread's
  // genuine interrupt on the server. `resolvedInterruptKey` is the other half
  // of the same suppression mechanism and the interrupt getter reads it with
  // no threadId guard of its own, so it resets here too.
  useEffect(() => {
    // Stop can come before the page knows the thread of a new chat.
    if (isNewChatThread(threadId)) return;
    streamedRunsRef.current = [];
    userAbortedRef.current = false;
    setRunStopped(false);
    setResolvedInterruptKey(null);
  }, [isNewChatThread, threadId]);

  // Per-thread model override. When set, gets folded into
  // `configurable.model` on every `stream.submit` — the backend's
  // `configurable_model` middleware
  // (EvoScientist/middleware/configurable_model.py) is what actually swaps
  // the chat model per request.
  //
  // The persistence dance gets a wrinkle for fresh chats: the thread row
  // doesn't exist server-side until the first `stream.submit` creates it,
  // so we can't write `model_override` into thread metadata yet. We stash
  // any pre-thread pick in `pendingOverrideRef`, fold it into the first
  // run's config via `buildRunConfig`, and write it through to metadata
  // when `threadId` actually shows up. Without this, the user's first
  // message goes to the deployment default even after they picked a model
  // from the empty composer.
  const [modelOverride, setModelOverrideState] = useState<ModelOverride | null>(
    null
  );
  const pendingOverrideRef = useRef<ModelOverride | null>(null);
  const wrotePendingForRef = useRef<string | null>(null);
  useEffect(() => {
    // The skip below is for the thread the pick was written to, until another
    // thread (or a new chat) opens.
    if (wrotePendingForRef.current !== threadId) {
      wrotePendingForRef.current = null;
    }
    if (!threadId) {
      // Don't clobber a pending pre-thread override — `buildRunConfig` still
      // needs to read it for the first send.
      if (!pendingOverrideRef.current) setModelOverrideState(null);
      return;
    }
    // Thread just came into existence (or we switched onto an existing one).
    // If we have a pending pre-thread override, write it through to metadata
    // and hold it as the new thread's pick.
    if (pendingOverrideRef.current) {
      const pending = pendingOverrideRef.current;
      pendingOverrideRef.current = null;
      wrotePendingForRef.current = threadId;
      setModelOverrideState(pending);
      void (async () => {
        try {
          await setThreadModelOverride(threadId, pending);
        } catch {
          // The local state still reflects the pick; the next `setModelOverride`
          // call (or thread reopen) gets another chance to persist it.
        }
      })();
      return;
    }
    // Otherwise the override is seeded from the thread's metadata below.
  }, [threadId]);
  // Seed the override from the thread's own metadata (fetched once per
  // thread, above), except on the thread a pending pick was just written to.
  useEffect(() => {
    if (!threadId || !openMeta) return;
    if (wrotePendingForRef.current === threadId) return;
    setModelOverrideState(storedModelPick(openMeta.metadata));
  }, [threadId, openMeta]);

  // Persist + apply locally. When the thread row exists, writes metadata
  // first so a reload keeps the choice. Pre-thread (new chat with no
  // threadId yet), stashes the override in a ref so the next send picks it
  // up via `buildRunConfig` and the thread-id effect can persist it as soon
  // as the row is created server-side.
  const setModelOverride = useCallback(
    async (next: ModelOverride | null) => {
      setModelOverrideState(next);
      if (!threadId) {
        pendingOverrideRef.current = next;
        return;
      }
      pendingOverrideRef.current = null;
      // A pick made here wins over the metadata read when the thread opened,
      // even if that read lands after it.
      wrotePendingForRef.current = threadId;
      // Keep the thread's metadata held here in step, so seeding from it
      // later (e.g. after stamping the folder) can't undo this pick.
      setThreadMeta((prev) =>
        prev?.threadId === threadId
          ? {
              ...prev,
              metadata: {
                ...prev.metadata,
                [MODEL_OVERRIDE_METADATA_KEY]: next,
              },
            }
          : prev
      );
      await setThreadModelOverride(threadId, next);
    },
    [threadId]
  );

  // A chat thread keeps the model it runs on: one without a pick (a new
  // chat, or a thread from before picks were written) is pinned to the
  // registry's default at its next run, so a later change of the default
  // moves only new threads. Not on open, so browsing writes nothing. A
  // scheduled task's thread runs on its own model and stays unpinned.
  const defaultPick = useMemo(
    () => defaultModelPick(defaultModel),
    [defaultModel]
  );
  // For a run error: the thread's pick and the default, read when it fails.
  const modelHintRef = useRef({
    pick: modelOverride,
    defaultModel,
    threadGraph,
  });
  modelHintRef.current = { pick: modelOverride, defaultModel, threadGraph };
  const modelForRun = useCallback((): ModelOverride | null => {
    if (modelOverride) return modelOverride;
    const stored =
      openMeta && wrotePendingForRef.current !== threadId
        ? storedModelPick(openMeta.metadata)
        : null;
    if (stored) return stored;
    const pin = threadGraph === CHAT_GRAPH_ID ? defaultPick : null;
    if (!threadId) {
      pendingOverrideRef.current = pin;
      return pin;
    }
    if (!pin) return null;
    void setModelOverride(pin).catch(() => {
      // The run still carries the pin; a thread whose write failed is
      // pinned again at its next run after it is opened again.
    });
    return pin;
  }, [
    defaultPick,
    modelOverride,
    openMeta,
    setModelOverride,
    threadGraph,
    threadId,
  ]);
  // `stream.interrupt` is a fresh object per access (SDK getter); key the
  // recovery effect on its ID (or value fallback) so a pending interrupt doesn't
  // re-run it per commit.
  const liveInterruptKey = interruptValueKey(coerceInterrupt(stream.interrupt));
  useEffect(() => {
    if (!threadId) {
      setFetchedInterrupt(undefined);
      setFetchedMessages(null);
      setFetchedThreadId(null);
      setResolvedInterruptKey(null);
      setSettledThreadId(null);
      // Stop came before the chat had a thread: nothing was sent.
      returnUnsaved(streamedRunsRef.current, []);
      return;
    }
    const loading = stream.isLoading;
    if (loading) {
      // `useStream` reports no id for a run it joins, but remembers it here.
      const streamed = streamedRunsRef.current;
      const joined = window.sessionStorage.getItem(`lg:stream:${threadId}`);
      if (joined && !isOneOf(streamed, { run_id: joined })) {
        streamed.push({ id: joined });
      }
      setFetchedInterrupt(undefined);
      setPausedInterruptKey(null);
      setRunStopped(userAbortedRef.current);
      setSettledThreadId(null);
    }
    // The live stream count at the moment it settled. If the server's persisted
    // state has MORE messages than this, the stream ended early and dropped the
    // tail — either the final assistant text, or the `execute` tool-call message
    // plus its approval interrupt. Either way we backfill from thread state
    // (the same data a thread-switch re-fetch would pull in).
    const baseline = stream.messages.length;
    pollRef.current?.abort(abortError());
    const poll = new AbortController();
    pollRef.current = poll;
    let listed = !!fetchedInterrupt;
    // Set once the stopped runs are listed as over: the next read of the state
    // tells what they saved.
    let over = false;
    let tries = 1;
    let waits = 0;
    const MAX_TRIES = 15;
    const askAgain = (works = false) => {
      // A run at work is followed to its end, asked ever more rarely.
      if (works) setTimeout(attempt, 1000 * Math.min(++waits, 10));
      else if (tries++ < MAX_TRIES) setTimeout(attempt, 1000);
    };
    // `ended` is the run known to have ended before the state is read.
    const attempt = async (ended?: string): Promise<void> => {
      if (poll.signal.aborted) return;
      try {
        const goalRead = ++goalReadRef.current;
        const [state, threadRecord] = await Promise.all([
          // Without a signal, the SDK may answer with a read made earlier.
          client.threads.getState(threadId, undefined, {
            signal: poll.signal,
          }) as Promise<{
            metadata?: { run_id?: string };
            created_at?: string;
            tasks?: Array<{ interrupts?: unknown[] }>;
            next?: unknown[];
            values?: { messages?: Message[] } & Record<string, unknown>;
          }>,
          client.threads.get(threadId) as Promise<{
            status?: string;
            values?: { messages?: Message[] };
          }>,
        ]);
        if (poll.signal.aborted) return;
        // A terminal's turn has no run id: it goes by when it wrote the state.
        const writerId = state.metadata?.run_id ?? state.created_at ?? "";
        writerRef.current = writerId;
        applyGoalRead(goalRead, threadId, state.values);
        setFetchedCompaction(
          parseSummarizationEvent(state.values?._summarization_event)
        );
        const saved = state.values?.messages ?? [];
        if (over) {
          flushSync(() => returnUnsaved(streamedRunsRef.current, saved));
        }
        // Until then, an unsaved message stays in the chat: what was read
        // doesn't have it.
        const unsaved = unsavedOf(streamedRunsRef.current, saved);
        const msgs =
          unsaved.length > 0
            ? null
            : pickThreadMessages(
                state.values?.messages,
                threadRecord.values?.messages
              );
        const pending = latestTaskInterrupt(state.tasks);
        const stillPending = Array.isArray(state.next) && state.next.length > 0;
        const safePending = normalizePendingInterrupt(pending);
        const waiting = hasActionableInterrupt(safePending);
        // Listed, though perhaps on a task that was cancelled.
        const paused = !!state.tasks?.some((task) => task.interrupts?.length);
        if (waiting) {
          // Whatever was found out before was about another one, or none.
          if (!listed) setPausedInterruptKey(null);
          listed = true;
          // Something is waiting on the user, unless its run was stopped:
          // either way this poll says nothing about the calls being dead.
          setSettledThreadId(null);
          // Tool-approval interrupt reached — surface it and its matching message
          // snapshot together. Mixing live messages with fetched interrupts is the
          // race that hides approval cards for repeated execute calls.
          setFetchedInterrupt(
            safePending as unknown as typeof stream.interrupt
          );
          setResolvedInterruptKey(null);
          if (Array.isArray(msgs)) {
            setFetchedThreadId(threadId);
            setFetchedMessages(msgs);
          }
        } else {
          // No approval is pending. If the server also says the thread is not
          // busy, nothing can still produce a result for a tool call that has none
          // (a cancelled run leaves `next` populated for good, so `next` alone
          // cannot tell). "busy" means the stream merely settled early; a missing
          // status means we don't know — both keep the spinners.
          // Every poll answers afresh — a run started elsewhere can pick the
          // thread up again — and only statuses known to mean "nothing is running"
          // count, so a server with states of its own never reads as finished.
          const serverSettled = SETTLED_THREAD_STATUSES.has(
            threadRecord.status ?? ""
          );
          setSettledThreadId(serverSettled ? threadId : null);
          // Backfill only after the live stream is idle. During active streaming the
          // live message list owns rendering; this recovery loop is for dropped tail
          // state after the stream has settled.
          if (Array.isArray(msgs) && msgs.length > baseline) {
            setFetchedThreadId(threadId);
            setFetchedMessages(msgs);
          }
          if (!stillPending || serverSettled || listed) {
            // A failed/cancelled run can retain `next` after its approval was
            // resolved. The server has no actionable interrupt and is no longer
            // busy, so suppress the stale SDK approval even in that case. Key it
            // by identity so a genuinely new approval still shows. One that an
            // earlier read listed is over even while the thread is busy.
            setFetchedInterrupt(undefined);
            setResolvedInterruptKey(liveInterruptKey);
            if (Array.isArray(msgs)) {
              setFetchedThreadId(threadId);
              setFetchedMessages(msgs);
            }
          }
        }
        // The thread's newest runs, when an answer hangs on them. Read after the
        // state, not with it: an older run could otherwise vouch for the
        // approval of one started in between.
        const runs: ListedRun[] =
          paused ||
          liveInterruptKey ||
          userAbortedRef.current ||
          unsaved.length > 0
            ? await client.runs.list(threadId)
            : [];
        // It can be further back than the ten runs listed: all that a sub-agent
        // asks for is in the state of the run that called it.
        const writer: ListedRun | undefined =
          runs.find(({ run_id }) => run_id === writerId) ??
          (paused && state.metadata?.run_id
            ? await client.runs.get(threadId, writerId).catch((error) => {
                if (getHttpStatus(error) === 404) return undefined;
                throw error;
              })
            : undefined);
        if (poll.signal.aborted) return;
        const queued = runs.some(({ status }) => status === "pending");
        const running = runs.find(({ status }) => status === "running");
        const works = queued || !!running;
        const last: ListedRun | undefined =
          running ??
          runs.reduce((a, b) => (b.updated_at > a.updated_at ? b : a), runs[0]);
        if (
          unsaved.length > 0 &&
          !runs.some(
            (run) =>
              ["pending", "running"].includes(run.status) &&
              isOneOf(unsaved, run)
          )
        ) {
          // They may have been saved since the state was read.
          over = true;
          return attempt(works ? undefined : last?.run_id);
        }
        if (last !== writer && !works && last?.run_id !== ended) {
          // The last run may have replaced the state since it was read.
          return attempt(last?.run_id);
        }
        // What waits is up to the run that wrote the state, and to those that
        // answered it since. A message's run writes a state first of all: one
        // that hasn't was cancelled in the queue, or failed to start. A writer
        // that isn't found was a terminal's turn, or a run that the server lost
        // when it was killed: how that ended can't be told.
        const since = writer?.updated_at ?? state.created_at ?? "";
        const turn = [
          writer ?? { run_id: writerId, status: "unknown" },
          ...runs
            .filter(
              (r) => writer !== last && !r.kwargs?.input && r.updated_at > since
            )
            // By id alone: another client may have answered the same approval.
            .map(({ run_id, status }) => ({ run_id, status })),
        ];
        const statuses = new Set(turn.map(({ status }) => status));
        if (!queued) {
          // Once this page streamed none of those, what waits is no longer ours
          // to hide. A run at work may not have replaced the state yet.
          const replaced = !running || writer === running;
          if (
            replaced &&
            !turn.some((r) => isOneOf(streamedRunsRef.current, r))
          ) {
            // Loading here means that the chat was left: the run sent last, which
            // the Stop is for, may not have come this far.
            if (loading) return;
            userAbortedRef.current = false;
            // What only the stream still lists was answered or dropped.
            if (!waiting) setResolvedInterruptKey(liveInterruptKey);
          }
        }
        const stopped = [
          ...streamedRunsRef.current.filter((run) => run.stopped),
          // Stopped on an earlier page, gone before it had closed their pause.
          ...stoppedRuns(),
        ];
        const stoppedHere =
          userAbortedRef.current || turn.some((r) => isOneOf(stopped, r));
        setRunStopped(
          stoppedHere ||
            (statuses.has("interrupted") && !statuses.has("running"))
        );
        setPausedInterruptKey(
          works
            ? null
            : statuses.size === 1 &&
                statuses.has("success") &&
                interruptValueKey(safePending)
        );
        if (paused && stoppedHere && !works) {
          // End the pause on the server too, as the terminal's stop does, so
          // that no page opened later takes the approval for one that waits.
          await client.threads.updateState(threadId, {
            values: null,
            asNode: "__end__",
            signal: poll.signal,
          });
        } else if (works || (stillPending && !waiting)) {
          // Keep the bounded follow-up when `next` remains: a run started in
          // another tab can become busy or reach a new approval during this window.
          askAgain(works);
        }
      } catch {
        if (poll.signal.aborted) return;
        // Whether the approval still waits can't be told: the user may decide.
        setPausedInterruptKey(false);
        askAgain();
      }
    };
    if (!loading) void attempt();
    return () => {
      // A stop is seen through even when the chat is left: other clients would
      // take the approval for one that waits.
      if (!userAbortedRef.current) poll.abort(abortError());
      // By then the stream's end has started another poll, unless this is the
      // chat being left.
      else if (loading) {
        setTimeout(attempt);
        // A run without an id may be made, and pause, after this first look.
        if (!streamedRunsRef.current[0]?.id) {
          void submissionRef.current.then(() => attempt());
        }
      }
    };
    // Precise deps on purpose: the whole `stream` object (and `stream.interrupt`
    // itself) is new each render and would loop the getState fetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, liveInterruptKey, stream.isLoading, client]);

  const liveInterrupt = coerceInterrupt(
    stream.interrupt
  ) as typeof stream.interrupt;
  // The turn is over: stopped, or nothing works on the thread and nothing on it
  // waits for the user.
  const settled = runStopped || (!!threadId && settledThreadId === threadId);
  const interrupt = settled
    ? undefined
    : fetchedThreadId === threadId && fetchedInterrupt
    ? fetchedInterrupt
    : liveInterrupt &&
      (resolvedInterruptKey === null ||
        interruptValueKey(liveInterrupt) !== resolvedInterruptKey)
    ? liveInterrupt
    : undefined;
  const pauseConfirmed =
    typeof pausedInterruptKey === "string"
      ? pausedInterruptKey === interruptValueKey(interrupt) || null
      : pausedInterruptKey;
  // Prefer the backfilled snapshot when it is "ahead" of the live stream — i.e.
  // the stream ended early and dropped the tail. "Ahead" means either MORE
  // messages, or (once settled) the SAME number of messages but MORE total text:
  // the final assistant turn often arrives as an empty/partial AI message with
  // the right count but no content, so a pure length compare would keep showing
  // the blank live version (the bug where the answer only appears after a manual
  // refresh). The equal-count/more-text rule is gated on `!isLoading` so a
  // mid-stream poll snapshot never flickers over the actively updating stream.
  //
  // Once the run has settled AND we have a snapshot, ALWAYS prefer the snapshot.
  // `stream.messages` can carry subgraph noise (streamSubgraphs: true) plus
  // stale per-message metadata from earlier runs, inflating its length above the
  // persisted main-thread state. A pure `>` compare against that bloated count
  // would keep us on the stream — which makes the downstream subgraph-namespace
  // filter (ChatInterface.processedMessages) drop legitimate main-thread
  // history that's only tagged subgraph in stale stream metadata.
  const rawMessages = (() => {
    if (!fetchedMessages || fetchedThreadId !== threadId)
      return stream.messages;
    if (fetchedInterrupt) return fetchedMessages;
    if (!stream.isLoading) return fetchedMessages;
    if (fetchedMessages.length > stream.messages.length) return fetchedMessages;
    if (
      fetchedMessages.length === stream.messages.length &&
      totalTextLength(fetchedMessages) > totalTextLength(stream.messages)
    ) {
      return fetchedMessages;
    }
    return stream.messages;
  })();
  // Defer `messages` so token-stream bursts (per-token setStreamValues calls
  // inside the SDK) become low-priority updates. React 19 coalesces rapid
  // changes and delivers a single commit when the CPU catches up, instead of
  // scheduling one render per SDK notify. Targets the residual max-update-
  // depth trips at run tail, mid-run join on reload, and rapid parallel-tool
  // interrupt bursts - all cases where the SDK emits setStreamValues faster
  // than React can commit and the 1.9.3 RootMessageProjection coalescer
  // doesn't cover (it only batches projection writes, not raw values).
  // Downstream consumers (`processedMessages` memo, auto-report effect,
  // ChatMessage render) see a slightly-lagged messages list under bursts, but
  // the actual displayed content catches up within one animation frame in
  // practice.
  const deferredMessages = useDeferredValue(rawMessages);
  const messages = useMemo(
    () => deferredMessages.filter(({ id }) => !returnedIds.includes(id)),
    [deferredMessages, returnedIds]
  );

  // The run's config carries only the thread's model (pinned here when it
  // has none yet, see `modelForRun`; called only when a run is sent). The
  // server layers the assistant's config (its `workspace_dir`) underneath,
  // so a stale assistant held here can't send another folder that would win.
  const buildRunConfig = useCallback(
    (mode: RunMode = "thread") => {
      const configurable: Record<string, unknown> = {};
      const model = modelForRun();
      if (model) {
        configurable.model = model.model;
        if (model.model_provider) {
          configurable.model_provider = model.model_provider;
        }
      }
      // The core's grading marker: a thread's goal applies only to runs
      // that carry it, and a resume without it drops a goal review. Sent
      // until the backend is known to lack goals; an older core ignores it.
      if (goalSupported !== false) {
        configurable.rubric_run = { mode, changes: [] };
      }
      return { configurable };
    },
    [modelForRun, goalSupported]
  );

  const sendMessage = useCallback(
    (content: string, options?: { mode?: RunMode }): boolean => {
      if (!canRunNow()) return false;
      const key = startRun();
      const mode = options?.mode ?? "thread";
      lastRunModeRef.current = mode;
      goalEventKeysRef.current = new Set();
      // Drop any settled-run snapshot up front. Otherwise, until `isLoading`
      // flips true (and the effect above clears it), a previous run's
      // `fetchedMessages` can still out-count `stream.messages` and shadow the
      // just-added optimistic user message — making it flicker/vanish.
      setFetchedInterrupt(undefined);
      setFetchedMessages(null);
      setFetchedThreadId(null);
      // The stream lists what waited before this turn until the new run
      // reports.
      setResolvedInterruptKey(
        interruptValueKey(coerceInterrupt(streamRef.current.interrupt))
      );
      retryTracker.reset();
      const newMessage: Message = { id: uuidv4(), type: "human", content };
      streamedRunsRef.current[0] = {
        sent: newMessage.id,
        // A report is not the user's to send again.
        text: mode === "thread" ? content : undefined,
      };
      thinkingClock.runStarting();
      submissionRef.current = streamRef.current.submit(
        { messages: [newMessage], goal_request: null },
        {
          optimisticValues: (prev) => ({
            messages: [...(prev.messages ?? []), newMessage],
          }),
          config: buildRunConfig(mode),
          // A new thread is created with this metadata, so it is in the
          // folder's list from the first message.
          metadata: key ? { workspace_dir: key } : undefined,
          // On the thread's latest checkpoint. Naming none would send the SDK's
          // cached history head, read when the thread opens and re-read only
          // when a run it streamed ends normally: it is stale after Stop, a
          // failed run, a file-pane save or another client's run, and the run
          // would fork the thread there and drop what they wrote.
          checkpoint: null,
          streamSubgraphs: true,
          streamMode: ["updates"],
          streamResumable: true,
          onDisconnect: "continue",
        }
      );
      // Update thread list immediately when sending a message
      onHistoryRevalidate?.();
      return true;
    },
    [
      buildRunConfig,
      canRunNow,
      onHistoryRevalidate,
      retryTracker,
      startRun,
      thinkingClock,
    ]
  );

  const setFiles = useCallback(
    async (files: Record<string, string>) => {
      if (!threadId) return;
      // Writing state adds a checkpoint without the run's folders.
      if (!canRunNow()) {
        throw new Error("This conversation is read-only here.");
      }
      // TODO: missing a way how to revalidate the internal state
      // I think we do want to have the ability to externally manage the state
      try {
        await client.threads.updateState(threadId, { values: { files } });
      } catch (error) {
        // The backend refuses a write in a project it no longer serves (one
        // removed elsewhere): the list here is stale. Reading it again makes
        // the conversation read-only; the backend's message says why.
        if (getHttpStatus(error) === 409) {
          void refreshProjects();
        }
        throw error;
      }
    },
    [canRunNow, client, refreshProjects, threadId]
  );

  // A /goal request: a thread run with no message (the core drafts the
  // criteria and pauses on a review the user answers with resumeInterrupt).
  const sendGoalRequest = useCallback(
    (request: GoalRequest, text?: string): boolean => {
      if (goalsHere !== true || !canRunNow()) return false;
      const key = startRun();
      streamedRunsRef.current[0] = { sent: request.id, text: text?.trim() };
      lastRunModeRef.current = "thread";
      goalEventKeysRef.current = new Set();
      setFetchedInterrupt(undefined);
      setFetchedMessages(null);
      setFetchedThreadId(null);
      // As in sendMessage.
      setResolvedInterruptKey(
        interruptValueKey(coerceInterrupt(streamRef.current.interrupt))
      );
      retryTracker.reset();
      thinkingClock.runStarting();
      submissionRef.current = streamRef.current.submit(
        { messages: [], goal_request: request },
        {
          config: buildRunConfig("thread"),
          metadata: key ? { workspace_dir: key } : undefined,
          // On the latest checkpoint, as in sendMessage.
          checkpoint: null,
          streamSubgraphs: true,
          streamMode: ["updates"],
          streamResumable: true,
          onDisconnect: "continue",
        }
      );
      onHistoryRevalidate?.();
      return true;
    },
    [
      buildRunConfig,
      canRunNow,
      goalsHere,
      onHistoryRevalidate,
      retryTracker,
      startRun,
      thinkingClock,
    ]
  );

  const resumeInterrupt = useCallback(
    (value: any): boolean => {
      if (!canRunNow()) return false;
      startRun();
      const streamed = streamedRunsRef.current;
      streamed[0].sent = sentId({ command: { resume: value } });
      // Even if the server refuses the answer, Stop covers what it was for.
      if (writerRef.current) streamed.push({ id: writerRef.current });
      goalEventKeysRef.current = new Set();
      // Same as sendMessage: clear the prior snapshot before resuming so a stale
      // fetchedInterrupt/fetchedMessages can't briefly re-surface a resolved
      // approval card or shadow the resumed run's messages.
      setFetchedInterrupt(undefined);
      setFetchedMessages(null);
      setFetchedThreadId(null);
      setResolvedInterruptKey(null);
      retryTracker.reset();
      thinkingClock.runStarting();
      submissionRef.current = streamRef.current.submit(null, {
        command: { resume: value },
        config: buildRunConfig(lastRunModeRef.current ?? "thread"),
        // On the latest checkpoint, as in sendMessage.
        checkpoint: null,
        streamSubgraphs: true,
        streamMode: ["updates"],
        streamResumable: true,
        onDisconnect: "continue",
      });
      // Update thread list when resuming from interrupt
      onHistoryRevalidate?.();
      return true;
    },
    [
      buildRunConfig,
      canRunNow,
      onHistoryRevalidate,
      retryTracker,
      startRun,
      thinkingClock,
    ]
  );

  // Abandon the current run when the user hits Stop and hand control back to
  // the composer: cancel it on the server (`action="interrupt"`) and, once it
  // has an id, drop its stream. The recovery poll then ends the pause the run
  // left on the server, if any.
  const abortRun = useCallback(() => {
    userAbortedRef.current = true;
    setRunStopped(true);
    const streamed = streamedRunsRef.current;
    noteStoppedRuns(streamed.filter((run) => !run.stopped));
    for (const run of streamed) run.stopped = true;
    const [latest] = streamed;
    if (threadId) cancelStreamedRuns(threadId, latest?.id);
    // The server may have the run already, so giving up the request wouldn't
    // end it: `onCreated` does, once the run has an id.
    if (latest && !latest.id) return;
    retryTracker.reset();
    streamRef.current.stop();
  }, [cancelStreamedRuns, retryTracker, threadId]);

  // Precompute the sidebar labels ("auto_title" + "preview") into thread
  // metadata whenever a run settles, so the sidebar can render off metadata
  // alone. Fires only on the loading -> idle transition (not per-token), then
  // no-ops via `lastWrittenRef` if the values match what was already written
  // in this session. The persist call itself also compares against server
  // metadata before writing, so this is safe across tabs/reloads too.
  //
  // Pre-existing threads (with neither metadata key set) are self-healed by
  // the sidebar fetcher in `useThreads` (fetched once, derived, written
  // back), so they show the right labels even before they get a new turn.
  // `scripts/backfill-thread-previews.mjs` remains as an optional bulk
  // migration for repo checkouts.
  const prevLoadingRef = useRef(false);
  const lastWrittenRef = useRef<{
    threadId: string;
    autoTitle: string | null;
    preview: string | null;
  } | null>(null);
  // `threadId` captured at each `isLoading` rising edge — the thread that
  // owns the run. Persisting below is skipped when it no longer matches the
  // current `threadId`, so an isLoading toggle during sidebar navigation
  // can't write one thread's labels onto another. `null` means the run
  // started pre-thread (new-chat first turn), a legitimate write.
  const runStartThreadIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (stream.isLoading && !prevLoadingRef.current) {
      runStartThreadIdRef.current = threadId;
    }
    const wasLoading = prevLoadingRef.current;
    prevLoadingRef.current = stream.isLoading;
    if (!wasLoading || stream.isLoading || !threadId) return;
    const start = runStartThreadIdRef.current;
    if (start !== null && start !== threadId) return;
    const derived = deriveThreadMetadata(messages);
    if (!derived.autoTitle && !derived.preview) return;
    const last = lastWrittenRef.current;
    if (
      last &&
      last.threadId === threadId &&
      last.autoTitle === derived.autoTitle &&
      last.preview === derived.preview
    ) {
      return;
    }
    void persistThreadDerivedMetadata(threadId, derived)
      .then(() => {
        // Mark as written only on success so a transient failure retries on
        // the next idle transition (the derived values rarely change, so a
        // pre-write mark would suppress retries for the whole session).
        lastWrittenRef.current = { threadId, ...derived };
        onHistoryRevalidate?.();
      })
      .catch(() => {
        // Non-critical: sidebar label stays stale; retried next turn.
      });
  }, [stream.isLoading, threadId, messages, onHistoryRevalidate]);

  // The values that a run streams have no compaction. The history is read again
  // only after a run that ended well, the state after any, unless the next run
  // starts at once. The later compaction covers more messages.
  const loadedCompaction = parseSummarizationEvent(
    latestCheckpoint?.values?._summarization_event
  );
  return {
    stream,
    todos: stream.values.todos ?? [],
    files: stream.values.files ?? {},
    email: stream.values.email,
    asyncTasks: stream.values.async_tasks ?? {},
    summarizationEvent:
      (loadedCompaction?.cutoffIndex ?? 0) >
      (fetchedCompaction?.cutoffIndex ?? 0)
        ? loadedCompaction
        : fetchedCompaction,
    ui: stream.values.ui,
    setFiles,
    messages,
    isLoading: stream.isLoading,
    // Nothing can still produce a result for this thread's unanswered tool
    // calls: the run was stopped, or the server confirmed the thread is not
    // busy with no approval pending. Drives "stopped" instead of a spinner.
    runSettled: !!threadId && !stream.isLoading && settled,
    // The SDK loads a new chat's history once a run in it has ended well: what
    // is on the page stays there meanwhile. In an opened chat, nothing can be
    // sent before its history is in.
    isThreadLoading: stream.isThreadLoading && sentIn?.threadId !== threadId,
    /** The graph the open thread runs on. */
    threadGraph,

    /** Whether the open thread runs here, and why not. */
    binding,
    /** The chat's project: the one it runs in, else the open thread's own
     *  (a read-only thread's too), each while registered with its folder;
     *  null for none. */
    projectKey: runKey ?? ownKey,
    /** The open thread's run folder inside its project, which its file
     *  links name files from; null for none. */
    runFolder,
    /** Whether a run could start, for rendering and effect dependencies. */
    canSend,
    /** Every run path checks this first, at the moment it acts. */
    canRunNow,
    /** Where a refused or stopped message goes back to: the composer. */
    setRefusalHandler,
    interrupt,
    /** Whether the server says the run behind `interrupt` ended by pausing on
     *  it, so that it may be answered without the user; null while that is
     *  open. */
    pauseConfirmed,
    sendMessage,
    abortRun,
    resumeInterrupt,
    subAgentActivity,
    dynamicWorkflows,
    modelOverride,
    setModelOverride,
    /** Whether the backend takes /goal; undefined until known. */
    goalSupported: goalsHere,
    // A new chat runs on the chat graph: what a /goal text means there.
    chatGoalSupported: goalSupported,
    sendGoalRequest,
    /** The open thread's goal, from thread state. */
    goal: goalState && goalState.threadId === threadId ? goalState.goal : null,
    goalBusy,
    /** The open thread's latest grading. */
    rubricVerdict:
      goalState && goalState.threadId === threadId ? goalState.verdict : null,
  };
}
