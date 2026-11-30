/**
 * The contracts the owner holds per event (Kenning's decision 63, point 5), for the favorites and the series panel. The account's positions are
 * the owner's data: they stay on the page and are never logged. Each held market's event comes from the core's catalog only
 * (`market-rows`): nothing here reads Kalshi.
 */
import { useEffect, useMemo, useState } from 'react';
import { MAX_ROW_TICKERS, type AccountPosition, type AccountView } from '@improvedbroccoli/protocol';
import { liveClient } from '../channel';
import { sharedAccountClient } from '../shell/shared-account';
import type { Held } from './sort-lists';

/** The contracts held per event, from the account's positions and each market's event (pure). A position whose market's event isn't known yet is left out. Positions are in hundredths of a contract: summed as integers, divided once. */
export function heldByEvent(positions: readonly AccountPosition[] | null, eventOf: ReadonlyMap<string, string>): Map<string, Held> {
  const sums = new Map<string, { yes: number; no: number }>();
  for (const p of positions ?? []) {
    if (p.position === 0) continue;
    const event = eventOf.get(p.ticker);
    if (!event) continue;
    const h = sums.get(event) ?? { yes: 0, no: 0 };
    if (p.position > 0) h.yes += p.position;
    else h.no += -p.position;
    sums.set(event, h);
  }
  const out = new Map<string, Held>();
  for (const [event, h] of sums) out.set(event, { yes: h.yes / 100, no: h.no / 100 });
  return out;
}

/** A ticker the catalog didn't return (or whose request failed) isn't asked about again for this long. */
export const RETRY_MS = 60_000;

/** Each held market's event, kept for the page's life. */
const eventOfMarket = new Map<string, string>();
/** When each ticker was last asked about. */
const askedAt = new Map<string, number>();
/** The held markets the page wants events for now. */
const wanted = new Set<string>();
const listeners = new Set<() => void>();
let running = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function due(t: string, now: number): boolean {
  if (eventOfMarket.has(t)) return false;
  const at = askedAt.get(t);
  return at === undefined || now - at >= RETRY_MS;
}

/** Asks the catalog for the wanted tickers not yet known, one chunk at a time; a later pass for any that stay unknown. */
async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const now = Date.now();
      const chunk = [...wanted].filter((t) => due(t, now)).slice(0, MAX_ROW_TICKERS);
      if (chunk.length === 0) break;
      for (const t of chunk) askedAt.set(t, now);
      try {
        const { rows } = await liveClient.request({ type: 'market-rows', tickers: chunk }, 'market-rows-result');
        let found = false;
        for (const r of rows) {
          if (!r.eventTicker) continue;
          eventOfMarket.set(r.ticker, r.eventTicker);
          found = true;
        }
        if (found) for (const l of [...listeners]) l();
      } catch {
        // asked again after RETRY_MS
      }
    }
  } finally {
    running = false;
  }
  if (retryTimer === null && [...wanted].some((t) => !eventOfMarket.has(t))) {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void drain();
    }, RETRY_MS);
  }
}

function signature(positions: readonly AccountPosition[]): string {
  return positions.map((p) => `${p.ticker}:${p.position}`).join('|');
}

/** The newest positions from the shared account subscription (null until one arrives, and again while the account is unavailable). The same array while the tickers and sizes are the same. */
function usePositions(): readonly AccountPosition[] | null {
  const [positions, setPositions] = useState<readonly AccountPosition[] | null>(null);
  useEffect(
    () =>
      sharedAccountClient.state((e) => {
        if (e.kind === 'state') {
          const next = (e.state as AccountView).positions;
          setPositions((prev) => (prev !== null && next !== null && signature(prev) === signature(next) ? prev : next));
        } else setPositions(null);
      }),
    [],
  );
  return positions;
}

/** The page's hook: the contracts held per event; the same Map object while nothing changed. */
export function useHeldByEvent(): ReadonlyMap<string, Held> {
  const positions = usePositions();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const l = () => setVersion((v) => v + 1);
    listeners.add(l);
    return () => {
      listeners.delete(l);
      if (listeners.size === 0) wanted.clear();
    };
  }, []);
  useEffect(() => {
    wanted.clear();
    for (const p of positions ?? []) if (p.position !== 0) wanted.add(p.ticker);
    void drain();
  }, [positions]);
  // `version` says the lookups changed; `positions` that the account did.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => heldByEvent(positions, eventOfMarket), [positions, version]);
}
