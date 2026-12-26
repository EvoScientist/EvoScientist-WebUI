// A stand-in for the `@langchain/langgraph-sdk` Client, with the methods that
// useChat calls. Everything else on the real Client is left off — a test that
// hits an unmocked method will throw with an obvious error rather than silently
// drift.

import { vi } from "vitest";
import type { Message } from "@langchain/langgraph-sdk";

export interface MockThreadState {
  /** The run that wrote it; none after an update by hand. */
  metadata?: { run_id?: string };
  created_at?: string;
  next?: unknown[];
  tasks?: Array<{ interrupts?: unknown[]; error?: unknown; result?: unknown }>;
  values?: { messages?: Message[]; [key: string]: unknown };
}

export interface MockThreadRecord {
  metadata?: Record<string, unknown>;
  /** Server-side thread status: "idle" | "busy" | "interrupted" | "error". */
  status?: string;
  values?: { messages?: Message[] };
}

export interface MockRun {
  run_id: string;
  status: string;
  updated_at?: string;
  /** What it was sent; null when it answers an approval. */
  kwargs?: { input: unknown };
}

export class MockClient {
  private records = new Map<string, MockThreadRecord>();
  private states = new Map<string, MockThreadState>();
  private runLists = new Map<string, MockRun[]>();

  setThreadRecord(id: string, record: MockThreadRecord): void {
    this.records.set(id, record);
  }

  setThreadState(id: string, state: MockThreadState): void {
    this.states.set(id, state);
  }

  /** The thread's runs, newest first. */
  setRuns(id: string, ...runs: MockRun[]): void {
    this.runLists.set(id, runs);
  }

  threads = {
    get: vi.fn(async (id: string): Promise<MockThreadRecord> => {
      return this.records.get(id) ?? {};
    }),
    getState: vi.fn(
      async (
        id: string,
        _checkpoint?: undefined,
        _options?: { signal?: AbortSignal }
      ): Promise<MockThreadState> => {
        return (
          this.states.get(id) ?? {
            next: [],
            tasks: [],
            values: { messages: [] },
          }
        );
      }
    ),
    updateState: vi.fn(
      async (_id: string, _options: { signal?: AbortSignal }) => {}
    ),
    patch: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
  };

  // useGoalSupport reads the main graph's input schema, else its state
  // schema; {} is a backend without /goal, which is what every other suite
  // expects.
  assistants = {
    getSchemas: vi.fn(async (id: string): Promise<unknown> => {
      void id;
      return {};
    }),
  };

  // useChat wraps stream and joinStream for useStream (src/lib/nestedRuns.ts);
  // the mocked useStream never calls them.
  runs = {
    stream: vi.fn(),
    joinStream: vi.fn(),
    list: vi.fn(
      async (
        id: string,
        { status, limit = 10 }: { status?: string; limit?: number } = {}
      ): Promise<MockRun[]> =>
        (this.runLists.get(id) ?? [])
          .filter((run) => !status || run.status === status)
          .slice(0, limit)
    ),
    get: vi.fn(async (id: string, run: string): Promise<MockRun> => {
      const found = this.runLists.get(id)?.find(({ run_id }) => run_id === run);
      if (!found) throw Object.assign(new Error("HTTP 404"), { status: 404 });
      return found;
    }),
    cancel: vi.fn(async (_thread: string, _run: string) => {}),
  };
}

let activeClient: MockClient | null = null;

export function installMockClient(c: MockClient): void {
  activeClient = c;
}

export function clearMockClient(): void {
  activeClient = null;
}

export function getActiveMockClient(): MockClient {
  if (!activeClient) {
    throw new Error(
      "getActiveMockClient() called before installMockClient(new MockClient()) in beforeEach()."
    );
  }
  return activeClient;
}
