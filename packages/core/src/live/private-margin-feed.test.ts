import { generateKeyPairSync, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import type WebSocket from 'ws';
import { createMarginPrivateFeed, MARGIN_FEED_URL, MARGIN_SIGNED_PATH } from './private-margin-feed';
import { parseMarginPrivateMessage, type MarginFill, type MarginOrderUpdate } from './private-margin-messages';
import type { PrivateGroupUpdate } from './private-messages';
import type { WsFactory } from './ws-factory';

const KEY_ID = '11111111-2222-3333-4444-555555555552';
const pair = generateKeyPairSync('ed25519');
const key = { signer: loadSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: KEY_ID };

const fill = (o: Record<string, unknown> = {}) => ({
  type: 'fill',
  sid: 1,
  msg: {
    trade_id: 't-1',
    order_id: 'o-1',
    client_order_id: 'c-1',
    market_ticker: 'KXBTCPERP',
    is_taker: true,
    side: 'ask',
    ts_ms: 1_800_000_000_123,
    price: '5.9643',
    count: '25.00',
    fee_cost: '0.000180',
    post_position: '-25.00',
    subaccount: 64,
    subaccount_type: 'isolated',
    order_source: 'system',
    user_id: 'u-SECRET',
    ...o,
  },
});
const order = (o: Record<string, unknown> = {}) => ({
  type: 'user_order',
  sid: 2,
  msg: {
    order_id: 'o-1',
    user_id: 'u-SECRET',
    client_order_id: 'c-1',
    ticker: 'KXETHPERP',
    side: 'bid',
    price: '2.5',
    fill_count: '0.00',
    remaining_count: '3.00',
    order_group_id: 'g-1',
    created_ts_ms: null,
    last_updated_ts_ms: 1_800_000_000_000,
    last_update_reason: 'SettlementBoundsCancel',
    order_source: 'user',
    ...o,
  },
});
const parse = (frame: unknown) => parseMarginPrivateMessage(JSON.stringify(frame));

describe("the margin feed's messages", () => {
  it('reads a fill exactly: a book side, dollars at $0.000001, counts at 0.01, a short position below 0, and never the user id', () => {
    const m = parse(fill());
    expect(m).toEqual({
      kind: 'fill',
      sid: 1,
      fill: {
        tradeId: 't-1',
        orderId: 'o-1',
        clientOrderId: 'c-1',
        ticker: 'KXBTCPERP',
        isTaker: true,
        side: 'ask',
        tsMs: 1_800_000_000_123,
        price: 5_964_300,
        count: 2500,
        feeCost: 180,
        postPosition: -2500,
        subaccount: 64,
        subaccountType: 'isolated',
        orderSource: 'system',
      } satisfies MarginFill,
    });
    expect(JSON.stringify(m)).not.toContain('SECRET');
  });

  it('reads an order update, a null creation time and a reason Kalshi added included, and never the user id', () => {
    const m = parse(order());
    expect(m).toEqual({
      kind: 'order',
      sid: 2,
      order: {
        orderId: 'o-1',
        clientOrderId: 'c-1',
        ticker: 'KXETHPERP',
        side: 'bid',
        price: 2_500_000,
        fillCount: 0,
        remainingCount: 300,
        orderGroupId: 'g-1',
        createdTsMs: null,
        lastUpdatedTsMs: 1_800_000_000_000,
        lastUpdateReason: 'SettlementBoundsCancel',
        orderSource: 'user',
      } satisfies MarginOrderUpdate,
    });
    expect(JSON.stringify(m)).not.toContain('SECRET');
  });

  it("reads an empty ID as absent, as the event readers do, a rebate's negative fee, and an expiry of 0 as none", () => {
    const f = parse(fill({ client_order_id: '', fee_cost: '-0.000050', order_source: 'system' }));
    expect(f).toMatchObject({ kind: 'fill', fill: { feeCost: -50, orderSource: 'system' } });
    expect(f.kind === 'fill' && 'clientOrderId' in f.fill).toBe(false);
    const o = parse(order({ client_order_id: '', order_group_id: '', expiration_ts_ms: 0 }));
    expect(o.kind).toBe('order');
    if (o.kind === 'order') for (const k of ['clientOrderId', 'orderGroupId', 'expirationTsMs']) expect(k in o.order).toBe(false);
    expect(parse(order({ client_order_id: undefined })).kind).toBe('order');
  });

  it("reads an order group update as the event feed does", () => {
    const m = parse({ type: 'order_group_updates', sid: 3, seq: 7, msg: { event_type: 'triggered', order_group_id: 'g-1', ts_ms: 1_800_000_000_000 } });
    expect(m).toEqual({ kind: 'group', sid: 3, seq: 7, update: { eventType: 'triggered', orderGroupId: 'g-1', tsMs: 1_800_000_000_000 } satisfies PrivateGroupUpdate });
  });

  it("is a bad message, never a fill read in part, when a field is missing or can't be read", () => {
    const bad: Array<[unknown, string]> = [
      [fill({ side: 'yes' }), 'fill: unreadable value'], // an event market's side is not a book side
      [fill({ count: 25 }), 'fill: unreadable value'], // a JSON number is not an exact count
      [fill({ price: '-1.0' }), 'fill: unreadable value'],
      [fill({ fee_cost: '0.0000001' }), 'fill: unreadable value'], // finer than $0.000001
      [fill({ order_source: 'robot' }), 'fill: unreadable value'],
      [fill({ subaccount: 4096 }), 'fill: unreadable value'],
      [fill({ post_position: undefined }), 'fill: missing field'],
      [fill({ trade_id: '' }), 'fill: missing field'],
      [order({ remaining_count: '-1.00' }), 'order: unreadable value'],
      [order({ last_update_reason: 'Cancel\nfake line' }), 'order: unreadable value'],
      [order({ order_source: undefined }), 'order: missing field'],
    ];
    for (const [frame, reason] of bad) expect(parse(frame)).toMatchObject({ kind: 'bad', reason });
  });

  it('keeps the control frames as the event feed reads them', () => {
    expect(parse({ type: 'subscribed', id: 1, msg: { channel: 'fill', sid: 9 } })).toEqual({ kind: 'subscribed', id: 1, channel: 'fill', sid: 9 });
    expect(parse({ type: 'error', id: 2, msg: { code: 8, msg: 'SECRET' } })).toEqual({ kind: 'error', id: 2, code: 8 });
  });
});

/** A socket that never touches the network. */
class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  send(text: string): void {
    this.sent.push(text);
  }
  terminate(): void {
    this.readyState = 3;
    this.emit('close', 1006);
  }
}

