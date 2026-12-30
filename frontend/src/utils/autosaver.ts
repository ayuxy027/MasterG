/**
 * Debounced saving that skips unchanged payloads, never runs two saves at once
 * and can flush pending work before the screen moves to another document.
 */
export function createAutosaver<P>(
  save: (id: string, payload: P) => Promise<void>,
  delayMs: number
) {
  let pending: { id: string; payload: P } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const saved = new Map<string, string>();
  /** Saves asked for and not finished, and documents whose last save failed. */
  let running = 0;
  const failed = new Set<string>();

  const stopTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const enqueue = (id: string, payload: P, force: boolean): Promise<void> => {
    running++;
    const result = queue.then(async () => {
      const signature = JSON.stringify(payload);
      if (!force && saved.get(id) === signature) return;
      await save(id, payload);
      saved.set(id, signature);
    });
    queue = result
      .then(() => void failed.delete(id), () => void failed.add(id))
      .finally(() => running--);
    return result;
  };

  /** Send pending work now. Resolves once every queued save has finished. */
  const flush = (): Promise<unknown> => {
    stopTimer();
    if (pending) {
      const { id, payload } = pending;
      pending = null;
      enqueue(id, payload, false).catch((error) => console.error("Auto-save failed:", error));
    }
    return queue;
  };

  const cancel = () => {
    stopTimer();
    pending = null;
    failed.clear();
  };

  return {
    flush,
    cancel,
    /** Would closing the page now lose something? */
    unsaved: () =>
      running > 0 ||
      failed.size > 0 ||
      (pending !== null && saved.get(pending.id) !== JSON.stringify(pending.payload)),
    /** `hold` keeps the work for a later flush without starting the timer. */
    schedule(id: string, payload: P, { hold = false } = {}) {
      if (pending && pending.id !== id) flush();
      stopTimer();
      pending = { id, payload };
      if (!hold) timer = setTimeout(flush, delayMs);
    },
    /** Explicit save: always sent, after anything already in flight. */
    saveNow(id: string, payload: P): Promise<void> {
      if (pending?.id === id) {
        stopTimer();
        pending = null;
      }
      return enqueue(id, payload, true);
    },
    /** Record what the server already holds, e.g. straight after loading. */
    markSaved(id: string, payload: P) {
      saved.set(id, JSON.stringify(payload));
    },
  };
}
