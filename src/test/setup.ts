// Vitest global setup for the test suite.
//
// Registered via `test.setupFiles` in vitest.config.ts so it runs before
// every test file. Adds React Testing Library's `cleanup()` after each test
// — without this, DOM from prior renders accumulates in `document.body`
// and `screen` queries return duplicate matches ("Multiple elements found").
// Vitest doesn't wire RTL's auto-cleanup by default the way Jest does.

import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";
import { join } from "path";
import { tmpdir } from "os";

// Server code reads EvoScientist's config.yaml (src/lib/server/coreConfig.ts);
// point it at a folder that does not exist, so no test reads the developer's
// real configuration. Tests that need a file stub XDG_CONFIG_HOME themselves.
process.env.XDG_CONFIG_HOME = join(
  tmpdir(),
  "evoscientist-webui-tests-no-config"
);
// The running backend's record lives in the data folder's server home, and an
// older core's under the home folder (~/.config/evoscientist), whatever
// XDG_CONFIG_HOME says: clear the data folder and move home too.
delete process.env.EVOSCIENTIST_DATA_DIR;
process.env.HOME = join(tmpdir(), "evoscientist-webui-tests-no-home");
process.env.USERPROFILE = process.env.HOME;

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => {
      store.clear();
    },
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(String(key), String(value));
    },
  };
}

if (
  typeof window !== "undefined" &&
  typeof globalThis.localStorage?.clear !== "function"
) {
  Object.defineProperty(globalThis, "localStorage", {
    value: createMemoryStorage(),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    value: createMemoryStorage(),
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  cleanup();
  // No test sees what an earlier one stored: a run that it stopped, say.
  if (typeof window !== "undefined") localStorage.clear();
});
