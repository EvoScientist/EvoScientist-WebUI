// A hand-rolled replacement for `useStream` from `@langchain/langgraph-sdk/react`.
//
// Tests install a MockStreamStore in beforeEach, then drive it via imperative
// controls (setInterrupt, setMessages, setLoading, ...). The mock hook body
// reads from the store via `useSyncExternalStore`, so React re-renders any
// component that consumed the returned stream whenever the test pushes new
// state. Submit/stop calls made by useChat are recorded on the store and
// available for assertion via getSubmitCalls / getStopCalls.
//
// Boilerplate at the top of each test file (must be at module top-level so
// vitest hoisting works correctly):
//
//   vi.mock("@langchain/langgraph-sdk/react", async (importOriginal) => {
//     const actual = await importOriginal<any>();
//     return { ...actual, useStream: useMockStreamHook };
//   });

import { useSyncExternalStore } from "react";
import type { Message } from "@langchain/langgraph-sdk";

interface MockStreamSnapshot<S> {
  values: S;
  messages: Message[];
  isLoading: boolean;
  isThreadLoading: boolean;
  interrupt: unknown | undefined;
  error: unknown;
  subagents: ReadonlyMap<string, { messages: unknown[] }>;
  /** Checkpoints, oldest first, as the SDK orders them. */
  history: Array<{ metadata?: Record<string, unknown> }>;
  /** Stream metadata by message id, as the SDK keeps it for streamed chunks. */
  messagesMetadata: Record<string, Record<string, unknown>>;
}

export interface SubmitCall {
  values: unknown;
  options: unknown;
}

function defaultSnapshot<S>(): MockStreamSnapshot<S> {
  return {
    values: {} as S,
    messages: [],
    isLoading: false,
    isThreadLoading: false,
    interrupt: undefined,
    error: undefined,
    subagents: new Map(),
    history: [],
    messagesMetadata: {},
  };
}

export class MockStreamStore<
  S extends Record<string, unknown> = Record<string, unknown>
> {
  private snap: MockStreamSnapshot<S> = defaultSnapshot<S>();
  private listeners = new Set<() => void>();
  private submitCalls: SubmitCall[] = [];
  private stopCallCount = 0;
  private lastOptions: Record<string, unknown> | null = null;

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  };

  getSnapshot = (): MockStreamSnapshot<S> => this.snap;

  captureOptions(options: Record<string, unknown>): void {
    this.lastOptions = options;
  }

  private update(patch: Partial<MockStreamSnapshot<S>>): void {
    this.snap = { ...this.snap, ...patch };
    this.notify();
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }

  setValues(values: Partial<S>): void {
    this.update({
      values: { ...(this.snap.values as object), ...values } as S,
    });
  }

  setMessages(messages: Message[]): void {
    this.update({ messages });
  }

  setInterrupt(interrupt: unknown): void {
    this.update({ interrupt });
  }

  setLoading(isLoading: boolean): void {
    this.update({ isLoading });
  }

  setHistory(history: Array<{ metadata?: Record<string, unknown> }>): void {
    this.update({ history });
  }

  setMessagesMetadata(
    messagesMetadata: Record<string, Record<string, unknown>>
  ): void {
    this.update({ messagesMetadata });
  }

  setThreadLoading(isThreadLoading: boolean): void {
    this.update({ isThreadLoading });
  }

  setError(error: unknown): void {
    this.update({ error });
  }

  setSubagents(subagents: ReadonlyMap<string, { messages: unknown[] }>): void {
    this.update({ subagents });
  }

  // Fire the callbacks that useChat registered via useStream(options).
  emitUpdateEvent(data: unknown, namespace: string[] = []): void {
    const cb = this.lastOptions?.onUpdateEvent as
      | ((d: unknown, o: { namespace: string[] }) => void)
      | undefined;
    cb?.(data, { namespace });
  }

  // Fire useChat's onCustomEvent the way the SDK does: with the event's
  // namespace and a `mutate` that reads and patches the live stream values
  // (`getMutateFn` in the SDK's ui/manager.js merges the patch over them).
  emitCustomEvent(data: unknown, namespace: string[] = []): void {
    const cb = this.lastOptions?.onCustomEvent as
      | ((
          d: unknown,
          o: { namespace: string[]; mutate: (update: unknown) => void }
        ) => void)
      | undefined;
    cb?.(data, { namespace, mutate: this.mutate });
  }

  private mutate = (update: unknown): void => {
    const prev = {
      ...(this.snap.values as object),
      messages: this.snap.messages,
    } as Record<string, unknown>;
    const next =
      typeof update === "function"
        ? (update as (p: Record<string, unknown>) => Record<string, unknown>)(
            prev
          )
        : (update as Record<string, unknown>);
    const { messages, ...values } = { ...prev, ...next };
    this.update({
      values: values as unknown as S,
      messages: messages as Message[],
    });
  };

  emitError(error: unknown): void {
    const cb = this.lastOptions?.onError as ((e: unknown) => void) | undefined;
    cb?.(error);
  }

  /** The backend made a submitted run (the SDK reports no joined one). */
  emitCreated(run = { run_id: "run-1", thread_id: "t-1" }): void {
    const cb = this.lastOptions?.onCreated as
      | ((r: { run_id: string; thread_id: string }) => void)
      | undefined;
    cb?.(run);
  }

  emitFinish(): void {
    const cb = this.lastOptions?.onFinish as (() => void) | undefined;
    cb?.();
  }

  submit = async (values: unknown, options?: unknown): Promise<void> => {
    this.submitCalls.push({ values, options });
    this.submitOptions = this.lastOptions;
  };

  // The SDK runs a submitted run's callbacks from the options of the render
  // that submitted (`callbacks: {...options}` in stream.lgp.js), not from
  // the latest render.
  private submitOptions: Record<string, unknown> | null = null;

  emitCustomEventFromSubmit(data: unknown, namespace: string[] = []): void {
    const cb = this.submitOptions?.onCustomEvent as
      | ((
          d: unknown,
          o: { namespace: string[]; mutate: (update: unknown) => void }
        ) => void)
      | undefined;
    cb?.(data, { namespace, mutate: this.mutate });
  }

  stop = async (): Promise<void> => {
    this.stopCallCount += 1;
  };

  getSubmitCalls(): SubmitCall[] {
    return [...this.submitCalls];
  }

  getStopCallCount(): number {
    return this.stopCallCount;
  }

  getOptions(): Record<string, unknown> | null {
    return this.lastOptions;
  }
}

