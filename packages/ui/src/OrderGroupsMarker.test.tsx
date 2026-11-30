import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrderGroupsBand, OrderGroupsMarker } from './OrderGroupsMarker';
import { orderGroupChips } from './order-groups-model';

describe('OrderGroupsBand', () => {
  it('shows a chip for each shard with its state and an aria-label listing the three', () => {
    const html = renderToStaticMarkup(
      <OrderGroupsBand chips={orderGroupChips({ shards: [{ exchangeIndex: 0, state: 'tripped' }, { exchangeIndex: 2, state: 'live' }, { exchangeIndex: 3, state: 'none' }] })} />,
    );
    expect(html).toContain('data-testid="order-groups"');
    expect(html).toContain('aria-label="Order groups: shard 0 tripped, shard 2 live, shard 3 none"');
    expect(html).toMatch(/data-testid="order-group-0" data-state="tripped"[^>]*>G0</);
    expect(html).toMatch(/data-testid="order-group-2" data-state="live"[^>]*>G2</);
    expect(html).toMatch(/data-testid="order-group-3" data-state="none"[^>]*>G3</);
  });
});

describe('OrderGroupsMarker', () => {
  it('shows nothing when the bridge has no usable order-group status', () => {
    for (const api of [undefined, null, {}, { state: async () => null }]) expect(renderToStaticMarkup(<OrderGroupsMarker api={api} />)).toBe('');
  });

  it('shows the three chips as not known yet on the first paint of a usable one', () => {
    const html = renderToStaticMarkup(<OrderGroupsMarker api={{ state: async () => null, onState: () => () => undefined }} />);
    expect(html.match(/data-state="unknown"/g)).toHaveLength(3);
  });
});
