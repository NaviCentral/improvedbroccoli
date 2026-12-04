/**
 * The fake core's page-phase side (wave A): the workspace (`workspace-load`, `workspace-save`), each instrument's drawings (`drawings-load`,
 * `drawings-save`), the owner's fills in a market (`fills`) and the candles (`candles`, which the fake core did not answer before). Not money
 * path, never shipped, synthetic data only. The answers follow the real channel's (packages/core/src/data-channel.ts `runWorkspace`,
 * `runDrawings`, `runFills` and the `candles` case).
 *
 * - **The workspace:** in memory, null until a save (`saved` shows it; a test may set `saved` and `notice`, as a file the real store read).
 *   What a save holds is what `parseUiMessage` handed over, so a repeated event is already dropped, as in the real store.
 * - **The drawings** (decision 57, 177a): in memory, each instrument's drawings and alerts as a save left them (`drawings`, `alerts`
 *   show them); an empty list drops the instrument's, as the real store does. A test may set `drawingsNotice` (a damaged or missing file in the real store): every load
 *   carries it, and a save clears it, as the real store's does.
 * - **The fills:** `setFills(ticker, fills)`; a request is answered with those at or after `fromTs`, oldest first, at most
 *   `MAX_OWNER_FILLS`, as the ledger's read is. A market with none set has none.
 * - **The candles:** `setCandles(ticker, periodMinutes, bars)` answers a market and period with the bars set whose `time` is in
 *   [fromTs, toTs); with none set, synthetic bars for every slot of the range, deterministic from the ticker and the slot (so two requests with different
 *   `fromTs` give the same bar for the same slot; every sixth slot quiet: no trade, only `previous`, as a quiet bar from Kalshi). A range of more than 50,000 bars is refused in the real words.
 */
import { MAX_OWNER_FILLS, type Bar, type CoreToUi, type Drawing, type DrawingAlert, type OwnerFill, type Period, type UiToCore, type Workspace } from '@improvedbroccoli/protocol';

/** data-channel.ts `MAX_BARS_PER_REQUEST_FROM_UI`. */
const MAX_BARS = 50_000;
const QUIET_EVERY = 6;

export interface FakePageDataOptions {
  push(message: CoreToUi): void;
}

export class FakePageData {
  /** The workspace a save kept, or null. */
  saved: Workspace | null = null;
  /** The notice a load carries (a damaged file in the real store); a test sets it, a save clears it as the real store's does. */
  notice: 'restored-from-backup' | 'started-empty' | undefined;
  /** When set, the next workspace request is answered `error` with these words, and this is cleared. */
  failWorkspaceNext: string | null = null;
  /** Each instrument's drawings and alerts, by ticker, as the saves left them. */
  readonly drawings = new Map<string, Drawing[]>();
  readonly alerts = new Map<string, DrawingAlert[]>();
  /** The notice a drawings load carries; a save clears it. */
  drawingsNotice: 'restored-from-backup' | 'started-empty' | undefined;
  /** When set, the next `candles` request is answered `error` with these words (the real core's, e.g. 'Kalshi returned an error (500)'), and this is cleared. */
  failCandlesNext: string | null = null;
  /**
   * While set, every `candles` request is answered `error` with these words, until a test sets it back to null. The page's development
   * build mounts each component twice (React's StrictMode), so the first read can be cancelled and asked again: a refusal meant to show
   * must last for both.
   */
  failCandles: string | null = null;

  private readonly o: FakePageDataOptions;
  private readonly fills = new Map<string, OwnerFill[]>();
  private readonly candles = new Map<string, Bar[]>();

  constructor(o: FakePageDataOptions) {
    this.o = o;
  }

  /** The owner's fills in a market, as the ledger would hold them. */
  setFills(ticker: string, fills: OwnerFill[]): void {
    this.fills.set(ticker, fills.map((f) => ({ ...f })));
  }

  /** The bars a market's period answers with (instead of the synthetic ones). */
  setCandles(ticker: string, periodMinutes: Period, bars: Bar[]): void {
    this.candles.set(`${ticker}|${periodMinutes}`, bars.map((b) => ({ ...b })));
  }

