import { useEffect, useState } from 'react';
import type { OrderGroupStatus } from '@improvedbroccoli/protocol';
import { followOrderGroups, orderGroupChips, usableOrderGroups, type OrderGroupChip, type OrderGroupTone } from './order-groups-model';
import { chipStyle } from './status-chip';
import { onWindowFocus } from './window-focus';

// The tone colours the other chips already use: the lock's green, the pause's red and amber, production orders' grey.
const TONE_STYLE: Record<OrderGroupTone, { background: string; color: string; border: string }> = {
  ok: { background: '#1f3a24', color: '#d6f2da', border: '#4caf50' },
  bad: { background: '#7a1f1f', color: '#ffe0e0', border: '#ff4d4d' },
  wait: { background: '#4d4220', color: '#ffe9a8', border: '#e8c766' },
  off: { background: '#3a3a3a', color: '#d8d8d8', border: '#777777' },
};

/** The chips themselves (chips in, markup out): one per shard, its state in a `data-state` attribute and its words in the title. */
export function OrderGroupsBand({ chips }: { chips: OrderGroupChip[] }) {
  const label = `Order groups: ${chips.map((c) => `shard ${c.shard} ${c.state === 'unknown' ? 'not known yet' : c.state}`).join(', ')}`;
  return (
    <div role="group" aria-label={label} data-testid="order-groups" style={{ display: 'inline-flex', gap: 4 }}>
      {chips.map((c) => (
        <span key={c.shard} data-testid={`order-group-${c.shard}`} data-state={c.state} title={c.title} style={chipStyle(TONE_STYLE[c.tone])}>
          {c.label}
        </span>
      ))}
    </div>
  );
}

/**
 * The order-group marker (Kenning's decision 62): G0, G2 and G3 in the status line, one chip for each shard's Kalshi order group, green when live, red
 * when tripped, amber while checked, grey for none. Nothing when the bridge has no usable order-group status. The page only shows it.
 */
export function OrderGroupsMarker({ api: candidate }: { api: unknown }) {
  const api = usableOrderGroups(candidate);
  const [status, setStatus] = useState<OrderGroupStatus | null>(null);
  useEffect(() => {
    if (!api) return undefined;
    const f = followOrderGroups(api, setStatus, onWindowFocus);
    return () => f.stop();
  }, [api]);
  return api ? <OrderGroupsBand chips={orderGroupChips(status)} /> : null;
}
