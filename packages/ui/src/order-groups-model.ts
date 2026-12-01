import type { OrderGroupShardState, OrderGroupStatus, OrderGroupStatusApi } from '@improvedbroccoli/protocol';
import { followMain, type FocusSubscription, type MainFollower } from './follow-main';

/** The chip's look: green for a live group, red for a tripped one, amber while it is checked, grey for none (display only: main holds the status). */
export type OrderGroupTone = 'ok' | 'bad' | 'wait' | 'off';

export interface OrderGroupChip {
  /** `G0`, `G2` or `G3`. */
  label: string;
  shard: number;
  state: OrderGroupShardState | 'unknown';
  tone: OrderGroupTone;
  title: string;
}

/** The shards improvedbroccoli keeps an order group on, in the order the chips show them (Kenning's decisions 6, 18 and 39). */
export const ORDER_GROUP_SHARDS = [0, 2, 3] as const;

const TONE: Record<OrderGroupShardState, OrderGroupTone> = { live: 'ok', tripped: 'bad', checking: 'wait', none: 'off' };
const WORDS: Record<OrderGroupShardState, string> = {
  live: 'live',
  tripped: 'tripped (it runs the kill switch’s press, which resets it)',
  checking: 'being checked after the start',
  none: 'none yet',
};

/** One chip per shard 0, 2 and 3. A shard the status doesn't list, or no status at all (no core yet), is amber and "not known yet". */
export function orderGroupChips(status: OrderGroupStatus | null): OrderGroupChip[] {
  const shards = status !== null && Array.isArray(status.shards) ? status.shards : [];
  return ORDER_GROUP_SHARDS.map((shard) => {
    const state = shards.find((s) => s?.exchangeIndex === shard)?.state;
    const known = state !== undefined && Object.hasOwn(TONE, state);
    return {
      label: `G${shard}`,
      shard,
      state: known ? state : 'unknown',
      tone: known ? TONE[state] : 'wait',
      title: `Order group on shard ${shard}: ${known ? WORDS[state] : 'not known yet'}`,
    };
  });
}

/** The order-group status from the bridge if it has both functions, else undefined: the page then shows nothing. */
export function usableOrderGroups(candidate: unknown): OrderGroupStatusApi | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined;
  const k = candidate as Record<string, unknown>;
  for (const name of ['state', 'onState']) {
    if (typeof k[name] !== 'function') return undefined;
  }
  return candidate as OrderGroupStatusApi;
}

/** A status the page can use: an object with a list of shards. Anything else is read again. */
function isStatus(s: unknown): s is OrderGroupStatus {
  return typeof s === 'object' && s !== null && Array.isArray((s as { shards?: unknown }).shards);
}

/**
 * Follows the order-group status from main, as `followPause` follows the pause (both through `followMain`): a change that arrives while
 * a read is out wins, a null or malformed read is retried after 1 s, doubling to 30 s, and a read also happens on every focus. A null that
 * main pushes is passed on (the chips then show "not known yet") and read again.
 */
export function followOrderGroups(api: OrderGroupStatusApi, apply: (status: OrderGroupStatus | null) => void, subscribeFocus?: FocusSubscription): MainFollower {
  return followMain<OrderGroupStatus | null>(api, apply, { isKnown: isStatus, accepts: isStatus, firstMs: 1000, capMs: 30000 }, subscribeFocus);
}
