import type { CoreToUi, PerpsTicketIntent, UiToCore } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { FakeCore } from './fake-core';
import { FAKE_PERPS_SUBACCOUNT, NOT_A_PERPS_MARKET, PERPS_READ_FAILED } from './fake-perps-ticket';

const ETH = 'KXETHPERP';
const BTC = 'KXBTCPERP';
type Msg<T extends CoreToUi['type']> = Extract<CoreToUi, { type: T }>;

function made() {
  const sent: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => sent.push(m), now: () => 1_800_000_000_000, setTimer: () => 0, clearTimer: () => undefined });
  const ask = <T extends CoreToUi['type']>(m: UiToCore): Msg<T> => {
    sent.length = 0;
    core.receive(m);
    expect(sent).toHaveLength(1);
    return sent[0] as Msg<T>;
  };
  return { core, sent, ask };
}
const intent = (over: Partial<PerpsTicketIntent> = {}): PerpsTicketIntent => ({ ticker: ETH, side: 'bid', count: 100, price: 1_700_000, stopLossPrice: 1_600_000, ...over });
const take = (over: Partial<PerpsTicketIntent> = {}, id = 1): UiToCore => ({ type: 'ticket-perps-take', id, intent: intent(over) });
const close = (ticker = ETH, id = 2): UiToCore => ({ type: 'ticket-perps-close', id, ticker });
const read = (ticker = ETH, id = 3): UiToCore => ({ type: 'ticket-perps-position', id, ticker });

describe("the fake core's perps ticket", () => {
  it('fills a take in full by default, and moves the position: + for a bid, − for an ask', () => {
    const { core, ask } = made();
    expect(ask(read())).toEqual({ type: 'ticket-perps-position-result', id: 3, positions: [], error: null });
    expect(ask(take())).toEqual({ type: 'ticket-perps-take-result', id: 1, result: { kind: 'placed', filled: 100, resting: 0 } });
    expect(ask(read())).toEqual({ type: 'ticket-perps-position-result', id: 3, positions: [{ position: 100, subaccountType: FAKE_PERPS_SUBACCOUNT }], error: null });
    ask(take({ side: 'ask', count: 250, stopLossPrice: 1_800_000 }));
    expect(core.perpsTicket.position(ETH)).toBe(-150);
    expect(ask(read())).toMatchObject({ positions: [{ position: -150, subaccountType: 'cross' }] });
    // Each market holds its own.
    expect(ask(read(BTC))).toMatchObject({ positions: [], error: null });
    expect(core.perpsTicket.takes).toEqual([intent(), intent({ side: 'ask', count: 250, stopLossPrice: 1_800_000 })]);
  });

  it('answers a scripted take once, moving the position only by what it says filled', () => {
    const { core, ask } = made();
    core.perpsTicket.nextTake = { kind: 'refused', reason: 'daily-cap' };
    expect(ask(take())).toMatchObject({ result: { kind: 'refused', reason: 'daily-cap' } });
    expect(core.perpsTicket.position(ETH)).toBe(0);
    core.perpsTicket.nextTake = { kind: 'placed', filled: 40, resting: 60 };
    expect(ask(take())).toMatchObject({ result: { kind: 'placed', filled: 40, resting: 60 } });
    expect(core.perpsTicket.position(ETH)).toBe(40);
    core.perpsTicket.nextTake = { kind: 'unknown' };
    expect(ask(take())).toMatchObject({ result: { kind: 'unknown' } });
    expect(core.perpsTicket.position(ETH)).toBe(40);
    // The script is spent: the next take fills in full again.
    expect(ask(take())).toMatchObject({ result: { kind: 'placed', filled: 100, resting: 0 } });
    expect(core.perpsTicket.position(ETH)).toBe(140);
  });

  it('closes to flat by default; a scripted Close answers once and leaves the position unless it says closed', () => {
    const { core, ask } = made();
    core.perpsTicket.setPosition(ETH, 300);
    core.perpsTicket.nextClose = { kind: 'stopped' };
    expect(ask(close())).toEqual({ type: 'ticket-perps-close-result', id: 2, result: { kind: 'stopped' } });
    expect(core.perpsTicket.position(ETH)).toBe(300);
    expect(ask(close())).toEqual({ type: 'ticket-perps-close-result', id: 2, result: { kind: 'closed' } });
    expect(core.perpsTicket.position(ETH)).toBe(0);
    expect(ask(read())).toMatchObject({ positions: [], error: null });
    // A Close with nothing held is closed too.
    expect(ask(close())).toMatchObject({ result: { kind: 'closed' } });
  });

  it('answers a scripted positions read once', () => {
    const { core, ask } = made();
    core.perpsTicket.nextPositions = { positions: null, error: PERPS_READ_FAILED };
    expect(ask(read())).toEqual({ type: 'ticket-perps-position-result', id: 3, positions: null, error: 'read-failed' });
    core.perpsTicket.nextPositions = { positions: [{ position: 500, subaccountType: 'isolated' }], error: null };
    expect(ask(read())).toMatchObject({ positions: [{ position: 500, subaccountType: 'isolated' }] });
    expect(ask(read())).toMatchObject({ positions: [], error: null });
  });

  it('refuses a ticker that is no perps market, as the real core does, before any script and with the position untouched', () => {
    const { core, ask } = made();
    core.perpsTicket.nextTake = { kind: 'placed', filled: 1, resting: 0 };
    expect(ask(take({ ticker: 'KXTOYCOINPERP' }))).toEqual({ type: 'ticket-perps-take-result', id: 1, result: { kind: 'refused', reason: NOT_A_PERPS_MARKET } });
    expect(ask(close('KXTOYCOINPERP'))).toEqual({ type: 'ticket-perps-close-result', id: 2, result: { kind: 'refused', reason: 'not-a-perps-market' } });
    expect(ask(read('KXTOYCOINPERP'))).toEqual({ type: 'ticket-perps-position-result', id: 3, positions: null, error: 'not-a-perps-market' });
    expect(core.perpsTicket.position('KXTOYCOINPERP')).toBe(0);
    // The script waits for a perps market's take.
    expect(ask(take())).toMatchObject({ result: { kind: 'placed', filled: 1, resting: 0 } });
  });

  it('pushes a perps alert with no id, and nothing while silent', () => {
    const { core, sent } = made();
    core.perpsTicket.alert('outside-subaccount');
    core.perpsTicket.alert('close-not-filling');
    expect(sent).toEqual([
      { type: 'perps-alert', what: 'outside-subaccount' },
      { type: 'perps-alert', what: 'close-not-filling' },
    ]);
    sent.length = 0;
    core.silent = true;
    core.perpsTicket.alert('outside-subaccount');
    expect(sent).toEqual([]);
  });
});
