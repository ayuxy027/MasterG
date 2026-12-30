/**
 * Collect values and hand them to `apply` at most once per animation frame, so
 * a token stream causes one render per frame instead of one per token.
 */
export function createFrameBatcher<T>(apply: (items: T[]) => void) {
  let items: T[] = [];
  let frame: number | null = null;

  const cancel = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    items = [];
  };

  const flush = () => {
    const pending = items;
    cancel();
    if (pending.length > 0) apply(pending);
  };

  const push = (item: T) => {
    items.push(item);
    frame ??= requestAnimationFrame(flush);
  };

  return { push, flush, cancel };
}