let activeStore: MockStreamStore | null = null;

export function installMockStreamStore(store: MockStreamStore): void {
  activeStore = store;
}

export function clearMockStreamStore(): void {
  activeStore = null;
}

// The SDK's normalizeInterruptForClient creates a new object when an interrupt
// has a value; mirror that so identity-keyed effects are exercised.
export function freshInterruptIdentity(i: unknown): unknown {
  if (Array.isArray(i)) {
    return i.map((x) =>
      x && typeof x === "object" ? { ...(x as object) } : x
    );
  }
  return i && typeof i === "object" ? { ...(i as object) } : i;
}

/**
 * The hook body that `vi.mock` swaps in for the SDK's `useStream`. Dispatches
 * to whatever store the current test installed via `installMockStreamStore`.
 */
export function useMockStreamHook(options: Record<string, unknown>) {
  if (!activeStore) {
    throw new Error(
      "useMockStreamHook called before installMockStreamStore(). " +
        "Call installMockStreamStore(new MockStreamStore()) in beforeEach()."
    );
  }
  const store = activeStore;
  store.captureOptions(options);
  const snap = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  );
  return {
    values: snap.values,
    messages: snap.messages,
    isLoading: snap.isLoading,
    isThreadLoading: snap.isThreadLoading,
    interrupt: freshInterruptIdentity(snap.interrupt),
    error: snap.error,
    subagents: snap.subagents,
    submit: store.submit,
    stop: store.stop,
    // Fill-in stubs for UseStream fields useChat doesn't consume.
    branch: "main",
    setBranch: () => {},
    history: snap.history,
    experimental_branchTree: { items: [] },
    // Metadata-driven rendering (e.g. per-message branch info in
    // ChatMessage) is OUT OF SCOPE for this harness — callers get
    // `undefined` and any consumer that gates behavior on metadata
    // has to be tested elsewhere. If a scenario needs to distinguish
    // messages by first-seen-thread-state, expose a store hook and
    // seed it explicitly instead of relying on the mock's silence.
    getMessagesMetadata: (message: Message) => {
      const streamMetadata = message.id
        ? store.getSnapshot().messagesMetadata[message.id]
        : undefined;
      return streamMetadata ? { streamMetadata } : undefined;
    },
    joinStream: async () => {},
    client: options?.client ?? {},
    assistantId: (options?.assistantId as string | undefined) ?? "",
  };
}
