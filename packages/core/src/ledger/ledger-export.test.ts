import { describe, expect, it } from 'vitest';
import type { PrivateFill } from '../live/private-messages';
import { ledgerExportRows, type ExportRecord } from './ledger-export';

const fill = (over: Partial<PrivateFill> = {}): PrivateFill => ({
  tradeId: 'T1',
  orderId: 'O1',
  ticker: 'KXTEST-26NOV25-B1',
  isTaker: true,
  outcomeSide: 'yes',
  yesPrice: 5600,
  count: 300,
  fee: 12_345,
  tsMs: 1_800_000_000_000,
  ...over,
});

const rec = (kind: string, key: string, item: unknown, tsMs: number | null = 1_800_000_000_000, subaccount: number | null = null): ExportRecord => ({ kind, key, tsMs, subaccount, json: JSON.stringify(item) });

describe('ledgerExportRows: fills', () => {
  it('writes a YES buy with exact count, price, amount and fee', () => {
    const [row] = ledgerExportRows([fill({ action: 'buy', subaccount: 2 })], []);
    expect(row).toEqual({
      tsMs: 1_800_000_000_000,
      kind: 'fill',
      market: 'KXTEST-26NOV25-B1',
      side: 'yes',
      action: 'buy',
      count: '3',
      price: '0.56',
      amount: '1.68',
      fee: '0.012345',
      liquidity: 'taker',
      result: null,
      subaccount: 2,
      orderId: 'O1',
      id: 'T1',
      note: null,
    });
  });

  it('trades a buy on the reported side and a sale on the opposite side, each at its own side price', () => {
    const rows = ledgerExportRows(
      [
        fill({ tradeId: 'A', outcomeSide: 'no', yesPrice: 5600, action: 'buy' }), // buy NO: moved the position toward NO
        fill({ tradeId: 'B', outcomeSide: 'yes', yesPrice: 5600, action: 'sell_to_close', isTaker: false, fee: 0 }), // sell NO (reported "yes"), at the NO price
        fill({ tradeId: 'C', outcomeSide: 'no', yesPrice: 5600, action: 'sell' }), // sell YES (reported "no"), at the YES price
        fill({ tradeId: 'D', outcomeSide: 'yes', yesPrice: 5600, action: 'sell_partial' }),
      ],
      [],
    );
    expect(rows[0]).toMatchObject({ side: 'no', action: 'buy', price: '0.44', amount: '1.32', note: null });
    expect(rows[1]).toMatchObject({ side: 'no', action: 'sell', price: '0.44', amount: '1.32', fee: '0.00', liquidity: 'maker', subaccount: 0, note: null });
    expect(rows[2]).toMatchObject({ side: 'yes', action: 'sell', price: '0.56', amount: '1.68', note: null });
    expect(rows[3]).toMatchObject({ side: 'no', action: 'sell', price: '0.44', amount: '1.32' });
  });

  it("keeps Kalshi's direction for a fill whose buy or sale is not recorded, with a note saying so", () => {
    const [yes, no] = ledgerExportRows([fill({ tradeId: 'A', outcomeSide: 'yes' }), fill({ tradeId: 'B', outcomeSide: 'no', yesPrice: 5600 })], []);
    expect(yes).toMatchObject({ side: 'yes', action: null, price: '0.56', amount: '1.68', note: 'buy or sale not recorded; moved the position toward YES' });
    expect(no).toMatchObject({ side: 'no', action: null, price: '0.44', note: 'buy or sale not recorded; moved the position toward NO' });
  });

  it('is exact for a fractional count and an awkward price', () => {
    const rows = ledgerExportRows(
      [fill({ tradeId: 'A', count: 250, yesPrice: 3333 }), fill({ tradeId: 'B', count: 5, yesPrice: 1 }), fill({ tradeId: 'C', count: 1_000_001, yesPrice: 9999, outcomeSide: 'no' })],
      [],
    );
    expect(rows[0]).toMatchObject({ count: '2.5', price: '0.3333', amount: '0.83325' });
    expect(rows[1]).toMatchObject({ count: '0.05', price: '0.0001', amount: '0.000005' });
    // 10000.01 contracts at $0.0001 (a NO fill at yes 0.9999)
    expect(rows[2]).toMatchObject({ count: '10000.01', price: '0.0001', amount: '1.000001' });
  });
});

