import { abortError, getHttpStatus } from "@/lib/streamError";

export interface RunCancelClient {
  runs: {
    list(
      threadId: string,
      options?: { status?: string; limit?: number }
    ): Promise<Array<{ run_id: string }>>;
    cancel(threadId: string, runId: string): Promise<void>;
  };
}

const CANCELABLE_RUN_STATUSES = ["pending", "running"] as const;

/** A request that failed for another reason than its thread or run being
 *  gone already. */
const failed = (result: PromiseSettledResult<unknown>) =>
  result.status === "rejected" && getHttpStatus(result.reason) !== 404;

/** Cancel the thread's pending and running runs, or `only` some of them;
 *  whether every one was read and cancelled (a thread or run already gone
 *  counts as stopped). */
export async function cancelActiveRuns(
  client: RunCancelClient,
  threadId: string,
  only: (run: { run_id: string }) => boolean = () => true,
  cancel = (runId: string) => client.runs.cancel(threadId, runId)
): Promise<boolean> {
  const lists = await Promise.allSettled(
    CANCELABLE_RUN_STATUSES.map((status) =>
      client.runs.list(threadId, { status, limit: 100 })
    )
  );
  const runIds = lists
    .flatMap((result) => (result.status === "fulfilled" ? result.value : []))
    .filter(only)
    .map((run) => run.run_id);
  const cancels = await Promise.allSettled(runIds.map(cancel));
  return !lists.some(failed) && !cancels.some(failed);
}

export const STOP_TIMEOUT_MS = 3000;

/** Stop the known run immediately, even if listing the other runs stalls.
 * Check only this page's runs: a newer turn can keep the thread busy. */
export async function stopChatRuns(
  client: RunCancelClient & {
    runs: {
      get(
        threadId: string,
        runId: string,
        options: { signal: AbortSignal }
      ): Promise<{ status: string }>;
    };
  },
  threadId: string,
  latest: string | undefined,
  matches: (run: { run_id: string }) => boolean
): Promise<boolean> {
  const check = new AbortController();
  const cancel = async (id: string) => {
    await client.runs.cancel(threadId, id);
    while (!check.signal.aborted) {
      const run = await client.runs.get(threadId, id, { signal: check.signal });
      if (run.status !== "running" && run.status !== "pending") return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };

  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), STOP_TIMEOUT_MS);
  });
  const stopped = Promise.allSettled([
    latest ? cancel(latest) : Promise.resolve(),
    cancelActiveRuns(
      client,
      threadId,
      (run) => run.run_id !== latest && matches(run),
      cancel
    ),
  ]).then(
    ([first, others]) =>
      !failed(first) && others.status === "fulfilled" && others.value
  );
  try {
    return await Promise.race([stopped, deadline]);
  } finally {
    clearTimeout(timer!);
    check.abort(abortError());
  }
}