describe('the margin feed', () => {
  function start() {
    const fake = new FakeSocket();
    const calls: { address: string; options: Parameters<WsFactory>[1] }[] = [];
    const fills: MarginFill[] = [];
    const orders: MarginOrderUpdate[] = [];
    const f = createMarginPrivateFeed({
      environment: 'production',
      signNow: () => 1_700_000_000_000,
      socketFactory: (address, options) => {
        calls.push({ address, options });
        return fake as unknown as WebSocket;
      },
      onFill: (x) => void fills.push(x),
      onOrder: (x) => void orders.push(x),
    });
    return { f, fake, calls, fills, orders };
  }

  it("connects to Kalshi's margin host and signs the handshake for the margin path", () => {
    const t = start();
    t.f.setKey(key);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.address).toBe(MARGIN_FEED_URL);
    const headers = t.calls[0]!.options.headers as Record<string, string>;
    expect(headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(MARGIN_SIGNED_PATH).toBe('/trade-api/ws/v2/margin');
    expect(verify(null, Buffer.from(`1700000000000GET${MARGIN_SIGNED_PATH}`), pair.publicKey, Buffer.from(headers['KALSHI-ACCESS-SIGNATURE']!, 'base64'))).toBe(true);
    t.f.stop();
  });

  it("subscribes the three account channels, and hands on the margin fills and orders it reads", () => {
    const t = start();
    t.f.setKey(key);
    t.fake.emit('open');
    const subscribes = t.fake.sent.map((x) => JSON.parse(x) as { id: number; cmd: string; params: { channels: string[] } }).filter((c) => c.cmd === 'subscribe');
    expect(subscribes.map((c) => c.params.channels.join()).sort()).toEqual(['fill', 'order_group_updates', 'user_orders']);
    const sidOf: Record<string, number> = { fill: 1, user_orders: 2, order_group_updates: 3 };
    for (const c of subscribes) t.fake.emit('message', Buffer.from(JSON.stringify({ type: 'subscribed', id: c.id, msg: { channel: c.params.channels[0], sid: sidOf[c.params.channels[0]!] } })), false);
    expect(t.f.isLive()).toBe(true);
    t.fake.emit('message', Buffer.from(JSON.stringify(fill())), false);
    t.fake.emit('message', Buffer.from(JSON.stringify(order())), false);
    expect(t.fills.map((x) => [x.ticker, x.postPosition])).toEqual([['KXBTCPERP', -2500]]);
    expect(t.orders.map((x) => [x.ticker, x.remainingCount])).toEqual([['KXETHPERP', 300]]);
    t.f.stop();
  });

  it("refuses an address that isn't Kalshi's production domain or this PC", () => {
    expect(() => createMarginPrivateFeed({ environment: 'production', url: 'wss://example.com/trade-api/ws/v2/margin' })).toThrow();
  });
});