describe('ledgerExportRows: records', () => {
  it('reads a settlement with its revenue in cents', () => {
    const [row, partial] = ledgerExportRows(
      [],
      [
        rec('settlement', '0|KXTEST-B1|2026-03-01T12:00:00Z', { ticker: 'KXTEST-B1', market_result: 'yes', yes_count_fp: '3.00', no_count_fp: '0.00', revenue: 300, fee_cost: '0.3400', settled_time: '2026-03-01T12:00:00Z' }, 1_772_366_400_000, 2),
        rec('settlement', '0|KXTEST-B2|x', { ticker: 'KXTEST-B2', yes_count_fp: '1.50', revenue: 150 }, 1_772_366_500_000),
      ],
    );
    expect(row).toMatchObject({
      tsMs: 1_772_366_400_000,
      kind: 'settlement',
      market: 'KXTEST-B1',
      result: 'yes',
      amount: '3.00',
      fee: null,
      subaccount: 2,
      note: 'YES 3 · NO 0 · trade fees already paid 0.34',
      side: null,
      id: '0|KXTEST-B1|2026-03-01T12:00:00Z',
    });
    // a part Kalshi didn't give is dropped; a record without a subaccount has none
    expect(partial).toMatchObject({ fee: null, subaccount: null, note: 'YES 1.5' });
  });

  it('reads a deposit, a withdrawal, a credit and the two transfers', () => {
    const rows = ledgerExportRows(
      [],
      [
        rec('deposit', 'd1', { id: 'd1', status: 'applied', type: 'ach', amount_cents: 12_345, fee_cents: 0, created_ts: 1 }, 1000),
        rec('withdrawal', 'w1', { id: 'w1', status: 'pending', type: 'wire', amount_cents: 500, fee_cents: 25 }, 2000),
        rec('credit', 'c1', { credit_id: 'c1', type: 'promo', status: 'applied', amount_dollars: '5.0000', reason: 'x' }, 3000),
        rec('subaccount-transfer', 's1', { transfer_id: 's1', from_subaccount: 0, to_subaccount: 1, amount_cents: 250 }, 4000),
        rec('internal-transfer', 'i1', { transfer_id: 'i1', source: 'event_contract', destination: 'margined', source_exchange_shard: 0, destination_exchange_shard: 2, amount: '1.5000', status: 'complete' }, 5000),
      ],
    );
    expect(rows.map((r) => [r.kind, r.amount, r.fee, r.note])).toEqual([
      ['deposit', '123.45', '0.00', 'ach · applied'],
      ['withdrawal', '5.00', '0.25', 'wire · pending'],
      ['credit', '5.00', null, 'promo · applied'],
      ['subaccount-transfer', '2.50', null, 'from subaccount 0 to 1'],
      ['internal-transfer', '1.50', null, 'from event_contract 0 to margined 2 · complete'],
    ]);
    expect(rows[2]).toMatchObject({ market: null, side: null, id: 'c1' });
  });

  it('keeps an unreadable record as a row with its kind, time and id, and leaves out other kinds', () => {
    const rows = ledgerExportRows(
      [],
      [
        { kind: 'deposit', key: 'bad-json', tsMs: 10, subaccount: null, json: '{not json' },
        rec('withdrawal', 'bad-amount', { amount_cents: 'a lot' }, 20),
        rec('credit', 'bad-field', { amount_dollars: 5 }, 30),
        rec('year-end', 'ye', { ticker: 'X' }, 40),
        rec('market-result', 'mr', { ticker: 'X' }, 41),
      ],
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ kind: 'deposit', tsMs: 10, id: 'bad-json', amount: null, note: 'could not be read' });
    expect(rows[1]).toMatchObject({ kind: 'withdrawal', tsMs: 20, id: 'bad-amount', amount: null, note: 'could not be read' });
    expect(rows[2]).toMatchObject({ kind: 'credit', id: 'bad-field', note: 'could not be read' });
  });
});

describe('ledgerExportRows: order', () => {
  it('sorts by time, then fills before records, then by id', () => {
    const rows = ledgerExportRows(
      [fill({ tradeId: 'F-late', tsMs: 3000 }), fill({ tradeId: 'F-b', tsMs: 2000 }), fill({ tradeId: 'F-a', tsMs: 2000 })],
      [rec('credit', 'C-same', { amount_dollars: '1.00' }, 2000), rec('deposit', 'D-first', { amount_cents: 100 }, 1000)],
    );
    expect(rows.map((r) => r.id)).toEqual(['D-first', 'F-a', 'F-b', 'C-same', 'F-late']);
  });
});
