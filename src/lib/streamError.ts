import type { Client } from "@langchain/langgraph-sdk";

/** An abort, as the SDK knows it. Thrown by one of its callbacks, it ends the
 *  run there: its name says that nothing failed. As the reason to give a read
 *  up, its message keeps the SDK from making the read four more times. */
export const abortError = () => new DOMException("AbortError", "AbortError");

/** The core's error for a run whose model its server can't build, usually for
 *  a key saved since the server started. */
export function isUnbuiltModelError(error: unknown): boolean {
  return (
    (error as { name?: unknown } | null | undefined)?.name ===
    "ModelResolutionError"
  );
}

export function formatStreamError(error: unknown): string {
  // Its cause can be a long dump, and what to do about it (restart the
  // server) comes after it: cut the middle and keep both ends.
  const cap = isUnbuiltModelError(error)
    ? (s: string) =>
        s.length > 800 ? `${s.slice(0, 397)}...${s.slice(-400)}` : s
    : (s: string) => (s.length > 300 ? s.slice(0, 297) + "..." : s);
  if (typeof error === "string" && error.trim()) return cap(error.trim());
  if (error && typeof error === "object") {
    const e = error as {
      name?: unknown;
      message?: unknown;
      error?: unknown;
      provider?: unknown;
      status_code?: unknown;
      code?: unknown;
      request_id?: unknown;
    };
    const msg = typeof e.message === "string" ? e.message.trim() : null;
    if (typeof e.provider === "string" && e.provider && msg) {
      const label =
        typeof e.error === "string" && e.error.trim() ? e.error.trim() : null;
      const details = [
        e.provider,
        typeof e.status_code === "number" ? String(e.status_code) : null,
        typeof e.code === "string" && e.code ? e.code : null,
      ]
        .filter(Boolean)
        .join(" · ");
      const requestId =
        typeof e.request_id === "string" && e.request_id
          ? ` [${e.request_id}]`
          : "";
      const head = label ? `${label}: ${msg}` : msg;
      return cap(`${head} (${details})${requestId}`);
    }
    const name = typeof e.name === "string" ? e.name.trim() : null;
    let inner: string | null = null;
    if (typeof e.error === "string" && e.error.trim()) {
      inner = e.error.trim();
    } else if (e.error && typeof e.error === "object") {
      try {
        inner = JSON.stringify(e.error);
      } catch {
        inner = null;
      }
    }
    const body = msg ?? inner;
    const combined = name && body ? `${name}: ${body}` : name ?? body ?? "";
    if (combined) return cap(combined);
  }
  return "Run failed.";
}

export function getHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as {
    status?: unknown;
    statusCode?: unknown;
    status_code?: unknown;
    response?: { status?: unknown };
  };
  const candidates = [
    value.status,
    value.statusCode,
    value.status_code,
    value.response?.status,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "number") return candidate;
    if (typeof candidate === "string" && /^\d{3}$/.test(candidate)) {
      return Number(candidate);
    }
  }
  return undefined;
}

/**
 * The thread id named by a history-style 404 (`Thread with ID <id> not
 * found`), or null when the error doesn't name one (run-path
 * `Thread or assistant not found.`). Lets the recovery path check the report
 * is about the thread that is still open — the SDK invokes the newest
 * `onError` for a history fetch even when that fetch belonged to a thread the
 * URL has since left (browser back/forward switches threads in place).
 */
export function missingThreadIdFromError(error: unknown): string | null {
  const match = /thread with id '?([0-9a-f-]{8,})'?/i.exec(
    formatStreamError(error)
  );
  return match ? match[1] : null;
}

export function isMissingThreadOrAssistantError(error: unknown): boolean {
  const message = formatStreamError(error).toLowerCase();
  const is404 = getHttpStatus(error) === 404 || /\bhttp\s*404\b/.test(message);
  if (!is404) return false;

  return (
    message.includes("thread or assistant not found") ||
    (message.includes("thread with id") && message.includes("not found")) ||
    (message.includes("assistant with id") && message.includes("not found"))
  );
}

/** Whether a run ended because another client stopped it, not by failing:
 *  from langgraph-api 0.18 the stream of a run stopped while it works ends
 *  with this error (before, the stream just ended). `useStream` gets the class as the error's name,
 *  `runs.wait` a plain error whose message starts with it. `UserRollback` is
 *  not one: the core can't roll a run back, so its server leaves that run
 *  running and the thread busy. */
export function isStoppedRunError(error: unknown): boolean {
  const { name, message } = (error ?? {}) as {
    name?: unknown;
    message?: unknown;
  };
  return (
    name === "UserInterrupt" ||
    (name === "Error" &&
      typeof message === "string" &&
      message.startsWith("UserInterrupt:"))
  );
}

/** The core's refusals of a run for a project it doesn't serve: one that
 *  isn't registered or whose folder is missing (`ProjectNotServedError`), and
 *  a new conversation on no known project's assistant (`NoProjectError`). */
const PROJECT_GONE = ["ProjectNotServedError", "NoProjectError"];

export type FolderRefusal =
  /** The run's project is no longer served: read the projects again. */
  | "projectGone"
  /** The thread is bound to another project or run folder than the run
   *  named (the core's `RunFolderMismatchError` itself). */
  | "mismatch";

/**
 * Why the core refused a run for its folder, or null for any other error. A
 * run error carries its exact class name: `useStream` gets an error with
 * that name, `runs.wait` a message starting with it.
 */
export function folderRefusal(error: unknown): FolderRefusal | null {
  const name = (error as { name?: unknown } | null)?.name;
  const message = formatStreamError(error);
  const named = (refusal: string) =>
    name === refusal || message.includes(refusal);
  if (PROJECT_GONE.some(named)) return "projectGone";
  if (named("RunFolderMismatchError")) return "mismatch";
  return null;
}

/** Any of the core's folder refusals (see `folderRefusal`). */
export function isRunFolderMismatchError(error: unknown): boolean {
  return folderRefusal(error) !== null;
}

/**
 * After a run 404 ("Thread or assistant not found."): whether the assistant,
 * not the thread, is what's missing. Only a 404 for the thread means it is
 * gone; any other failure to check keeps it.
 */
export async function assistantIsMissing(
  client: Client,
  threadId: string | null
): Promise<boolean> {
  if (!threadId) return true;
  try {
    await client.threads.get(threadId);
    return true;
  } catch (error) {
    return getHttpStatus(error) !== 404;
  }
}
