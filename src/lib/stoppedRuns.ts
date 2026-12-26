// The runs stopped in this browser. One that has just paused on an approval is
// over for the server, which lists the approval as pending until the page has
// closed it. A page that is gone before that leaves it behind, and once the
// chat is opened again, auto-approve would run what was stopped.

const STORAGE_KEY = "evoscientist-stopped-runs";
/** Nothing else takes a run off the list. */
const MAX_RUNS = 1000;

/** A run, known by its id and by what it was sent. */
export interface RunRef {
  /** Unknown until the server has named the run. A terminal's turn has none: it
   *  goes by the time of its state. */
  id?: string;
  /** The id of a message, a goal, or the approval that an answer is for. */
  sent?: string;
}

export function stoppedRuns(): RunRef[] {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

export function noteStoppedRuns(runs: RunRef[]): void {
  const latest = [...runs, ...stoppedRuns()].slice(0, MAX_RUNS);
  try {
    // Of a run, only the ids: the page also has its text.
    localStorage.setItem(STORAGE_KEY, JSON.stringify(latest, ["id", "sent"]));
  } catch {
    // Only the page that stopped them knows, then.
  }
}
