/** A browser set to block site data throws on any use of localStorage. Keep it in memory instead. */
export function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, String(value)),
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
  };
}

export function ensureStorage(target: object): void {
  try {
    (target as { localStorage: Storage }).localStorage.getItem("probe");
  } catch {
    Object.defineProperty(target, "localStorage", { configurable: true, value: memoryStorage() });
  }
}

if (typeof window !== "undefined") ensureStorage(window);
