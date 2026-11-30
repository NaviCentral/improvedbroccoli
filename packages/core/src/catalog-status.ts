/**
 * What the status bar says about the catalog sync. A small state machine fed by the sync's own hooks (it begins, reports
 * progress, finishes or fails); it holds counts and times only, nothing from Kalshi.
 */
import type { SyncStatus } from '@improvedbroccoli/protocol';
import type { SyncKind } from './catalog-sync';

export class CatalogStatus {
  private status: SyncStatus = { state: 'waiting', kind: null, phase: null, markets: 0, syncedAt: null };

  constructor(private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

  get current(): SyncStatus {
    return { ...this.status };
  }

  /** How many markets the catalog held when improvedbroccoli started (from an earlier run), so the bar has a number before the first sync ends. */
  setMarkets(markets: number): void {
    this.status = { ...this.status, markets };
  }

  /** A sync begins. */
  started(kind: SyncKind): void {
    this.status = { ...this.status, state: 'syncing', kind, phase: 'series' };
  }

  /** A sync reports where it is. The counts are what it has written so far in this run, so they do not replace the catalog's size. */
  progress(kind: SyncKind, phase: string): void {
    this.status = { ...this.status, state: 'syncing', kind, phase };
  }

  /** A sync finished; `markets` is what the catalog holds now. */
  finished(markets: number): void {
    this.status = { state: 'idle', kind: null, phase: null, markets, syncedAt: this.now() };
  }

  /** A sync failed (another is scheduled). What was synced before stays in the catalog and is still used. */
  failed(): void {
    this.status = { ...this.status, state: 'failed', kind: null, phase: null };
  }
}
