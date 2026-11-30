/**
 * Main's holder of the order groups' status (Kenning's decision 62) and the IPC handler behind `window.improvedbroccoli.orderGroups`, with Electron's parts
 * passed in, so both are tested in Node (`main.ts` wires the real ones). The core says each shard's group state (`{ type:
 * 'order-group-status', status }`); main keeps the latest, tells its listeners at every change (main sends it to the main window on
 * `ORDER_GROUP_BROADCAST_CHANNEL`), and answers it on `ORDER_GROUP_STATE_CHANNEL`. The page can only read it. Display only. The handler
 * checks its sender first; an untrusted sender, a holder that isn't built yet, or an unexpected throw answers `null`, and a throw logs one
 * fixed phrase, never the error's text. Arguments from the page are ignored.
 */
import type { OrderGroupShardState, OrderGroupStatus } from '@improvedbroccoli/protocol';

export const ORDER_GROUP_STATE_CHANNEL = 'improvedbroccoli:order-groups:state';
/** Main sends the status to the main window on this channel at every change. */
export const ORDER_GROUP_BROADCAST_CHANNEL = 'improvedbroccoli:order-groups-state';

export interface OrderGroupStatusHolder {
  /** The latest well-formed status; `null` until a core says one, and after `reset`. */
  status(): OrderGroupStatus | null;
  /** A core's message: only a well-formed status is kept, anything else is ignored with one fixed log line. Listeners are told only on a change. */
  set(status: unknown): void;
  /** The core exited: no status until the next one says. Tells listeners if there was one. */
  reset(): void;
  /** Every change; returns the way to stop listening. A listener that throws harms nothing. */
  onChange(listener: (status: OrderGroupStatus | null) => void): () => void;
}

const STATES: readonly OrderGroupShardState[] = ['checking', 'live', 'tripped', 'none'];
const INDEXES: readonly number[] = [0, 2, 3];

function safeLog(log: ((line: string) => void) | undefined, line: string): void {
  try {
    log?.(line);
  } catch {
    // a logger that throws must not change anything
  }
}

/** A fresh copy of the status if it is well formed (at most 3 shards, each index one of 0, 2, 3 and once, each state one of the four words), else null. */
function parse(value: unknown): OrderGroupStatus | null {
  if (typeof value !== 'object' || value === null) return null;
  const shards = (value as { shards?: unknown }).shards;
  if (!Array.isArray(shards) || shards.length > INDEXES.length) return null;
  const out: OrderGroupStatus['shards'] = [];
  for (const s of shards as unknown[]) {
    if (typeof s !== 'object' || s === null) return null;
    const { exchangeIndex, state } = s as { exchangeIndex?: unknown; state?: unknown };
    if (typeof exchangeIndex !== 'number' || !INDEXES.includes(exchangeIndex)) return null;
    if (typeof state !== 'string' || !STATES.includes(state as OrderGroupShardState)) return null;
    if (out.some((o) => o.exchangeIndex === exchangeIndex)) return null;
    out.push({ exchangeIndex, state: state as OrderGroupShardState });
  }
  return { shards: out };
}

function same(a: OrderGroupStatus | null, b: OrderGroupStatus | null): boolean {
  if (a === null || b === null) return a === b;
  return a.shards.length === b.shards.length && a.shards.every((s, i) => s.exchangeIndex === b.shards[i]!.exchangeIndex && s.state === b.shards[i]!.state);
}

export function createOrderGroupStatus(o: { log?: (line: string) => void } = {}): OrderGroupStatusHolder {
  let current: OrderGroupStatus | null = null;
  const listeners = new Set<(status: OrderGroupStatus | null) => void>();

  const change = (next: OrderGroupStatus | null): void => {
    if (same(next, current)) return;
    current = next;
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        safeLog(o.log, 'an order group status listener failed');
      }
    }
  };

  return {
    status: () => (current ? { shards: current.shards.map((s) => ({ ...s })) } : null),
    set(status) {
      const parsed = parse(status);
      if (!parsed) {
        safeLog(o.log, 'an order group status was not well formed and was ignored');
        return;
      }
      change(parsed);
    },
    reset: () => change(null),
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface OrderGroupHandlerDeps<E> {
  /** `ipcMain.handle`. */
  handle: (channel: string, listener: (event: E, ...args: unknown[]) => unknown) => void;
  /** The sender check (see `isTrustedMainEvent` in `url-guard.ts`). */
  isTrusted: (event: E) => boolean;
  /** The holder, or undefined until it is built. */
  holder: () => OrderGroupStatusHolder | undefined;
  /** One fixed line per unexpected failure (never the error's text). */
  log?: (line: string) => void;
}

/** Registers the one handler behind `window.improvedbroccoli.orderGroups`. */
export function registerOrderGroupHandlers<E>({ handle, isTrusted, holder, log }: OrderGroupHandlerDeps<E>): void {
  handle(ORDER_GROUP_STATE_CHANNEL, (e): OrderGroupStatus | null => {
    try {
      if (!isTrusted(e)) return null;
      const h = holder();
      if (!h) return null;
      return h.status();
    } catch {
      safeLog(log, `${ORDER_GROUP_STATE_CHANNEL} failed unexpectedly`);
      return null;
    }
  });
}
