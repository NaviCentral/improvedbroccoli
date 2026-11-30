/**
 * An opt-in measurement (docs/desktop.md, "Core supervision"): a 100 ms tick whose count and longest gap are reported
 * every 10 seconds. If Windows throttles the core (efficiency mode, EcoQoS) while improvedbroccoli sits behind other windows, the
 * count falls or the gap grows. Counts and timings only: no data of any kind.
 */
export interface HeartbeatOptions {
  report: (line: string) => void;
  tickMs?: number;
  reportMs?: number;
  /** Milliseconds, monotonic. Injectable for tests. */
  now?: () => number;
}

export function startHeartbeat(opts: HeartbeatOptions): () => void {
  const tickMs = opts.tickMs ?? 100;
  const reportMs = opts.reportMs ?? 10_000;
  const now = opts.now ?? (() => performance.now());
  let ticks = 0;
  let last = now();
  let maxGap = 0;
  let windowStart = last;
  const tick = setInterval(() => {
    const t = now();
    ticks += 1;
    maxGap = Math.max(maxGap, t - last);
    last = t;
  }, tickMs);
  const report = setInterval(() => {
    const t = now();
    const seconds = (t - windowStart) / 1000;
    opts.report(`heartbeat: ${ticks} ticks of ${tickMs} ms in ${seconds.toFixed(1)} s (expected about ${Math.round((t - windowStart) / tickMs)}), longest gap ${Math.round(maxGap)} ms`);
    ticks = 0;
    maxGap = 0;
    windowStart = t;
  }, reportMs);
  tick.unref?.();
  report.unref?.();
  return () => {
    clearInterval(tick);
    clearInterval(report);
  };
}
