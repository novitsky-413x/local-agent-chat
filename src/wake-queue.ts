// Bounded in-memory delivery queue. Once attempted, an event is never retried:
// the receiver may have accepted the request even if its response was lost.
export function createWakeQueue<T>(options: {
  now?: () => number;
  rateMs?: number;
  ready: () => boolean;
  send: (value: T) => Promise<void>;
  onDrop: (value: T) => void;
}) {
  const now = options.now ?? Date.now;
  const items: Array<{ value: T; expires: number }> = [];
  let running = false, closed = false, next = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function pump() {
    clearTimeout(timer);
    timer = undefined;
    if (closed) return;
    while (items.length && items[0]!.expires <= now()) options.onDrop(items.shift()!.value);
    if (running || !items.length) return;
    const ready = options.ready();
    const delay = Math.min(items[0]!.expires - now(), ready ? Math.max(0, next - now()) : Infinity);
    if (delay > 0) {
      timer = setTimeout(pump, delay);
      timer.unref();
      return;
    }
    if (!ready) return;
    const entry = items.shift()!;
    running = true;
    next = now() + (options.rateMs ?? 15000);
    void options.send(entry.value).finally(() => { running = false; pump(); });
  }
  return {
    add(value: T) {
      if (closed) return;
      if (items.length >= 32) options.onDrop(value);
      else items.push({ value, expires: now() + 300000 });
      pump();
    },
    pump,
    size: () => items.length,
    stop() { closed = true; clearTimeout(timer); items.length = 0; },
  };
}