  /** The requests this side answers. True when it handled `m` (the answer was pushed). */
  handle(m: UiToCore): boolean {
    switch (m.type) {
      case 'workspace-load':
      case 'workspace-save': {
        if (this.failWorkspaceNext !== null) {
          const message = this.failWorkspaceNext;
          this.failWorkspaceNext = null;
          this.o.push({ type: 'error', id: m.id, message });
          return true;
        }
        if (m.type === 'workspace-load') {
          this.o.push({ type: 'workspace', id: m.id, workspace: this.saved ? structuredClone(this.saved) : null, ...(this.notice ? { notice: this.notice } : {}) });
        } else {
          this.saved = structuredClone(m.workspace);
          this.notice = undefined;
          this.o.push({ type: 'workspace-saved', id: m.id });
        }
        return true;
      }
      case 'drawings-load':
        this.o.push({ type: 'drawings', id: m.id, ticker: m.ticker, drawings: structuredClone(this.drawings.get(m.ticker) ?? []), alerts: structuredClone(this.alerts.get(m.ticker) ?? []), ...(this.drawingsNotice ? { notice: this.drawingsNotice } : {}) });
        return true;
      case 'drawings-save':
        if (m.drawings.length > 0) this.drawings.set(m.ticker, structuredClone(m.drawings));
        else this.drawings.delete(m.ticker);
        if (m.alerts.length > 0) this.alerts.set(m.ticker, structuredClone(m.alerts));
        else this.alerts.delete(m.ticker);
        this.drawingsNotice = undefined;
        this.o.push({ type: 'drawings-saved', id: m.id });
        return true;
      case 'fills': {
        const fills = (this.fills.get(m.ticker) ?? []).filter((f) => f.ts >= m.fromTs).sort((a, b) => a.ts - b.ts).slice(0, MAX_OWNER_FILLS);
        this.o.push({ type: 'fills-result', id: m.id, ticker: m.ticker, fills: fills.map((f) => ({ ...f })) });
        return true;
      }
      case 'candles': {
        if (this.failCandles !== null) {
          this.o.push({ type: 'error', id: m.id, message: this.failCandles });
          return true;
        }
        if (this.failCandlesNext !== null) {
          const message = this.failCandlesNext;
          this.failCandlesNext = null;
          this.o.push({ type: 'error', id: m.id, message });
          return true;
        }
        const step = m.periodMinutes * 60;
        if ((m.toTs - m.fromTs) / step > MAX_BARS) {
          this.o.push({ type: 'error', id: m.id, message: 'that range holds too many bars' });
          return true;
        }
        const set = this.candles.get(`${m.ticker}|${m.periodMinutes}`);
        const bars = set ? set.filter((b) => b.time >= m.fromTs && b.time < m.toTs).sort((a, b) => a.time - b.time) : synthetic(m.ticker, step, m.fromTs, m.toTs);
        this.o.push({ type: 'candles', id: m.id, ticker: m.ticker, periodMinutes: m.periodMinutes, bars });
        return true;
      }
      default:
        return false;
    }
  }
}

/** A small deterministic number from a text (the ticker), so a market's synthetic chart is the same every time. */
function seedOf(text: string): number {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

/** A deterministic number in [0, 1) from a seed and a slot (a hash, so a slot's bar never depends on which other slots were asked for). */
function noise(seed: number, slot: number, salt: number): number {
  let h = Math.imul(seed ^ Math.imul(slot | 0, 2654435761) ^ Math.imul(salt, 40503), 2246822519);
  h = Math.imul(h ^ (h >>> 15), 3266489917);
  h ^= h >>> 13;
  return (h >>> 0) / 2 ** 32;
}

/**
 * Bars for every slot in [fromTs, toTs): a price between $0.20 and $0.80 that is a function of the slot (`time / step`) and the ticker alone,
 * so two requests with different `fromTs` give the same bar for the same slot; slots whose number ends in 5 mod 6 are quiet (no trade,
 * `previous` only).
 */
function synthetic(ticker: string, step: number, fromTs: number, toTs: number): Bar[] {
  const out: Bar[] = [];
  const seed = seedOf(ticker);
  const phase = noise(seed, 0, 1) * 6.28;
  const level = (slot: number): number => Math.round(5000 + 1800 * Math.sin(slot / 17 + phase) + 500 * Math.sin(slot / 5.3 + phase * 2));
  for (let t = Math.ceil(fromTs / step) * step; t < toTs; t += step) {
    const slot = t / step;
    const none = { open: null, high: null, low: null, close: null };
    const open = level(slot);
    if (((slot % QUIET_EVERY) + QUIET_EVERY) % QUIET_EVERY === QUIET_EVERY - 1) {
      out.push({ time: t, open: null, high: null, low: null, close: null, previous: open, volume: 0, bid: none, ask: none, openInterest: 50_000 });
      continue;
    }
    const close = Math.min(8000, Math.max(2000, level(slot + 1) + Math.round((noise(seed, slot, 2) - 0.5) * 200)));
    const high = Math.min(9999, Math.max(open, close) + Math.round(noise(seed, slot, 3) * 100));
    const low = Math.max(1, Math.min(open, close) - Math.round(noise(seed, slot, 4) * 100));
    const side = (d: number) => ({ open: Math.max(1, open + d), high: Math.min(9999, high + d), low: Math.max(1, low + d), close: Math.max(1, close + d) });
    out.push({ time: t, open, high, low, close, previous: open, volume: 100 + Math.round(noise(seed, slot, 5) * 5000), bid: side(-100), ask: side(100), openInterest: 50_000 });
  }
  return out;
}
