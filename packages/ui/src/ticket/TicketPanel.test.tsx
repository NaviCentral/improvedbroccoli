import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup as renderMarkup } from 'react-dom/server';
import type { TicketIntent, TicketPreview, TicketState } from '@improvedbroccoli/protocol';
import type { AccountOrder, LiveBook, TicketAmendResult, TicketCancelResult, TicketCloseResult, TicketPlaceResult, TicketTakeResult } from '@improvedbroccoli/protocol';
import {
  CLOSE_HOLD_MS,
  EMPTY_FLIGHT,
  TAKE_HOLD_MS,
  PREVIEW_DEBOUNCE_MS,
  PREVIEW_MAX_AGE_MS,
  PREVIEW_REFRESH_MS,
  PreviewLoop,
  TicketController,
  TicketPanel,
  TicketView,
  bestPrice,
  closeOffered,
  followedBest,
  freshPreview,
  initialFormFor,
  intentKey,
  listenForFills,
  marketView,
  moveText,
  previewIntent,
  putBackOffered,
  refusalText,
  reportCount,
  sendAllowed,
  takeOffered,
  takePreviewer,
  takeRefusalText,
  tickInterval,
  ticketBest,
  typedStake,
  unknownStake,
  watchState,
  TICK_MS,
  type Previewed,
  type TicketActions,
  type TicketViewProps,
} from './TicketPanel';
import type { TicketClient } from './ticket-client';
import { TICKET_FILL_MAX_AGE_MS, peekTicketFill, requestTicketFill, setTicketFillClock, takeTicketFill, ticketFillNow } from './ticket-fill';
import { armOneClick, disarmOneClick, resetOneClickForTests } from './one-click';
import { INITIAL_FORM, fillUpdate, intentOf, placeText, stateView, summaryView, takeIntentOf, takeText, takeView, withFollowedPrice, type TicketForm } from './ticket-model';

const never = <T,>(): Promise<T> => new Promise<T>(() => {});

/** A stand-in client: nothing in a server render calls it. */
const idleClient: TicketClient = {
  preview: () => never(),
  place: () => never(),
  cancel: () => never(),
  amend: () => never(),
  close: () => never(),
  take: () => never(),
  putBack: () => never(),
  state: () => () => {},
};

const noActions: TicketActions = {
  onSide: () => {},
  onAction: () => {},
  onPrice: () => {},
  onCount: () => {},
  onPostOnly: () => {},
  onSend: () => {},
  onTake: () => {},
  onCancel: () => {},
  onPutBack: () => {},
  onClose: () => {},
};

const form: TicketForm = { ...INITIAL_FORM, priceText: '25', countText: '1' };
const TICKER = 'KXTEST-26NOV21-B1';

const okPreview = (over: Partial<Extract<TicketPreview, { kind: 'ok' }>> = {}): TicketPreview => ({
  kind: 'ok',
  maxCost: 250_000,
  maxFee: 20_000,
  dayCostBefore: 0,
  dayCostAfter: 270_000,
  dayCap: 5_000_000,
  wouldCross: false,
  overCap: false,
  payoff: { kind: 'value', payout: 1_000_000, profitIfRight: 730_000, maxLoss: 270_000 },
  ...over,
});

/** The take as the panel builds it for a book of YES bid 24¢ and ask 26¢: a YES buy takes the ask, 26¢; its take preview crosses, with the core's limit 3 ticks through, 29¢. */
const takeCheckOf = () => takeIntentOf(TICKER, INITIAL_FORM, 2400, 2600);
const takeOk = (over: Partial<Extract<TicketPreview, { kind: 'ok' }>> = {}): TicketPreview => okPreview({ wouldCross: true, slippage: { kind: 'limit', price: 2900 }, ...over });
const takePreviewed = () => {
  const c = takeCheckOf();
  return c.ok ? { intent: c.intent, preview: takeOk() } : undefined;
};

/** The markup with the colour scheme's spans (YES, NO, gain, loss and status words) taken out, so the tests read the words as one text. */
const renderToStaticMarkup = (el: Parameters<typeof renderMarkup>[0]): string => renderMarkup(el).replace(/<span class="_(?:yes|no|gain|loss|open|warn|ended|error)_\w+">([^<]*)<\/span>/g, '$1');

function view(over: Partial<TicketViewProps> = {}, raw = false): string {
  const check = intentOf(TICKER, form);
  const previewed = check.ok ? { intent: check.intent, preview: okPreview() } : undefined;
  const props: TicketViewProps = {
    form,
    postOnly: false,
    summary: summaryView(check, previewed, false),
    market: stateView(undefined),
    available: true,
    sending: false,
    placeNote: '',
    placeHeld: false,
    cancelNote: '',
    cancelling: new Set(),
    putBackNote: '',
    putBackBusy: false,
    closeNote: '',
    closing: false,
    closeHeld: false,
    take: takeView(takeCheckOf(), takePreviewed()),
    takeEnabled: true,
    taking: false,
    takeHeld: false,
    takeNote: '',
    actions: noActions,
    ...over,
  };
  return raw ? renderMarkup(<TicketView {...props} />) : renderToStaticMarkup(<TicketView {...props} />);
}

const held = (position: number | null, over: Partial<TicketState> = {}): TicketState => ({ position, orders: [], others: 0, elsewhere: [], offered: 0, ...over });
const sendDisabled = (html: string): boolean => /<button[^>]*disabled=""[^>]*>(Send|Sending…)<\/button>/.test(html);
const closeDisabled = (html: string): boolean => /<button[^>]*disabled=""[^>]*>Close the whole position<\/button>/.test(html);
/** A button with this text is in the page and is not disabled (so an absent button is not mistaken for an enabled one). */
const enabledButton = (html: string, text: string): boolean => new RegExp(`<button(?![^>]*disabled)[^>]*>${text}</button>`).test(html);
const buttonPresent = (html: string, text: string): boolean => new RegExp(`<button[^>]*>${text}</button>`).test(html);

describe('the ticket panel, colours (the owner’s scheme, display only)', () => {
  it('draws the sides, the profit and the loss of an opening order, and the order states, each in its colour', () => {
    const summary = { ...summaryView(intentOf(TICKER, form), undefined), lines: ['Buy YES: 1 contract at 47¢', 'As an order that opens a position: pays $1.00 if right, profit if right $0.53, most you can lose $0.47'] };
    const html = view({ summary, market: stateView(held(100, { orders: [{ orderKey: 'k1', side: 'yes', action: 'buy', price: 2500, count: 100, state: 'resting' }] })) }, true);
    expect(html).toMatch(/Buy <span class="_yes_\w+">YES<\/span>: 1 contract/);
    expect(html).toMatch(/profit if right <span class="_gain_\w+">\$0\.53<\/span>, most you can lose <span class="_loss_\w+">\$0\.47<\/span>/);
    expect(html).toMatch(/Buy <span class="_yes_\w+">YES<\/span> 1 @ 25¢ · <span class="_open_\w+">resting<\/span>/);
  });
});

describe('the ticket panel, first render', () => {
  const html = renderToStaticMarkup(<TicketPanel client={idleClient} tabId="t1" active ticker={TICKER} yesBid={2400} yesAsk={2600} />);

  it('shows the form with labelled inputs and the two toggles', () => {
    expect(html).toContain('aria-label="Order ticket"');
    expect(html).toContain('aria-label="Price in cents"');
    expect(html).toContain('aria-label="Contracts"');
    expect(html).toContain('aria-label="Side"');
    expect(html).toContain('aria-label="Action"');
    expect(html).toContain('>YES<');
    expect(html).toContain('>NO<');
    expect(html).toContain('>Buy<');
    expect(html).toContain('>Sell<');
  });

  it('puts a visible Side and Action label over the toggles, hidden from screen readers so the group’s aria-label is read once', () => {
    expect(html).toMatch(/<span aria-hidden="true" style="[^"]*font-size:12px[^"]*">Side<\/span><span role="group" aria-label="Side"/);
    expect(html).toMatch(/<span aria-hidden="true" style="[^"]*font-size:12px[^"]*">Action<\/span><span role="group" aria-label="Action"/);
    expect(html).toMatch(/<span style="[^"]*font-size:12px[^"]*">Price \(cents\)<\/span>/);
  });

  it('follows the best bid on the first paint, in cents, for a YES buy', () => {
    expect(html).toContain('value="24"');
  });

  it('has Send disabled with no preview, and says the cost is being worked out', () => {
    expect(sendDisabled(html)).toBe(true);
    expect(html).toContain('Working out the cost…');
  });

  it('has Close disabled with no position, and no second step', () => {
    expect(closeDisabled(html)).toBe(true);
    expect(html).not.toContain('Close the whole position at once?');
    expect(html).not.toContain('Close now');
  });

  it('shows no price when handed none (what `ticketBest` gives while the feed is not live), and drops a placeholder it is handed', () => {
    const emptyPrice = /<input aria-label="Price in cents"[^>]*value=""/;
    const none = renderToStaticMarkup(<TicketPanel client={idleClient} tabId="t1" active ticker={TICKER} yesBid={null} yesAsk={null} />);
    expect(none).toMatch(emptyPrice);
    const placeholder = renderToStaticMarkup(<TicketPanel client={idleClient} tabId="t1" active ticker={TICKER} yesBid={0} yesAsk={10000} />);
    expect(placeholder).toMatch(emptyPrice);
    // The same pattern sees a followed price, so it is not passing for another reason.
    expect(html).not.toMatch(emptyPrice);
    expect(html).toMatch(/<input aria-label="Price in cents"[^>]*value="24"/);
  });
});

describe('the ticket view', () => {
  it('shows the summary lines and Send enabled for an ok preview', () => {
    const html = view();
    expect(html).toContain('Cost: up to $0.25');
    expect(html).toContain('Fee: up to $0.02');
    expect(html).toContain('Today’s cost');
    expect(buttonPresent(html, 'Send')).toBe(true);
    expect(enabledButton(html, 'Send')).toBe(true);
    expect(sendDisabled(html)).toBe(false);
  });

  it('holds Send after a place whose outcome is unknown, and says why', () => {
    const html = view({ placeHeld: true });
    expect(buttonPresent(html, 'Send')).toBe(true);
    expect(sendDisabled(html)).toBe(true);
    expect(html).toContain('Send is held until the orders list shows what happened');
    expect(view()).not.toContain('Send is held');
  });

  it('says the orders are not known before the first state, never that there are none', () => {
    const html = view();
    expect(html).toContain('Orders: not known yet');
    expect(html).not.toContain('None of improvedbroccoli');
    const known = view({ market: stateView(held(0)) });
    expect(known).toContain('None of improvedbroccoli');
    expect(known).not.toContain('not known yet');
  });

  it('says why Close is not offered for a fraction of a contract', () => {
    const html = view({ market: stateView(held(50)) });
    expect(html).toContain('only a fraction of a contract is held');
    expect(closeDisabled(html)).toBe(true);
    expect(view({ market: stateView(held(200)) })).not.toContain('fraction');
  });

  it('shows the warning and disables Send for a crossing order with post-only on, or an over-cap order', () => {
    for (const over of [{ wouldCross: true }, { overCap: true }]) {
      const check = intentOf(TICKER, form);
      if (!check.ok) throw new Error('bad form');
      const html = view({ postOnly: true, summary: summaryView(check, { intent: check.intent, preview: okPreview(over) }, true) });
      expect(html).toContain('role="alert"');
      expect(sendDisabled(html)).toBe(true);
    }
  });

  it('while the caps are lifted: a 5-contract order shows the lift in the day line, says what is not checked, and Send stays on; when the caps hold the cap line stays', () => {
    const big = { ...form, countText: '5' };
    const check = intentOf(TICKER, big);
    if (!check.ok) throw new Error('bad form');
    const until = new Date(2026, 10, 22, 14, 5).getTime();
    // "tomorrow" follows the clock's local date: fixed here to the lift's own day.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 22, 9, 0, 0));
    // Take off, so its own summary (with its own day line) is not on the page: this is the order summary's day line.
    const lifted = view({ form: big, summary: summaryView(check, { intent: check.intent, preview: okPreview({ capsLiftedUntil: until }) }), takeEnabled: false });
    vi.useRealTimers();
    expect(lifted).toContain('(caps lifted until 14:05)');
    expect(lifted).not.toContain('(cap $');
    expect(lifted).toContain('more than 1 contract is allowed');
    expect(lifted).toContain('one order is at most 100 contracts while the caps are lifted');
    expect(lifted).toContain('value="5"');
    expect(sendDisabled(lifted)).toBe(false);
    const holds = view({ form: big, summary: summaryView(check, { intent: check.intent, preview: okPreview() }), takeEnabled: false });
    expect(holds).toContain('(cap $5.00)');
    expect(holds).not.toContain('caps lifted');
    expect(holds).not.toContain('more than 1 contract is allowed');
  });

  it('shows no price band line for a resting order, and Send is not held by one (fluffyfiesta\'s decision 15, cut 3)', () => {
    const check = intentOf(TICKER, form);
    if (!check.ok) throw new Error('bad form');
    const html = view({ summary: summaryView(check, { intent: check.intent, preview: okPreview() }), takeEnabled: false });
    const summary = html.slice(html.indexOf('data-testid="ticket-summary"'), html.indexOf('>Send</button>'));
    expect(summary).toContain('Today’s cost');
    expect(summary).not.toMatch(/band/i);
    expect(summary).not.toContain('role="alert"');
    expect(html).not.toContain('confirm it');
    expect(sendDisabled(html)).toBe(false);
    expect(enabledButton(html, 'Send')).toBe(true);
  });

  it('disables Send while sending', () => {
    expect(sendDisabled(view({ sending: true }))).toBe(true);
  });

  it('shows the result texts it is given', () => {
    const html = view({ placeNote: 'PLACE-NOTE', cancelNote: 'CANCEL-NOTE', putBackNote: 'PUTBACK-NOTE', closeNote: 'CLOSE-NOTE' });
    for (const t of ['PLACE-NOTE', 'CANCEL-NOTE', 'PUTBACK-NOTE', 'CLOSE-NOTE']) expect(html).toContain(t);
  });

  it('shows the position and each order with a Cancel, and the others line when none is listed', () => {
    const market = stateView(held(100, { orders: [{ orderKey: 'k1', side: 'yes', action: 'buy', price: 2500, count: 100, state: 'resting' }], others: 2 }));
    const html = view({ market });
    expect(html).toContain('Position: +1 YES');
    expect(html).toContain('Buy YES 1 @ 25¢ · resting');
    expect(html).toContain('>Cancel</button>');
    expect(html).toContain('2 orders placed elsewhere also rest here');
    expect(html).not.toContain('Orders placed elsewhere');
    expect(enabledButton(html, 'Cancel')).toBe(true);
    expect(html).not.toContain('k1');
  });

  it('lists the orders placed elsewhere read-only, under improvedbroccoli’s own, with no button of any kind', () => {
    const market = stateView(
      held(0, {
        orders: [{ orderKey: 'k1', side: 'yes', action: 'buy', price: 2500, count: 100, state: 'resting' }],
        others: 2,
        elsewhere: [
          { side: 'yes', action: 'buy', price: 3000, count: 200, state: 'resting' },
          { side: 'yes', action: 'sell', price: 6000, count: 100, state: 'resting' },
        ],
      }),
    );
    const html = view({ market });
    expect(html).toContain('Orders placed elsewhere (cancel them on Kalshi’s site):');
    const list = /<ul aria-label="Orders placed elsewhere in this market"[^>]*>(.*?)<\/ul>/.exec(html);
    expect(list).not.toBeNull();
    const inner = list?.[1] ?? '';
    expect(inner.match(/<li/g)?.length).toBe(2);
    expect(inner).toContain('Buy YES 2 @ 30¢ · resting');
    expect(inner).toContain('Sell YES 1 @ 60¢ (same as buy NO @ 40¢) · resting');
    expect(inner).not.toContain('<button');
    expect(inner).not.toContain('Cancel');
    // improvedbroccoli's own order keeps its Cancel, and comes first.
    expect(html.indexOf('Buy YES 1 @ 25¢ · resting')).toBeLessThan(html.indexOf('Orders placed elsewhere (cancel'));
    expect(html.match(/>Cancel<\/button>/g)?.length).toBe(1);
    expect(html).not.toContain('also rest here');
    expect(html).not.toContain('more placed elsewhere');
  });

  it('says how many more are placed elsewhere than are listed', () => {
    const rows = Array.from({ length: 2 }, () => ({ side: 'yes' as const, action: 'buy' as const, price: 3000, count: 100, state: 'resting' }));
    const html = view({ market: stateView(held(0, { others: 5, elsewhere: rows })) });
    expect(html).toContain('and 3 more placed elsewhere');
    expect(html.indexOf('and 3 more placed elsewhere')).toBeGreaterThan(html.indexOf('</ul>', html.indexOf('Orders placed elsewhere in this market')));
    const one = view({ market: stateView(held(0, { others: 3, elsewhere: rows })) });
    expect(one).toContain('and 1 more placed elsewhere');
  });

  it('shows no orders-elsewhere section when none rest elsewhere, and none before the first state', () => {
    expect(view({ market: stateView(held(0)) })).not.toContain('placed elsewhere');
    expect(view()).not.toContain('placed elsewhere');
  });

  it('greys the orders placed elsewhere with the rest of the state', () => {
    const html = view({ market: stateView(held(0, { others: 1, elsewhere: [{ side: 'yes', action: 'buy', price: 3000, count: 100, state: 'resting' }] })), available: false });
    expect(html).toContain('opacity:0.45');
    expect(html).toContain('Buy YES 1 @ 30¢ · resting');
    // The block sits inside the greyed group (it opens before the block and the group ends before the close controls).
    const group = html.indexOf('data-testid="ticket-state"');
    const block = html.indexOf('Orders placed elsewhere in this market');
    const close = html.indexOf('aria-label="Close the position"');
    expect(group).toBeGreaterThan(-1);
    expect(block).toBeGreaterThan(group);
    expect(close).toBeGreaterThan(block);
  });

  it('offers the put-back only while orders are offered, and never shows an ID', () => {
    expect(view()).not.toContain('Put back');
    const html = view({ market: stateView(held(0, { offered: 2 })) });
    expect(html).toContain('2 cancelled closing orders can be put back');
    expect(html).toContain('>Put back</button>');
    expect(enabledButton(html, 'Put back')).toBe(true);
  });

  it('enables Close for a whole-contract position as the one button that sends: "Close the whole position", with no "Close now", "Keep" or question', () => {
    const html = view({ market: stateView(held(200)) });
    expect(buttonPresent(html, 'Close the whole position')).toBe(true);
    expect(enabledButton(html, 'Close the whole position')).toBe(true);
    expect(closeDisabled(html)).toBe(false);
    expect(html).not.toContain('Close the whole position at once?');
    expect(html).not.toContain('Close now');
    expect(html).not.toContain('>Keep<');
  });

  it('says Closing… while a Close is in flight, with the button off', () => {
    const html = view({ market: stateView(held(200)), closing: true });
    expect(/<button[^>]*disabled=""[^>]*>Closing…<\/button>/.test(html)).toBe(true);
  });

  it('greys the last state, says it is not available, and disables its buttons', () => {
    const market = stateView(held(200, { offered: 1, orders: [{ orderKey: 'k1', side: 'no', action: 'buy', price: 4000, count: 100, state: 'resting' }] }));
    const html = view({ market, available: false });
    expect(html).toContain('the market&#x27;s state is not available');
    expect(html).toContain('opacity:0.45');
    expect(html).toContain('Position: +2 YES');
    expect(closeDisabled(html)).toBe(true);
    expect(/<button[^>]*disabled=""[^>]*>Cancel<\/button>/.test(html)).toBe(true);
    expect(/<button[^>]*disabled=""[^>]*>Put back<\/button>/.test(html)).toBe(true);
  });

  it('holds Close and Put back after a Close whose outcome is unknown', () => {
    const html = view({ market: stateView(held(200, { offered: 1 })), closeHeld: true });
    expect(buttonPresent(html, 'Close the whole position')).toBe(true);
    expect(closeDisabled(html)).toBe(true);
    expect(/<button[^>]*disabled=""[^>]*>Put back<\/button>/.test(html)).toBe(true);
  });

  it('shows Close and Put back as enabled buttons when nothing holds them', () => {
    const html = view({ market: stateView(held(200, { offered: 1 })) });
    expect(enabledButton(html, 'Close the whole position')).toBe(true);
    expect(enabledButton(html, 'Put back')).toBe(true);
  });
});

describe('the post-only checkbox (fluffyfiesta\'s decision 15, cut 4)', () => {
  const checkbox = /<label[^>]*><input type="checkbox"( checked="")?\/>Post-only<\/label>/;

  it('is there, labelled Post-only, after the contracts and just before Send', () => {
    const html = view();
    const m = checkbox.exec(html);
    expect(m).not.toBeNull();
    expect(m?.[1]).toBeUndefined(); // off
    const at = html.indexOf(m![0]);
    expect(at).toBeGreaterThan(html.indexOf('aria-label="Contracts"'));
    const send = html.search(/<button[^>]*>Send<\/button>/);
    expect(send).toBeGreaterThan(at);
    // Nothing focusable between the checkbox and Send.
    expect(html.slice(at + m![0].length, send)).not.toMatch(/<(input|button|select|textarea|a)\b/);
  });

  it('shows the toggle as the panel holds it', () => {
    expect(checkbox.exec(view({ postOnly: true }))?.[1]).toBe(' checked=""');
    expect(checkbox.exec(view({ postOnly: false }))?.[1]).toBeUndefined();
  });

  it('is off in a new tab’s ticket', () => {
    const html = renderToStaticMarkup(<TicketPanel client={idleClient} tabId="t-new" active ticker={TICKER} yesBid={2400} yesAsk={2600} />);
    expect(checkbox.exec(html)?.[1]).toBeUndefined();
    expect(html).toMatch(checkbox);
  });

  it('the view draws what the summary says for a crossing order: off, the line and Send on; on, the warning and Send off', () => {
    const check = intentOf(TICKER, form);
    const crossing = check.ok ? { intent: check.intent, preview: okPreview({ wouldCross: true }) } : undefined;
    const off = view({ postOnly: false, summary: summaryView(check, crossing, false) });
    expect(off).toContain('This order would fill at once, all or part, at your price or better, paying the taker’s fee; any part not filled rests at your price.');
    expect(off).not.toContain('role="alert"');
    expect(enabledButton(off, 'Send')).toBe(true);
    const on = view({ postOnly: true, summary: summaryView(check, crossing, true) });
    expect(on).toContain('post-only is on, so it would be refused. Turn post-only off or change the price.');
    expect(sendDisabled(on)).toBe(true);
  });
});

describe('bestPrice', () => {
  it('takes a whole price from 1 to 9999 and nothing else', () => {
    expect(bestPrice(1)).toBe(1);
    expect(bestPrice(9999)).toBe(9999);
    for (const v of [0, 10000, -5, 25.5, null, undefined, Number.NaN]) expect(bestPrice(v)).toBeNull();
  });
});

// ---- the preview loop ----------------------------------------------------------------------------------------------------

const intent = (price: number): TicketIntent => ({ ticker: TICKER, side: 'yes', action: 'buy', price, count: 100 });

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      setTimeout: (fn: () => void, ms: number): unknown => {
        const id = nextId++;
        pending.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout: (handle: unknown): void => {
        pending.delete(handle as number);
      },
    },
    advance(ms: number): void {
      const end = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    count: () => pending.size,
    now: (): number => now,
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('PreviewLoop', () => {
  function setup() {
    const clock = fakeTimers();
    const asked: { intent: TicketIntent; answer: (p: TicketPreview) => void }[] = [];
    const results: Previewed[] = [];
    const client = {
      preview: (i: TicketIntent) =>
        new Promise<TicketPreview>((resolve) => {
          asked.push({ intent: i, answer: resolve });
        }),
    };
    const loop = new PreviewLoop(client, clock.timers, (r) => results.push(r));
    return { clock, asked, results, loop };
  }

  it('asks 300 ms after the last edit, not before, and keeps the result with its intent', async () => {
    const { clock, asked, results, loop } = setup();
    loop.setIntent(intent(2500));
    clock.advance(PREVIEW_DEBOUNCE_MS - 1);
    expect(asked).toHaveLength(0);
    loop.setIntent(intent(2600)); // another edit restarts the wait
    clock.advance(PREVIEW_DEBOUNCE_MS - 1);
    expect(asked).toHaveLength(0);
    clock.advance(1);
    expect(asked.map((a) => a.intent.price)).toEqual([2600]);
    asked[0]!.answer(okPreview());
    await flush();
    expect(results).toHaveLength(1);
    expect(results[0]!.intent.price).toBe(2600);
  });

  it('asks again every 2 s while the intent is good, one request at a time', async () => {
    const { clock, asked, loop } = setup();
    loop.setIntent(intent(2500));
    clock.advance(PREVIEW_DEBOUNCE_MS);
    expect(asked).toHaveLength(1);
    clock.advance(PREVIEW_REFRESH_MS * 3); // the first is still unanswered: nothing else goes
    expect(asked).toHaveLength(1);
    asked[0]!.answer(okPreview());
    await flush();
    clock.advance(PREVIEW_REFRESH_MS - 1);
    expect(asked).toHaveLength(1);
    clock.advance(1);
    expect(asked).toHaveLength(2);
  });

  it('makes a newer intent wait for the one in flight, then asks for it', async () => {
    const { clock, asked, results, loop } = setup();
    loop.setIntent(intent(2500));
    clock.advance(PREVIEW_DEBOUNCE_MS);
    loop.setIntent(intent(2700));
    clock.advance(PREVIEW_DEBOUNCE_MS);
    expect(asked).toHaveLength(1);
    asked[0]!.answer(okPreview());
    await flush();
    expect(asked.map((a) => a.intent.price)).toEqual([2500, 2700]);
    // The old answer is kept with the old intent: the summary will not show it for the new one.
    expect(results[0]!.intent.price).toBe(2500);
  });

  it('stops asking when the intent is no longer good, and when stopped', async () => {
    const { clock, asked, loop } = setup();
    loop.setIntent(intent(2500));
    clock.advance(PREVIEW_DEBOUNCE_MS);
    asked[0]!.answer(okPreview());
    await flush();
    loop.setIntent(null);
    expect(clock.count()).toBe(0);
    clock.advance(PREVIEW_REFRESH_MS * 3);
    expect(asked).toHaveLength(1);
    loop.setIntent(intent(2500));
    loop.stop();
    clock.advance(PREVIEW_REFRESH_MS * 3);
    expect(asked).toHaveLength(1);
  });

  it('hands a failed request over as unavailable, never a rejection', async () => {
    const clock = fakeTimers();
    const results: Previewed[] = [];
    const loop = new PreviewLoop({ preview: () => Promise.reject(new Error('x')) }, clock.timers, (r) => results.push(r));
    loop.setIntent(intent(2500));
    clock.advance(PREVIEW_DEBOUNCE_MS);
    await flush();
    expect(results[0]?.preview).toEqual({ kind: 'unavailable', reason: 'no-answer' });
    loop.stop();
  });

  it('stamps each result with the time its request was sent', async () => {
    const clock = fakeTimers();
    const results: Previewed[] = [];
    const loop = new PreviewLoop({ preview: () => Promise.resolve(okPreview()) }, clock.timers, (r) => results.push(r), clock.now);
    loop.setIntent(intent(2500));
    clock.advance(PREVIEW_DEBOUNCE_MS);
    await flush();
    expect(results[0]?.at).toBe(PREVIEW_DEBOUNCE_MS);
    loop.stop();
  });
});

describe('freshPreview', () => {
  const p: Previewed = { intent: intent(2500), preview: okPreview(), at: 1000 };

  it('keeps a preview up to 6 s old and drops an older one', () => {
    expect(freshPreview(p, 1000)).toBe(p);
    expect(freshPreview(p, 1000 + PREVIEW_MAX_AGE_MS)).toBe(p);
    expect(freshPreview(p, 1000 + PREVIEW_MAX_AGE_MS + 1)).toBeUndefined();
    expect(freshPreview(undefined, 1000)).toBeUndefined();
  });

  it('makes an old preview count as being worked out, so Send is not allowed', () => {
    const check = intentOf(TICKER, form);
    if (!check.ok) throw new Error('bad form');
    const old = { intent: check.intent, preview: okPreview(), at: 0 };
    expect(summaryView(check, freshPreview(old, PREVIEW_MAX_AGE_MS)).canSend).toBe(true);
    const stale = summaryView(check, freshPreview(old, PREVIEW_MAX_AGE_MS + 1));
    expect(stale.canSend).toBe(false);
    expect(stale.warnings).toContain('Working out the cost…');
  });
});

describe('followedBest', () => {
  const book = (over: Partial<LiveBook> = {}): LiveBook => ({
    bids: [{ price: 2300, qty: 500 }, { price: 2200, qty: 100 }],
    asks: [{ price: 2700, qty: 500 }],
    synced: true,
    reliable: true,
    unavailable: false,
    ...over,
  });

  it('takes the best levels of a sound book over the quote', () => {
    expect(followedBest(book(), 2400, 2600)).toEqual({ yesBid: 2300, yesAsk: 2700 });
  });

  it('skips the $0 and $1 placeholders and gives none for an empty side of a sound book', () => {
    expect(followedBest(book({ bids: [{ price: 0, qty: 100 }, { price: 2200, qty: 100 }], asks: [] }), 2400, 2600)).toEqual({ yesBid: 2200, yesAsk: null });
  });

  it('falls back to the quote for a missing, resyncing, crossed or unreliable book', () => {
    const quote = { yesBid: 2400, yesAsk: 2600 };
    expect(followedBest(null, 2400, 2600)).toEqual(quote);
    expect(followedBest(book({ synced: false }), 2400, 2600)).toEqual(quote);
    expect(followedBest(book({ reliable: false }), 2400, 2600)).toEqual(quote);
    expect(followedBest(book({ bids: [{ price: 2800, qty: 100 }] }), 2400, 2600)).toEqual(quote);
    expect(followedBest(book({ unavailable: true }), 2400, 2600)).toEqual(quote);
  });
});

describe('ticketBest (what the ticker box hands the ticket, from its market state and the clock)', () => {
  const NOW_MS = 1_800_000_000_000;
  const book = (over: Partial<LiveBook> = {}): LiveBook => ({
    bids: [{ price: 4000, qty: 21 }],
    asks: [{ price: 4100, qty: 38 }],
    synced: true,
    reliable: true,
    unavailable: false,
    ...over,
  });
  /** The box's state: a quote updated `ageS` seconds before NOW_MS (Kalshi's time is Unix seconds). */
  const state = (b: LiveBook | null, ageS: number, bid: number | null = 3900, ask: number | null = 4200, received = true) => ({
    book: b,
    quote: { last: 4000, yesBid: bid, yesAsk: ask, volume: null, openInterest: null, ts: NOW_MS / 1000 - ageS },
    received,
  });
  const none = { yesBid: null, yesAsk: null };

  it('follows a sound book while the feed is live with the quote 120 s old (a quiet market: the checkpoint of 2026-11-20)', () => {
    const best = ticketBest(state(book(), 120), true, NOW_MS);
    expect(best).toEqual({ yesBid: 4000, yesAsk: 4100 });
    // Pressing NO (a buy) then shows the best NO bid, 100¢ less the YES ask; YES shows the YES bid.
    expect(withFollowedPrice({ ...INITIAL_FORM, side: 'no' }, best.yesBid, best.yesAsk).priceText).toBe('59');
    expect(withFollowedPrice(INITIAL_FORM, best.yesBid, best.yesAsk).priceText).toBe('40');
  });

  it('follows nothing while the feed is not live, however fresh the quote and sound the book', () => {
    expect(ticketBest(state(book(), 1), false, NOW_MS)).toEqual(none);
    expect(ticketBest(state(null, 1), false, NOW_MS)).toEqual(none);
  });

  it('falls back to the quote only while it is fresh and real data has come, and drops its placeholders', () => {
    const quote = { yesBid: 3900, yesAsk: 4200 };
    expect(ticketBest(state(null, 5), true, NOW_MS)).toEqual(quote);
    expect(ticketBest(state(book({ synced: false }), 5), true, NOW_MS)).toEqual(quote);
    expect(ticketBest(state(book({ reliable: false }), 120), true, NOW_MS)).toEqual(none);
    expect(ticketBest(state(null, 120), true, NOW_MS)).toEqual(none);
    expect(ticketBest(state(null, 5, 3900, 4200, false), true, NOW_MS)).toEqual(none);
    expect(ticketBest(state(null, 5, 0, 10000), true, NOW_MS)).toEqual(none);
    expect(ticketBest({ book: null, quote: null, received: true }, true, NOW_MS)).toEqual(none);
  });
});

describe('the Send, Close and put-back guards', () => {
  const key = intentKey(intent(2500));

  it('allows Send only for an allowed summary, nothing sending, and not this intent held', () => {
    expect(sendAllowed(true, EMPTY_FLIGHT, key)).toBe(true);
    expect(sendAllowed(false, EMPTY_FLIGHT, key)).toBe(false);
    expect(sendAllowed(true, { ...EMPTY_FLIGHT, sending: true }, key)).toBe(false);
    expect(sendAllowed(true, { ...EMPTY_FLIGHT, placeHolds: [key] }, key)).toBe(false);
    expect(sendAllowed(true, { ...EMPTY_FLIGHT, placeHolds: [intentKey(intent(2600))] }, key)).toBe(true);
    expect(sendAllowed(true, { ...EMPTY_FLIGHT, placeHolds: [intentKey(intent(2600)), key] }, key)).toBe(false); // any held intent, not only the last
  });

  it('offers Close only for a closable position, an available state, nothing closing and no hold', () => {
    expect(closeOffered(true, true, false, false)).toBe(true);
    expect(closeOffered(false, true, false, false)).toBe(false);
    expect(closeOffered(true, false, false, false)).toBe(false);
    expect(closeOffered(true, true, true, false)).toBe(false);
    expect(closeOffered(true, true, false, true)).toBe(false);
  });

  it('offers the put-back only for offered orders, an available state, and no put-back, Close or hold in the way', () => {
    expect(putBackOffered(1, true, false, false, false)).toBe(true);
    expect(putBackOffered(0, true, false, false, false)).toBe(false);
    expect(putBackOffered(1, false, false, false, false)).toBe(false);
    expect(putBackOffered(1, true, true, false, false)).toBe(false);
    expect(putBackOffered(1, true, false, true, false)).toBe(false);
    expect(putBackOffered(1, true, false, false, true)).toBe(false);
  });
});

// ---- the controller ------------------------------------------------------------------------------------------------------------

describe('TicketController', () => {
  function setup() {
    const clock = fakeTimers();
    const places: { intent: TicketIntent; postOnly: boolean; answer: (r: TicketPlaceResult) => void }[] = [];
    const closes: { ticker: string; answer: (r: TicketCloseResult) => void }[] = [];
    const putBacks: string[] = [];
    const takes: { intent: TicketIntent; answer: (r: TicketTakeResult) => void }[] = [];
    const client = {
      take: (i: TicketIntent) =>
        new Promise<TicketTakeResult>((resolve) => {
          takes.push({ intent: i, answer: resolve });
        }),
      place: (i: TicketIntent, postOnly: boolean) =>
        new Promise<TicketPlaceResult>((resolve) => {
          places.push({ intent: i, postOnly, answer: resolve });
        }),
      close: (t: string) =>
        new Promise<TicketCloseResult>((resolve) => {
          closes.push({ ticker: t, answer: resolve });
        }),
      putBack: (t: string) => {
        putBacks.push(t);
        return new Promise<never>(() => {});
      },
      preview: () => never<TicketPreview>(),
      cancel: () => never<TicketCancelResult>(),
      amend: () => never<TicketAmendResult>(),
    };
    const controller = new TicketController(client, clock.timers, clock.now);
    return { clock, places, closes, putBacks, takes, controller };
  }
  const A = 'KXA-26NOV21-B1';
  const B = 'KXB-26NOV21-B1';
  const unknownClose: TicketCloseResult = { kind: 'unknown', putBack: 0 };

  /** One press of Close against this position, as the panel makes it (the state heard first). */
  function closed(c: TicketController, ticker: string, position: number): boolean {
    c.stateHeard(ticker, position);
    return c.close(ticker, true, position);
  }

  it('one press of Close sends exactly one client close, with the ticker', async () => {
    const { closes, controller } = setup();
    expect(closed(controller, A, 200)).toBe(true);
    expect(closes.map((c) => c.ticker)).toEqual([A]);
    expect(controller.get(A).closing).toBe(true);
    closes[0]!.answer({ kind: 'placed', filled: null, left: null, fractionLeft: false, putBack: 0 });
    await flush();
    expect(controller.get(A).closing).toBe(false);
    expect(controller.get(A).closeNote).toContain('Close placed');
    expect(closes).toHaveLength(1);
  });

  it('sends no Close when Close is not offered, or the position is not known', () => {
    const { closes, controller } = setup();
    expect(controller.close(A, false, 200)).toBe(false);
    expect(controller.close(A, true, null)).toBe(false);
    expect(controller.close(A, false, null)).toBe(false);
    expect(closes).toHaveLength(0);
    expect(controller.get(A).closing).toBe(false);
  });

  it('a double press of Close sends once: the second, in the same tick before any answer, is held by its own in-flight guard', async () => {
    const { closes, controller } = setup();
    controller.stateHeard(A, 200);
    expect(controller.close(A, true, 200)).toBe(true);
    expect(controller.close(A, true, 200)).toBe(false); // closing was set before the client was called
    expect(closes).toHaveLength(1);
    expect(controller.get(A).closing).toBe(true);
    closes[0]!.answer({ kind: 'flat', fractionLeft: false });
    await flush();
    expect(controller.close(A, true, 200)).toBe(true); // answered: a new press is a new Close
    expect(closes).toHaveLength(2);
  });

  it('clears the last Close note when a Close is sent', async () => {
    const { closes, controller } = setup();
    closed(controller, A, 200);
    closes[0]!.answer({ kind: 'flat', fractionLeft: false });
    await flush();
    expect(controller.get(A).closeNote).not.toBe('');
    expect(controller.close(A, true, 200)).toBe(true);
    expect(controller.get(A).closeNote).toBe('');
    expect(controller.get(A).closeNoteAt).toBeNull();
  });

  it('holds the Close and the put-back after an unknown Close, until a state shows another position', async () => {
    const { closes, putBacks, controller } = setup();
    closed(controller, A, 200);
    closes[0]!.answer(unknownClose);
    await flush();
    expect(controller.get(A).closeHold).toEqual({ position: 200 });
    // The same position, or an unreadable one, does not release it.
    controller.stateHeard(A, 200);
    controller.stateHeard(A, null);
    expect(controller.get(A).closeHold).not.toBeNull();
    // While held: a press of Close sends nothing (an unknown outcome is never resent blind), and no put-back.
    expect(controller.close(A, true, 200)).toBe(false);
    expect(controller.putBack(A, true)).toBe(false);
    expect(closes).toHaveLength(1);
    expect(putBacks).toHaveLength(0);
    controller.stateHeard(A, 0);
    expect(controller.get(A).closeHold).toBeNull();
  });

  it('writes the Close hold against the position pressed at, and a press after the hold ends sends again', async () => {
    const { clock, closes, controller } = setup();
    controller.stateHeard(A, 300);
    expect(controller.close(A, true, 200)).toBe(true); // the position the panel showed at the press
    closes[0]!.answer(unknownClose);
    await flush();
    expect(controller.get(A).closeHold).toEqual({ position: 200 });
    expect(controller.close(A, true, 200)).toBe(false);
    clock.advance(CLOSE_HOLD_MS);
    expect(controller.get(A).closeHold).toBeNull();
    expect(controller.close(A, true, 200)).toBe(true);
    expect(closes).toHaveLength(2);
  });

  it('releases the Close hold after 10 s without a state that shows another position', async () => {
    const { clock, closes, controller } = setup();
    closed(controller, A, 200);
    closes[0]!.answer(unknownClose);
    await flush();
    clock.advance(CLOSE_HOLD_MS - 1);
    expect(controller.get(A).closeHold).not.toBeNull();
    clock.advance(1);
    expect(controller.get(A).closeHold).toBeNull();
    expect(clock.count()).toBe(0);
  });

  it('clears the close note only when a state shows another position', async () => {
    const { closes, controller } = setup();
    closed(controller, A, 200);
    closes[0]!.answer({ kind: 'flat', fractionLeft: false });
    await flush();
    expect(controller.get(A).closeNote).not.toBe('');
    controller.stateHeard(A, 200);
    controller.stateHeard(A, null);
    expect(controller.get(A).closeNote).not.toBe('');
    controller.stateHeard(A, 100);
    expect(controller.get(A).closeNote).toBe('');
  });

  it('keeps a Close result that arrives after the position already changed until the next change', async () => {
    const { closes, controller } = setup();
    closed(controller, A, 200);
    controller.stateHeard(A, 0); // filled while the request was out
    closes[0]!.answer({ kind: 'placed', filled: null, left: 0, fractionLeft: false, putBack: 0 });
    await flush();
    expect(controller.get(A).closeNote).toContain('Close placed');
    controller.stateHeard(A, 0);
    expect(controller.get(A).closeNote).toContain('Close placed');
    controller.stateHeard(A, 100);
    expect(controller.get(A).closeNote).toBe('');
  });

  it('sends a place once, only when the summary allows it', async () => {
    const { places, controller } = setup();
    expect(controller.send(A, intent(2500), false)).toBe(false);
    expect(places).toHaveLength(0);
    expect(controller.send(A, intent(2500), true)).toBe(true);
    expect(controller.send(A, intent(2500), true)).toBe(false); // sending
    expect(controller.get(A).sending).toBe(true);
    expect(places).toHaveLength(1);
    places[0]!.answer({ kind: 'placed' });
    await flush();
    expect(controller.get(A).sending).toBe(false);
    expect(controller.get(A).placeNote).toContain('Placed');
    expect(controller.get(A).placeHolds).toEqual([]);
  });

  it('holds Send for the same intent after an unknown place, until a state is heard', async () => {
    const { places, controller } = setup();
    const i = intent(2500);
    controller.send(A, i, true);
    places[0]!.answer({ kind: 'unknown' });
    await flush();
    expect(controller.get(A).placeHolds).toEqual([intentKey(i)]);
    expect(sendAllowed(true, controller.get(A), intentKey(i))).toBe(false);
    expect(controller.send(A, i, true)).toBe(false);
    expect(controller.send(A, intent(2600), true)).toBe(true); // another intent is another order
    places[1]!.answer({ kind: 'placed' });
    await flush();
    controller.stateHeard(A, 0);
    expect(controller.get(A).placeHolds).toEqual([]);
    expect(controller.send(A, i, true)).toBe(true);
  });

  describe('the post-only toggle (fluffyfiesta\'s decision 15, cut 4)', () => {
    it('is off in a new controller (a new tab, or a start), and a send passes it to the client as false', () => {
      const { places, controller } = setup();
      expect(controller.postOnly()).toBe(false);
      expect(controller.send(A, intent(2500), true)).toBe(true);
      expect(places.map((p) => p.postOnly)).toEqual([false]);
    });

    it('is passed through send to the client as it is at the press, on or off', async () => {
      const { places, controller } = setup();
      controller.setPostOnly(true);
      expect(controller.postOnly()).toBe(true);
      controller.send(A, intent(2500), true);
      places[0]!.answer({ kind: 'placed' });
      await flush();
      controller.setPostOnly(false);
      controller.send(A, intent(2600), true);
      expect(places.map((p) => [p.intent.price, p.postOnly])).toEqual([
        [2500, true],
        [2600, false],
      ]);
    });

    it('only an explicit false turns it off', () => {
      const { controller } = setup();
      for (const odd of [undefined, null, 0, '', 'false'] as unknown[]) {
        controller.setPostOnly(false);
        controller.setPostOnly(odd as boolean);
        expect(controller.postOnly(), String(odd)).toBe(true);
      }
    });

    it('is one value for the whole tab: kept across a market switch, and sent for each market', () => {
      const { places, controller } = setup();
      controller.setPostOnly(true);
      controller.send(A, intent(2500), true);
      controller.stateHeard(B, 0); // the tab moves to market B and its state is heard
      expect(controller.postOnly()).toBe(true);
      controller.send(B, { ...intent(2500), ticker: B }, true);
      controller.stateHeard(A, 0); // and back to A
      expect(controller.postOnly()).toBe(true);
      expect(places.map((p) => [p.intent.ticker, p.postOnly])).toEqual([
        [TICKER, true],
        [B, true],
      ]);
      // The toggle is not part of a market's flight.
      expect(Object.keys(controller.get(B))).not.toContain('postOnly');
    });

    it('tells the listeners when it changes, and only then', () => {
      const { controller } = setup();
      let told = 0;
      controller.subscribe(() => (told += 1));
      controller.setPostOnly(false);
      expect(told).toBe(0);
      controller.setPostOnly(true);
      controller.setPostOnly(true);
      expect(told).toBe(1);
      controller.setPostOnly(false);
      expect(told).toBe(2);
    });

    it('flipping it never releases the hold after an unknown place: the hold is for the five intent fields', async () => {
      const { places, controller } = setup();
      const i = intent(2500);
      controller.send(A, i, true);
      places[0]!.answer({ kind: 'unknown' });
      await flush();
      expect(controller.get(A).placeHolds).toEqual([intentKey(i)]);
      controller.setPostOnly(true);
      expect(controller.send(A, i, true)).toBe(false);
      controller.setPostOnly(false);
      expect(controller.send(A, i, true)).toBe(false);
      expect(controller.get(A).placeHolds).toEqual([intentKey(i)]);
      expect(places).toHaveLength(1);
    });

    it('the place note says what the order was sent with, not what the toggle says when the answer comes', async () => {
      const { places, controller } = setup();
      controller.send(A, intent(2500), true); // off
      controller.setPostOnly(true);
      places[0]!.answer({ kind: 'placed' });
      await flush();
      expect(controller.get(A).placeNote).toBe('Placed: any part that did not fill at once rests until it fills or you cancel it.');
      controller.send(A, intent(2600), true); // on
      controller.setPostOnly(false);
      places[1]!.answer({ kind: 'placed' });
      await flush();
      expect(controller.get(A).placeNote).toBe('Placed: it rests on the book until it fills or you cancel it.');
    });
  });

  it('clears the place note, but not the place hold, when the intent changes', async () => {
    const { places, controller } = setup();
    controller.send(A, intent(2500), true);
    places[0]!.answer({ kind: 'unknown' });
    await flush();
    expect(controller.get(A).placeNote).not.toBe('');
    controller.intentChanged(A);
    expect(controller.get(A).placeNote).toBe('');
    expect(controller.get(A).placeHolds).toEqual([intentKey(intent(2500))]);
  });

  it('keeps Send off for a held intent across a change away and back, until a state shows the orders list', async () => {
    const { places, controller } = setup();
    const i1 = intent(2500);
    const i2 = intent(2600);
    expect(controller.send(A, i1, true)).toBe(true);
    places[0]!.answer({ kind: 'unknown' });
    await flush();
    // I1 -> I2: the panel tells the controller the intent changed. I2 is another order, so it can be sent.
    controller.intentChanged(A);
    expect(sendAllowed(true, controller.get(A), intentKey(i2))).toBe(true);
    expect(sendAllowed(true, controller.get(A), intentKey(i1))).toBe(false);
    // I2 -> I1 again: the hold is still there.
    controller.intentChanged(A);
    expect(sendAllowed(true, controller.get(A), intentKey(i1))).toBe(false);
    expect(controller.send(A, i1, true)).toBe(false);
    expect(places).toHaveLength(1);
    expect(controller.send(A, i2, true)).toBe(true); // I2 was sendable meanwhile
    places[1]!.answer({ kind: 'placed' });
    await flush();
    expect(controller.get(A).placeHolds).toEqual([intentKey(i1)]); // a placed I2 does not release I1's hold
    expect(controller.send(A, i1, true)).toBe(false);
    // The next state shows the orders list: the hold ends, as before.
    controller.stateHeard(A, 0);
    expect(controller.get(A).placeHolds).toEqual([]);
    expect(controller.send(A, i1, true)).toBe(true);
  });

  it('keeps every held intent when a second place is also of unknown outcome, and one state ends them all', async () => {
    const { places, controller } = setup();
    const i1 = intent(2500);
    const i2 = intent(2600);
    controller.send(A, i1, true);
    places[0]!.answer({ kind: 'unknown' });
    await flush();
    controller.intentChanged(A);
    controller.send(A, i2, true);
    places[1]!.answer({ kind: 'unknown' });
    await flush();
    expect(controller.get(A).placeHolds).toEqual([intentKey(i1), intentKey(i2)]);
    expect(controller.send(A, i1, true)).toBe(false);
    expect(controller.send(A, i2, true)).toBe(false);
    controller.stateHeard(A, 0);
    expect(controller.get(A).placeHolds).toEqual([]);
  });

  it('holds one intent once, however many unknown places it has', async () => {
    const { places, controller } = setup();
    const i = intent(2500);
    controller.send(A, i, true);
    places[0]!.answer({ kind: 'unknown' });
    await flush();
    controller.stateHeard(A, 0);
    controller.send(A, i, true);
    places[1]!.answer({ kind: 'unknown' });
    await flush();
    expect(controller.get(A).placeHolds).toEqual([intentKey(i)]);
  });

  it('keeps a hold per market: another market is not held by it', async () => {
    const { places, controller } = setup();
    controller.send(A, intent(2500), true);
    places[0]!.answer({ kind: 'unknown' });
    await flush();
    expect(controller.get(B).placeHolds).toEqual([]);
  });

  it('treats a rejected request as unknown, never as sent-nothing', async () => {
    const clock = fakeTimers();
    const controller = new TicketController({ preview: () => never(), cancel: () => never(), amend: () => never(), place: () => Promise.reject(new Error('x')), close: () => Promise.reject(new Error('x')), take: () => Promise.reject(new Error('x')), putBack: () => Promise.reject(new Error('x')) }, clock.timers, clock.now);
    controller.send(A, intent(2500), true);
    controller.stateHeard(A, 200);
    controller.close(A, true, 200);
    await flush();
    expect(controller.get(A).placeHolds).toEqual([intentKey(intent(2500))]);
    expect(controller.get(A).closeHold).toEqual({ position: 200 });
  });

  it('keeps what is in flight for a market while another is shown', async () => {
    const { places, closes, controller } = setup();
    closed(controller, A, 200);
    controller.send(A, intent(2500), true);
    // The owner switches to B and back: B's actions never touch A's flight.
    controller.send(B, { ...intent(2500), ticker: B }, true);
    expect(controller.get(A).closing).toBe(true);
    expect(controller.get(A).sending).toBe(true);
    places[0]!.answer({ kind: 'unknown' });
    closes[0]!.answer(unknownClose);
    await flush();
    expect(controller.get(A).placeNote).toContain('may have gone');
    expect(controller.get(A).closeNote).toContain('may have gone');
    expect(controller.get(A).closeHold).toEqual({ position: 200 });
    expect(controller.get(A).placeHolds).toEqual([intentKey(intent(2500))]);
    expect(controller.get(B).sending).toBe(true);
    expect(controller.get(B).closeHold).toBeNull();
  });

  it('puts back once while one is in flight, and only when offered', () => {
    const { putBacks, controller } = setup();
    expect(controller.putBack(A, false)).toBe(false);
    expect(controller.putBack(A, true)).toBe(true);
    expect(controller.putBack(A, true)).toBe(false);
    expect(putBacks).toEqual([A]);
    expect(controller.get(A).putBackBusy).toBe(true);
  });

  it('tells its listeners of each change with a new snapshot', () => {
    const { controller } = setup();
    let told = 0;
    const off = controller.subscribe(() => told++);
    const before = controller.snapshot();
    controller.close(A, true, 200);
    expect(told).toBe(1);
    expect(controller.snapshot()).not.toBe(before);
    off();
    // A call that does update (a Send goes beside the Close in flight), so a listener still subscribed would be told.
    const afterOff = controller.snapshot();
    expect(controller.send(A, intent(2500), true)).toBe(true);
    expect(controller.snapshot()).not.toBe(afterOff);
    expect(controller.get(A).sending).toBe(true);
    expect(told).toBe(1);
  });
});

// ---- a fill from the ladder or the event grid ------------------------------------------------------------------------------------

describe('a fill from the ladder or the event grid', () => {
  // Markets of their own, so no fill left here reaches the renders above; each test takes or drops what it requests.
  const F = 'KXFILL-26NOV22-B1';
  const G = 'KXFILL-26NOV22-B2';
  const TAB = 'tab-fill-1';
  const OTHER = 'tab-fill-2';
  // The fills' clock is the test's own and holds still (the stamp of a request is `stampedAt()`), so no fill from another test is young.
  let clockMs = 5_000_000;
  const stampedAt = (): number => clockMs;
  beforeEach(() => {
    clockMs += 10 * TICKET_FILL_MAX_AGE_MS;
    setTicketFillClock(() => clockMs);
  });
  // A static render runs no effects, so a fill a render read is still pending: drop what a test left, and put the real clock back.
  afterEach(() => {
    for (const tab of [TAB, OTHER]) for (const ticker of [F, G]) takeTicketFill(tab, ticker, clockMs);
    setTicketFillClock(null);
  });
  const pressed = (html: string, text: string): boolean => new RegExp(`<button[^>]*aria-pressed="true"[^>]*>${text}</button>`).test(html);
  const render = (ticker: string, tabId = TAB, client: TicketClient = idleClient): string =>
    renderToStaticMarkup(<TicketPanel client={client} tabId={tabId} active ticker={ticker} yesBid={2400} yesAsk={2600} />);

  it('a panel mounting for its market takes the fill: NO, Buy and the price, which no longer follows the book', () => {
    requestTicketFill({ ticker: F, side: 'no', price: 4700 }, TAB);
    const html = render(F);
    expect(html).toContain('value="47"'); // a NO buy following the book would show 74 (100¢ less the 26¢ ask)
    expect(html).not.toContain('value="74"');
    expect(pressed(html, 'NO')).toBe(true);
    expect(pressed(html, 'Buy')).toBe(true);
    expect(pressed(html, 'YES')).toBe(false);
    expect(html).toContain('value="1"'); // the fresh form's count
    // The render only read the fill (a retried or discarded render must not lose it): it is still pending until the mount effect takes it.
    expect(render(F)).toContain('value="47"');
    expect(takeTicketFill(TAB, F, ticketFillNow())).toEqual({ ticker: F, side: 'no', price: 4700 });
    expect(render(F)).toContain('value="24"'); // taken: a panel for the market after that starts fresh
  });

  it('the initial form is a pure read: the same form every time, the fill still pending, and the mount effect takes it once', () => {
    requestTicketFill({ ticker: F, side: 'no', price: 4700 }, TAB);
    const first = initialFormFor(TAB, F, ticketFillNow());
    expect(initialFormFor(TAB, F, ticketFillNow())).toEqual(first);
    expect(first).toEqual({ ...INITIAL_FORM, side: 'no', action: 'buy', priceText: '47', priceEdited: true });
    expect(peekTicketFill(TAB, F, ticketFillNow())).toEqual({ ticker: F, side: 'no', price: 4700 });
    // The mount effect: takes it at once, and applying it to the form that already has it changes nothing.
    const updates: ((f: TicketForm) => TicketForm)[] = [];
    const off = listenForFills(TAB, F, (u) => updates.push(u));
    expect(updates).toHaveLength(1);
    expect(updates[0]!(first)).toEqual(first);
    expect(fillUpdate({ side: 'no', price: 4700 })(updates[0]!(first))).toEqual(first);
    expect(peekTicketFill(TAB, F, ticketFillNow())).toBeNull(); // taken
    off();
  });

  it('a wall clock stepped back between the click and the mount does not drop the fill', () => {
    const wall = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      requestTicketFill({ ticker: F, side: 'no', price: 4700 }, TAB);
      wall.mockReturnValue(1_600_000_000_000);
      const html = render(F);
      expect(html).toContain('value="47"');
      expect(pressed(html, 'NO')).toBe(true);
      const apply = vi.fn();
      const off = listenForFills(TAB, F, apply);
      expect(apply).toHaveBeenCalledTimes(1);
      off();
    } finally {
      wall.mockRestore();
    }
  });

  it('a YES fill sets YES at its price, in the ticket’s cents', () => {
    requestTicketFill({ ticker: F, side: 'yes', price: 2350 }, TAB);
    const html = render(F);
    expect(html).toContain('value="23.5"');
    expect(pressed(html, 'YES')).toBe(true);
    expect(pressed(html, 'Buy')).toBe(true);
  });

  it('Send stays the same guarded Send: the filled form is the clicked order, and only a fresh ok preview of that very intent allows Send, with post-only on', () => {
    expect(initialFormFor(TAB, G, ticketFillNow())).toEqual(INITIAL_FORM); // nothing pending for G: the fresh form
    requestTicketFill({ ticker: G, side: 'no', price: 4700 }, TAB);
    const check = intentOf(G, initialFormFor(TAB, G, ticketFillNow()));
    // The mounted form's intent is exactly the clicked order (buy NO at 47¢, the fresh form's 1 contract), nothing else.
    expect(check).toEqual({ ok: true, intent: { ticker: G, side: 'no', action: 'buy', price: 4700, count: 100 } });
    expect(summaryView(check, undefined, true).canSend).toBe(false);
    if (check.ok) {
      expect(summaryView(check, { intent: check.intent, preview: okPreview({ wouldCross: true }) }, true).canSend).toBe(false);
      expect(summaryView(check, { intent: check.intent, preview: okPreview() }, true).canSend).toBe(true);
      // A preview of another intent (the price the click replaced) does not allow it.
      expect(summaryView(check, { intent: { ...check.intent, price: 2400 }, preview: okPreview() }, true).canSend).toBe(false);
    }
  });

  it('a fill for another market of the tab does nothing to this one, and is left for that market', () => {
    requestTicketFill({ ticker: G, side: 'no', price: 4700 }, TAB);
    const html = render(F);
    expect(html).toContain('value="24"'); // the fresh form, following the YES bid
    expect(pressed(html, 'YES')).toBe(true);
    expect(takeTicketFill(TAB, G, stampedAt())).toEqual({ ticker: G, side: 'no', price: 4700 });
  });

  it('an expired fill does nothing', () => {
    let t = 1000;
    setTicketFillClock(() => t);
    requestTicketFill({ ticker: F, side: 'no', price: 4700 }, TAB);
    t = 1000 + TICKET_FILL_MAX_AGE_MS;
    const html = render(F);
    expect(html).toContain('value="24"');
    expect(pressed(html, 'YES')).toBe(true);
    expect(takeTicketFill(TAB, F, ticketFillNow())).toBeNull(); // dropped
  });

  it('an open panel takes a fill that arrives for its own market, and a later fill replaces its side and price', () => {
    const updates: ((f: TicketForm) => TicketForm)[] = [];
    const off = listenForFills(TAB, F, (u) => updates.push(u));
    expect(updates).toHaveLength(0);
    let f: TicketForm = { ...INITIAL_FORM, priceText: '24', countText: '3' };
    requestTicketFill({ ticker: F, side: 'no', price: 4700 }, TAB);
    expect(updates).toHaveLength(1);
    f = updates[0]!(f);
    expect(f).toEqual({ side: 'no', action: 'buy', priceText: '47', countText: '3', priceEdited: true });
    expect(withFollowedPrice(f, 2400, 2600)).toBe(f); // no longer follows
    requestTicketFill({ ticker: F, side: 'yes', price: 2200 }, TAB);
    expect(updates).toHaveLength(2);
    f = updates[1]!(f);
    expect(f).toEqual({ side: 'yes', action: 'buy', priceText: '22', countText: '3', priceEdited: true });
    expect(takeTicketFill(TAB, F, stampedAt())).toBeNull(); // each was taken
    off();
    requestTicketFill({ ticker: F, side: 'no', price: 4000 }, TAB);
    expect(updates).toHaveLength(2); // unsubscribed
    expect(takeTicketFill(TAB, F, stampedAt())).not.toBeNull();
  });

  it('an open panel leaves a fill for another market to that market', () => {
    const apply = vi.fn();
    const off = listenForFills(TAB, F, apply);
    requestTicketFill({ ticker: G, side: 'no', price: 4700 }, TAB);
    expect(apply).not.toHaveBeenCalled();
    off();
    expect(takeTicketFill(TAB, G, stampedAt())).toEqual({ ticker: G, side: 'no', price: 4700 });
  });

  it('an open panel takes nothing too old', () => {
    const apply = vi.fn();
    let now = 0;
    const off = listenForFills(TAB, F, apply, () => now);
    now = ticketFillNow() + TICKET_FILL_MAX_AGE_MS + 1000; // the panel's clock, already past the fill's age when it arrives
    requestTicketFill({ ticker: F, side: 'no', price: 4700 }, TAB);
    expect(apply).not.toHaveBeenCalled();
    off();
    expect(takeTicketFill(TAB, F, stampedAt())).toBeNull(); // dropped
  });

  it('an open panel takes, once, a fill already pending when it starts listening', () => {
    requestTicketFill({ ticker: F, side: 'no', price: 4700 }, TAB);
    const apply = vi.fn();
    const off = listenForFills(TAB, F, apply);
    expect(apply).toHaveBeenCalledTimes(1);
    const off2 = listenForFills(TAB, F, apply);
    expect(apply).toHaveBeenCalledTimes(1);
    off();
    off2();
  });

  it('nothing absorbs clicks after a fill (fluffyfiesta\'s decision 15, cut 5): the filled ticket draws no layer over its controls, in its tab or another', () => {
    requestTicketFill({ ticker: F, side: 'no', price: 4700 }, TAB);
    const mine = render(F, TAB);
    const other = render(F, OTHER);
    expect(mine).toContain('value="47"');
    expect(pressed(mine, 'NO')).toBe(true);
    for (const html of [mine, other, render(G), view()]) {
      expect(html).not.toContain('ticket-fill-guard');
      expect(html).not.toContain('position:absolute'); // no layer over the form of any kind
    }
    expect(other).toContain('value="24"'); // the other tab's ticket starts fresh and follows its book
    expect(pressed(other, 'YES')).toBe(true);
    expect(initialFormFor(OTHER, F, stampedAt())).toEqual(INITIAL_FORM);
  });

  it('a fill for one tab never reaches another tab’s ticket: not its first render, nor an open panel, nor a later take', () => {
    const heardByOther = vi.fn();
    const heardByMine = vi.fn();
    const offOther = listenForFills(OTHER, F, heardByOther);
    const offMine = listenForFills(TAB, G, heardByMine);
    requestTicketFill({ ticker: F, side: 'no', price: 4700 }, TAB); // addressed to TAB, for F: OTHER shows F too, TAB's ticket shows G
    requestTicketFill({ ticker: G, side: 'yes', price: 3000 }, OTHER); // addressed to OTHER, for G
    expect(heardByOther).not.toHaveBeenCalled();
    expect(heardByMine).not.toHaveBeenCalled();
    expect(takeTicketFill(OTHER, F, stampedAt())).toBeNull();
    expect(takeTicketFill(TAB, G, stampedAt())).toBeNull();
    offOther();
    offMine();
    expect(takeTicketFill(TAB, F, stampedAt())).toEqual({ ticker: F, side: 'no', price: 4700 });
    expect(takeTicketFill(OTHER, G, stampedAt())).toEqual({ ticker: G, side: 'yes', price: 3000 });
  });

  it('a stale fill is dropped when its tab’s ticket takes it, and the tab’s next fill still works', () => {
    requestTicketFill({ ticker: F, side: 'no', price: 4700 }, TAB);
    clockMs += TICKET_FILL_MAX_AGE_MS;
    expect(render(F, TAB)).toContain('value="24"'); // a panel mounting after 15 s starts fresh
    expect(takeTicketFill(TAB, F, ticketFillNow())).toBeNull(); // and the old fill is gone
    requestTicketFill({ ticker: F, side: 'yes', price: 2200 }, TAB);
    expect(takeTicketFill(TAB, F, ticketFillNow())).toEqual({ ticker: F, side: 'yes', price: 2200 });
  });

  it('a side or action change after a fill starts the price following again, as for a typed price', () => {
    requestTicketFill({ ticker: F, side: 'no', price: 4700 }, TAB);
    const f = initialFormFor(TAB, F, stampedAt());
    expect(f.priceEdited).toBe(true);
    const side = { ...f, side: 'yes' as const, priceText: '', priceEdited: false }; // what the panel's onSide does
    expect(withFollowedPrice(side, 2400, 2600).priceText).toBe('24');
  });
});

// ---- a hidden tab's ticket, and what the ticket reports ---------------------------------------------------------------------------

describe('a hidden tab’s ticket asks the core for nothing', () => {
  const stateClient = () => {
    const subscribed: string[] = [];
    const stopped: string[] = [];
    const client = {
      state: (ticker: string) => {
        subscribed.push(ticker);
        return () => {
          stopped.push(ticker);
        };
      },
    };
    return { client, subscribed, stopped };
  };

  it('sends no state subscription while hidden, and subscribes when shown, stopping it again when hidden', () => {
    const { client, subscribed, stopped } = stateClient();
    const hidden = watchState(client, TICKER, false, () => {});
    expect(subscribed).toEqual([]);
    expect(() => hidden()).not.toThrow(); // stopping a subscription that was never made is nothing
    const shown = watchState(client, TICKER, true, () => {});
    expect(subscribed).toEqual([TICKER]);
    shown(); // hidden again: the effect's cleanup
    expect(stopped).toEqual([TICKER]);
    const again = watchState(client, TICKER, true, () => {}); // shown again: it asks again
    expect(subscribed).toEqual([TICKER, TICKER]);
    again();
  });

  it('asks for no preview while hidden, whatever the form holds, and for the same intent when shown again', () => {
    const check = intentOf(TICKER, form);
    if (!check.ok) throw new Error('bad form');
    expect(previewIntent(false, check)).toBeNull();
    expect(previewIntent(true, check)).toEqual(check.intent);
    expect(previewIntent(true, { ok: false, problem: 'x' })).toBeNull();
  });

  it('drives the preview loop: hiding stops its timers and requests, showing asks again after the usual wait', async () => {
    const clock = fakeTimers();
    const asked: TicketIntent[] = [];
    const loop = new PreviewLoop(
      {
        preview: (i) => {
          asked.push(i);
          return Promise.resolve(okPreview());
        },
      },
      clock.timers,
      () => {},
    );
    const check = intentOf(TICKER, form);
    if (!check.ok) throw new Error('bad form');
    loop.setIntent(previewIntent(true, check));
    clock.advance(PREVIEW_DEBOUNCE_MS);
    await flush();
    expect(asked).toHaveLength(1);
    loop.setIntent(previewIntent(false, check)); // the tab is hidden
    expect(clock.count()).toBe(0);
    clock.advance(PREVIEW_REFRESH_MS * 5);
    await flush();
    expect(asked).toHaveLength(1);
    loop.setIntent(previewIntent(true, check)); // shown again, the form kept
    clock.advance(PREVIEW_DEBOUNCE_MS);
    await flush();
    expect(asked).toHaveLength(2);
    loop.stop();
  });

  it('has no 1 s tick while hidden, and one while shown', () => {
    expect(tickInterval(false)).toBeNull();
    expect(tickInterval(true)).toBe(TICK_MS);
    expect(TICK_MS).toBe(1000);
  });

  it('keeps the form: a hidden panel renders the form it holds (the panel stays mounted)', () => {
    const html = renderToStaticMarkup(<TicketPanel client={idleClient} tabId="t-hidden" active={false} ticker={TICKER} yesBid={2400} yesAsk={2600} />);
    expect(html).toContain('aria-label="Order ticket"');
    expect(html).toContain('value="24"');
  });
});

describe('what the ticket reports at stake and to the alerts', () => {
  const flight = (over: Partial<typeof EMPTY_FLIGHT> = {}) => ({ ...EMPTY_FLIGHT, ...over });
  const typedForm: TicketForm = { ...INITIAL_FORM, priceText: '25', countText: '3', priceEdited: true };

  it('a changed form is a typed ticket; a fresh one, or one that only follows the book, is not', () => {
    expect(typedStake(typedForm, intentKey(intent(2500)), undefined)).toBe('a typed ticket');
    expect(typedStake({ ...INITIAL_FORM, priceText: '24' }, '', undefined)).toBeNull(); // only following the book
    expect(typedStake(INITIAL_FORM, '', undefined)).toBeNull();
    expect(typedStake({ ...INITIAL_FORM, countText: '2' }, '', undefined)).toBe('a typed ticket');
    expect(typedStake({ ...INITIAL_FORM, side: 'no' }, '', undefined)).toBe('a typed ticket');
    expect(typedStake({ ...INITIAL_FORM, action: 'sell' }, '', undefined)).toBe('a typed ticket');
    expect(typedStake({ ...INITIAL_FORM, priceEdited: true }, '', undefined)).toBe('a typed ticket'); // a fill from the ladder
  });

  it('an order just sent is no longer a typed ticket, until the form changes again', () => {
    const key = intentKey(intent(2500));
    expect(typedStake(typedForm, key, key)).toBeNull();
    expect(typedStake({ ...typedForm, countText: '4' }, intentKey({ ...intent(2500), count: 400 }), key)).toBe('a typed ticket');
    expect(typedStake(typedForm, '', '')).toBe('a typed ticket'); // a form with no good intent is never "sent"
  });

  it('an unknown place or Close in any market is an order whose outcome is unknown; none is null', () => {
    expect(unknownStake([])).toBeNull();
    expect(unknownStake([flight(), flight()])).toBeNull();
    // An order in flight is at stake too: closing the tab during the wait would drop its result.
    for (const f of [{ sending: true }, { taking: true }, { closing: true }] as Partial<typeof EMPTY_FLIGHT>[]) expect(unknownStake([flight(f)])).toBe('an order whose outcome is unknown');
    expect(unknownStake([flight(), flight({ placeHolds: [intentKey(intent(2500))] })])).toBe('an order whose outcome is unknown');
    expect(unknownStake([flight({ closeHold: { position: 200 } })])).toBe('an order whose outcome is unknown');
  });

  it('the controller’s flights give the stake while a hold stands and not after a state ends it', async () => {
    const places: ((r: TicketPlaceResult) => void)[] = [];
    const clock = fakeTimers();
    const controller = new TicketController({ preview: () => never(), cancel: () => never(), amend: () => never(), place: () => new Promise<TicketPlaceResult>((r) => places.push(r)), close: () => never(), take: () => never(), putBack: () => never() }, clock.timers, clock.now);
    controller.send(TICKER, intent(2500), true);
    expect(unknownStake(controller.snapshot().values())).toBe('an order whose outcome is unknown'); // in flight
    places[0]!({ kind: 'unknown' });
    await flush();
    expect(unknownStake(controller.snapshot().values())).toBe('an order whose outcome is unknown');
    controller.stateHeard(TICKER, 0);
    expect(unknownStake(controller.snapshot().values())).toBeNull();
  });

  it('a refused, not-placed or unknown place is reported to the alerts with the ticket’s own words; a placed one is not', async () => {
    const reported: string[] = [];
    const answers: TicketPlaceResult[] = [{ kind: 'refused', reason: 'per-order-cap' }, { kind: 'not-placed', code: 'insufficient_balance' }, { kind: 'unknown' }, { kind: 'placed' }];
    const clock = fakeTimers();
    let n = 0;
    const controller = new TicketController(
      { preview: () => never(), cancel: () => never(), amend: () => never(), place: () => Promise.resolve(answers[n++]!), close: () => never(), take: () => never(), putBack: () => never() },
      clock.timers,
      clock.now,
      (r) => {
        const text = refusalText(r);
        if (text !== null) reported.push(text);
      },
    );
    for (let i = 0; i < answers.length; i++) {
      controller.stateHeard(TICKER, 0); // a state ends any hold, so each send goes
      expect(controller.send(TICKER, intent(2500 + i), true)).toBe(true);
      await flush();
    }
    expect(reported).toEqual([placeText(answers[0]!), placeText(answers[1]!), placeText(answers[2]!)]);
    expect(reported.every((t) => t.length > 0)).toBe(true);
    expect(refusalText({ kind: 'placed' })).toBeNull();
  });

  it('a request that is rejected is reported as an unknown outcome, and a failing report does not undo the hold', async () => {
    const clock = fakeTimers();
    const told = vi.fn(() => {
      throw new Error('the alerts failed');
    });
    const controller = new TicketController({ preview: () => never(), cancel: () => never(), amend: () => never(), place: () => Promise.reject(new Error('x')), close: () => never(), take: () => never(), putBack: () => never() }, clock.timers, clock.now, told);
    controller.send(TICKER, intent(2500), true);
    await flush();
    expect(told).toHaveBeenCalledWith({ kind: 'unknown' });
    expect(controller.get(TICKER).placeHolds).toEqual([intentKey(intent(2500))]);
    expect(controller.get(TICKER).sending).toBe(false);
  });
});

// ---- the take order (Kenning's decision 46) ----------------------------------------------------------------------------------------------

describe('the take: its button, its summary and words', () => {
  it('shows a Take button beside Send, labelled with the best opposite price (a YES buy takes the ask), and enabled for an ok take preview', () => {
    const html = view();
    expect(html).toContain('>Take: buy YES at 26¢, at most 29¢</button>');
    expect(enabledButton(html, 'Take: buy YES at 26¢, at most 29¢')).toBe(true);
    expect(html.indexOf('>Send</button>')).toBeLessThan(html.indexOf('>Take: buy YES'));
  });

  it('disables Take when it is not offered, and says why when the take summary has a warning', () => {
    const c = takeCheckOf();
    if (!c.ok) throw new Error('bad form');
    const notCrossing = takeView(c, { intent: c.intent, preview: takeOk({ wouldCross: false }) });
    const html = view({ take: notCrossing, takeEnabled: false });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Take: buy YES at 26¢, at most 29¢<\/button>/);
    expect(html).toContain('The price is no longer the best on the book, so Take is off.');
    expect(html).toContain('data-testid="take-warning"');
    expect(html).not.toContain('data-testid="take-summary"'); // no figures beside a Take that is off
    expect(sendDisabled(view({ takeEnabled: false }))).toBe(false); // the take never switches Send off
  });

  it('shows what the take costs under the Take button before the one press that sends it, and no "Take now", "Keep" or question', () => {
    const html = view();
    expect(html).toContain('data-testid="take-summary"');
    const summary = html.slice(html.indexOf('data-testid="take-summary"'));
    for (const line of takeView(takeCheckOf(), takePreviewed()).lines) expect(summary).toContain(line);
    expect(summary).toContain('Take: Buy YES, 1 contract, paying at most 29¢ a contract');
    expect(summary).not.toMatch(/band/i);
    expect(summary).toContain('Cost: up to $0.25 for 1 contract');
    expect(summary).toContain('Fee: up to $0.02');
    expect(summary).toContain('Fills now or not at all. Nothing is left resting.');
    expect(html.indexOf('>Take: buy YES at 26¢, at most 29¢</button>')).toBeLessThan(html.indexOf('data-testid="take-summary"'));
    expect(enabledButton(html, 'Take: buy YES at 26¢, at most 29¢')).toBe(true);
    expect(html).not.toContain('Take now');
    expect(html).not.toContain('>Keep<');
    expect(html).not.toContain('or better?');
    expect(html).not.toContain('data-testid="take-confirm"');
  });

  it('shows Taking… while a take is in flight, and holds Take (with the reason) after one of unknown outcome', () => {
    expect(view({ taking: true, takeEnabled: false })).toMatch(/<button[^>]*disabled=""[^>]*>Taking…<\/button>/);
    const held = view({ takeHeld: true, takeEnabled: false });
    expect(held).toMatch(/<button[^>]*disabled=""[^>]*>Take: buy YES at 26¢, at most 29¢<\/button>/);
    expect(held).toContain('Take is held until the position changes');
  });

  it('disables Take and says why when the core finds nothing to fill or can’t judge the price, with the shown price alone on the button', () => {
    const c = takeCheckOf();
    if (!c.ok) throw new Error('bad form');
    for (const [slippage, words] of [
      [{ kind: 'nothing-to-fill' }, 'The other side of the book is empty: there is nothing to fill, so Take is off.'],
      [{ kind: 'unreadable' }, 'improvedbroccoli can’t judge the take’s price now (the market’s price grid or book can’t be read), so Take is off.'],
    ] as const) {
      const take = takeView(c, { intent: c.intent, preview: takeOk({ slippage }) });
      expect(take.canTake, slippage.kind).toBe(false);
      const html = view({ take, takeEnabled: false });
      expect(html, slippage.kind).toMatch(/<button[^>]*disabled=""[^>]*>Take: buy YES at 26¢<\/button>/);
      expect(html, slippage.kind).toContain(words);
      expect(html, slippage.kind).not.toContain('data-testid="take-summary"');
    }
  });

  it('shows the take’s result words', () => {
    const c = takeCheckOf();
    if (!c.ok) throw new Error('bad form');
    const take = takeView(c, { intent: c.intent, preview: takeOk() });
    expect(view({ takeNote: takeText({ kind: 'filled', filled: 100, left: 0, limit: 2900 }, take.limit) })).toContain('Filled: took 1 contract at 29¢ or better.');
    expect(view({ takeNote: takeText({ kind: 'none', limit: 2900 }) })).toContain('traded against your own resting order');
  });

  it('first render: the Take button follows the book (YES ask for a YES buy) and waits for its preview, with no limit yet', () => {
    const html = renderToStaticMarkup(<TicketPanel client={idleClient} tabId="t1" active ticker={TICKER} yesBid={2400} yesAsk={2600} />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Take: buy YES at 26¢<\/button>/);
    expect(html).toContain('Working out the cost…');
  });

  it('first render: with no price on the other side Take is off and says there is nothing to take', () => {
    const html = renderToStaticMarkup(<TicketPanel client={idleClient} tabId="t1" active ticker={TICKER} yesBid={2400} yesAsk={null} />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Take<\/button>/);
    expect(html).toContain('Nothing to take on the other side.');
  });
});

describe('the take’s guards', () => {
  it('is offered only for an allowed summary, a showing tab, nothing taking and no hold', () => {
    expect(takeOffered(true, true, false, false, true)).toBe(true);
    expect(takeOffered(false, true, false, false, true)).toBe(false);
    expect(takeOffered(true, false, false, false, true)).toBe(false); // a hidden tab places nothing
    expect(takeOffered(true, true, true, false, true)).toBe(false);
    expect(takeOffered(true, true, false, true, true)).toBe(false);
    expect(takeOffered(true, true, false, false, false)).toBe(false); // no known state (none heard yet, or the feed is gone): as the Close's

  });

  it('asks for the take’s preview with the take flag', () => {
    const asked: [TicketIntent, boolean | undefined][] = [];
    const client = {
      preview: (i: TicketIntent, take?: boolean) => {
        asked.push([i, take]);
        return never<TicketPreview>();
      },
    };
    void takePreviewer(client).preview(intent(2600));
    expect(asked).toEqual([[intent(2600), true]]);
  });

  it('asks for no take preview while hidden, and for the same intent when shown again', () => {
    const c = takeCheckOf();
    if (!c.ok) throw new Error('bad form');
    expect(previewIntent(false, c)).toBeNull();
    expect(previewIntent(true, c)).toEqual(c.intent);
  });

  it('puts only a refused, not-placed or unknown take to the alerts', () => {
    for (const r of [{ kind: 'refused', reason: 'not-crossing' }, { kind: 'not-placed', code: 'insufficient_balance' }, { kind: 'unknown' }, { kind: 'unreadable', placed: true }] as TicketTakeResult[]) {
      expect(takeRefusalText(r)).toBe(takeText(r));
    }
    for (const r of [{ kind: 'filled', filled: 100, left: 0 }, { kind: 'partial', filled: 100, left: 100 }, { kind: 'none' }] as TicketTakeResult[]) {
      expect(takeRefusalText(r)).toBeNull();
    }
  });
});

describe('the take through the controller', () => {
  const A = 'KXA-26NOV21-B1';
  const B = 'KXB-26NOV21-B1';
  const takeOf = (ticker: string, price = 2600): TicketIntent => ({ ticker, side: 'yes', action: 'buy', price, count: 100 });

  function setup(onTake?: (r: TicketTakeResult, i: TicketIntent) => void) {
    const clock = fakeTimers();
    const takes: { intent: TicketIntent; answer: (r: TicketTakeResult) => void }[] = [];
    const client = {
      take: (i: TicketIntent) =>
        new Promise<TicketTakeResult>((resolve) => {
          takes.push({ intent: i, answer: resolve });
        }),
      place: () => never<TicketPlaceResult>(),
      close: () => never<TicketCloseResult>(),
      putBack: () => never<never>(),
      preview: () => never<TicketPreview>(),
      cancel: () => never<TicketCancelResult>(),
      amend: () => never<TicketAmendResult>(),
    };
    const controller = new TicketController(client, clock.timers, clock.now, undefined, onTake);
    return { clock, takes, controller };
  }
  it('one press of Take sends exactly one client take, with that very intent', async () => {
    const { takes, controller } = setup();
    const i = takeOf(A);
    expect(controller.take(A, i, true, 2900)).toBe(true);
    expect(takes).toHaveLength(1);
    expect(takes[0]!.intent).toBe(i);
    expect(controller.get(A).taking).toBe(true);
    // Offered at a 29¢ limit, sent at 28¢ (the ask fell before the press): the fill's words state the limit the core sent as the bound, never the
    // preview's nor the shown price.
    takes[0]!.answer({ kind: 'filled', filled: 100, left: 0, limit: 2800 });
    await flush();
    expect(controller.get(A).taking).toBe(false);
    expect(controller.get(A).takeNote).toBe('Filled: took 1 contract at 28¢ or better. Nothing is resting.');
    expect(takes).toHaveLength(1);
  });

  it('sends no take when Take is not offered', () => {
    const { takes, controller } = setup();
    expect(controller.take(A, takeOf(A), false, 2900)).toBe(false);
    expect(takes).toHaveLength(0);
    expect(controller.get(A).taking).toBe(false);
  });

  it('a double press of Take sends once: the second, in the same tick before any answer, is held by its own in-flight guard', async () => {
    const { takes, controller } = setup();
    const i = takeOf(A);
    expect(controller.take(A, i, true, 2900)).toBe(true);
    expect(controller.take(A, i, true, 2900)).toBe(false); // taking was set before the client was called
    expect(controller.take(A, takeOf(A, 2700), true, 3000)).toBe(false); // nor another take of the market while one is out
    expect(takes.map((t) => t.intent)).toEqual([i]);
    takes[0]!.answer({ kind: 'none', limit: 2900 });
    await flush();
    expect(controller.take(A, i, true, 2900)).toBe(true); // answered: a new press is a new take
    expect(takes).toHaveLength(2);
  });

  it('a press during the hold after an unknown take sends nothing, and a press after the hold ends sends again', async () => {
    const { clock, takes, controller } = setup();
    const i = takeOf(A);
    controller.stateHeard(A, 0);
    controller.take(A, i, true, 2900);
    takes[0]!.answer({ kind: 'unknown' });
    await flush();
    expect(controller.take(A, i, true, 2900)).toBe(false);
    clock.advance(TAKE_HOLD_MS - 1);
    expect(controller.take(A, i, true, 2900)).toBe(false);
    expect(takes).toHaveLength(1); // never resent blind
    clock.advance(1);
    expect(controller.get(A).takeHold).toBeNull();
    expect(controller.take(A, i, true, 2900)).toBe(true);
    expect(takes).toHaveLength(2);
  });

  it('says each result in its words and clears the old note when a take is sent again', async () => {
    const { takes, controller } = setup();
    const i = takeOf(A);
    const answers: [TicketTakeResult, string][] = [
      [{ kind: 'partial', filled: 100, left: 100, limit: 2900 }, 'Partly filled: took 1 of 2 contracts at 29¢ or better'],
      [{ kind: 'none', limit: 2900 }, 'Nothing filled'],
      [{ kind: 'refused', reason: 'not-crossing' }, 'Not taken: the price is no longer the best price'],
      [{ kind: 'not-placed', code: 'insufficient_balance', limit: 2900 }, 'Nothing was placed.'],
    ];
    for (const [r, words] of answers) {
      controller.take(A, i, true, 2900);
      expect(controller.get(A).takeNote).toBe('');
      expect(controller.get(A).takeNoteAt).toBeNull();
      takes.at(-1)!.answer(r);
      await flush();
      expect(controller.get(A).takeNote).toContain(words);
      expect(controller.get(A).takeHold).toBeNull(); // only an unknown outcome holds
    }
  });

  it('holds Take after a take that was placed but whose fill cannot be read, like an unknown one, and reports it to the alerts', async () => {
    const told: TicketTakeResult[] = [];
    const { takes, controller } = setup((r) => told.push(r));
    const i = takeOf(A);
    controller.stateHeard(A, 0);
    controller.take(A, i, true, 2900);
    takes[0]!.answer({ kind: 'unreadable', placed: true, limit: 2900 });
    await flush();
    expect(controller.get(A).takeNote).toContain('could not read how much filled');
    expect(controller.get(A).takeHold).toEqual({ position: 0 });
    expect(told).toEqual([{ kind: 'unreadable', placed: true, limit: 2900 }]);
    expect(unknownStake(controller.snapshot().values())).toBe('an order whose outcome is unknown');
    controller.stateHeard(A, 100);
    expect(controller.get(A).takeHold).toBeNull();
  });

  it('keeps a hold taken against an unknown position when a state is heard: only its 10 s ends it', async () => {
    const { clock, takes, controller } = setup();
    const i = takeOf(A);
    controller.take(A, i, true, 2900);
    takes[0]!.answer({ kind: 'unknown' });
    await flush();
    expect(controller.get(A).takeHold).toEqual({ position: null });
    controller.stateHeard(A, 100);
    expect(controller.get(A).takeHold).not.toBeNull();
    clock.advance(TAKE_HOLD_MS);
    expect(controller.get(A).takeHold).toBeNull();
  });

  it('clears the take’s note when a state shows another position, as the Close’s note does, and not before', async () => {
    const { takes, controller } = setup();
    const i = takeOf(A);
    controller.stateHeard(A, 0);
    controller.take(A, i, true, 2900);
    takes[0]!.answer({ kind: 'none', limit: 2900 });
    await flush();
    expect(controller.get(A).takeNote).toContain('Nothing filled');
    controller.stateHeard(A, 0);
    expect(controller.get(A).takeNote).toContain('Nothing filled');
    controller.stateHeard(A, 100);
    expect(controller.get(A).takeNote).toBe('');
  });

  it('holds Take after an unknown take, never resends it, and releases only when a state shows another position', async () => {
    const { takes, controller } = setup();
    const i = takeOf(A);
    controller.stateHeard(A, 0);
    controller.take(A, i, true, 2900);
    takes[0]!.answer({ kind: 'unknown' });
    await flush();
    expect(controller.get(A).takeHold).toEqual({ position: 0 });
    expect(controller.get(A).takeNote).toContain('may have gone');
    expect(controller.take(A, i, true, 2900)).toBe(false); // held: a press during the hold sends nothing
    controller.stateHeard(A, 0); // the same position: still held
    expect(controller.get(A).takeHold).not.toBeNull();
    controller.stateHeard(A, 100); // the position changed: the take did go, and the hold ends
    expect(controller.get(A).takeHold).toBeNull();
    expect(takes).toHaveLength(1); // nothing was ever sent again
  });

  it('releases the hold after 10 s without a state that shows another position, and a rejected request is an unknown outcome', async () => {
    const { clock, takes, controller } = setup();
    const i = takeOf(A);
    controller.take(A, i, true, 2900);
    takes[0]!.answer({ kind: 'unknown' });
    await flush();
    clock.advance(TAKE_HOLD_MS - 1);
    expect(controller.get(A).takeHold).not.toBeNull();
    clock.advance(1);
    expect(controller.get(A).takeHold).toBeNull();

    const c2 = new TicketController({ preview: () => never(), cancel: () => never(), amend: () => never(), take: () => Promise.reject(new Error('x')), place: () => never(), close: () => never(), putBack: () => never() }, clock.timers, clock.now);
    c2.take(A, i, true, 2900);
    await flush();
    expect(c2.get(A).takeHold).not.toBeNull();
    expect(c2.get(A).taking).toBe(false);
  });

  it('keeps a hold and a note per market: another market is not held by them', async () => {
    const { takes, controller } = setup();
    const i = takeOf(A);
    controller.take(A, i, true, 2900);
    takes[0]!.answer({ kind: 'unknown' });
    await flush();
    expect(controller.get(B).takeHold).toBeNull();
    expect(controller.get(B).takeNote).toBe('');
    const j = takeOf(B);
    expect(controller.take(B, j, true, 2900)).toBe(true);
  });

  it('tells its listener of a take result with the take it was for, and a failing report does not undo the hold', async () => {
    const told: [TicketTakeResult, TicketIntent][] = [];
    const { takes, controller } = setup((r, i) => {
      told.push([r, i]);
      throw new Error('the alerts failed');
    });
    const i = takeOf(A);
    controller.take(A, i, true, 2900);
    takes[0]!.answer({ kind: 'unknown' });
    await flush();
    expect(told).toEqual([[{ kind: 'unknown' }, i]]);
    expect(controller.get(A).takeHold).not.toBeNull();
    expect(controller.get(A).taking).toBe(false);
  });

  it('gives the tab’s stake while a take hold stands and not after a state ends it', async () => {
    const { takes, controller } = setup();
    const i = takeOf(A);
    controller.stateHeard(A, 0);
    controller.take(A, i, true, 2900);
    expect(unknownStake(controller.snapshot().values())).toBe('an order whose outcome is unknown'); // in flight
    takes[0]!.answer({ kind: 'filled', filled: 100, left: 0, limit: 2900 });
    await flush();
    expect(unknownStake(controller.snapshot().values())).toBeNull();
    controller.take(A, i, true, 2900);
    takes[1]!.answer({ kind: 'unknown' });
    await flush();
    expect(unknownStake(controller.snapshot().values())).toBe('an order whose outcome is unknown');
    controller.stateHeard(A, 100);
    expect(unknownStake(controller.snapshot().values())).toBeNull();
  });
});

describe('orders from the chart through the controller (fluffyfiesta\'s decision 29 point 2)', () => {
  const A = 'KXA-26NOV21-B1';
  const B = 'KXB-26NOV21-B1';
  const TAB = 'tab-chart-1';
  const at = (ticker: string, price: number): TicketIntent => ({ ticker, side: 'yes', action: 'buy', price, count: 100 });

  function setup() {
    const clock = fakeTimers();
    const previews: { intent: TicketIntent; answer: (p: TicketPreview) => void; fail: () => void }[] = [];
    const places: { intent: TicketIntent; postOnly: boolean; answer: (r: TicketPlaceResult) => void }[] = [];
    const cancels: { key: string; answer: (r: TicketCancelResult) => void; fail: () => void }[] = [];
    const amends: { key: string; price: number; count: number; answer: (r: TicketAmendResult) => void; fail: () => void }[] = [];
    const closes: { ticker: string; answer: (r: TicketCloseResult) => void }[] = [];
    const client = {
      preview: (i: TicketIntent) => new Promise<TicketPreview>((answer, fail) => previews.push({ intent: i, answer, fail: () => fail(new Error('x')) })),
      place: (i: TicketIntent, postOnly: boolean) => new Promise<TicketPlaceResult>((answer) => places.push({ intent: i, postOnly, answer })),
      cancel: (key: string) => new Promise<TicketCancelResult>((answer, fail) => cancels.push({ key, answer, fail: () => fail(new Error('x')) })),
      amend: (key: string, price: number, count: number) => new Promise<TicketAmendResult>((answer, fail) => amends.push({ key, price, count, answer, fail: () => fail(new Error('x')) })),
      close: (t: string) => new Promise<TicketCloseResult>((answer) => closes.push({ ticker: t, answer })),
      take: () => never<TicketTakeResult>(),
      putBack: () => never<never>(),
    };
    const controller = new TicketController(client, clock.timers, clock.now, undefined, undefined, () => TAB);
    return { clock, previews, places, cancels, amends, closes, controller };
  }
  const filled = (ticker: string) => takeTicketFill(TAB, ticker, ticketFillNow());
  // An armed click is what reaches `oneClickPlace`: armed for each case, and back to disarmed after it.
  beforeEach(() => {
    resetOneClickForTests();
    armOneClick([]);
  });
  afterEach(() => {
    for (const t of [A, B]) filled(t);
    resetOneClickForTests();
  });

  it('previews that very intent first, and sends only on a clean preview with the toggle unchanged', async () => {
    const { previews, places, controller } = setup();
    const off = controller.oneClickPlace(A, at(A, 2300), false);
    expect(previews.map((p) => p.intent)).toEqual([at(A, 2300)]);
    expect(places).toHaveLength(0); // nothing goes before the check
    previews[0]!.answer(okPreview());
    await expect(off).resolves.toBe('sent');
    expect(places.map((p) => [p.intent, p.postOnly])).toEqual([[at(A, 2300), false]]);
    expect(controller.get(A).sending).toBe(true);
    controller.setPostOnly(true);
    const on = controller.oneClickPlace(B, at(B, 2200), true);
    previews[1]!.answer(okPreview());
    await expect(on).resolves.toBe('sent');
    expect(places[1]!.postOnly).toBe(true);
    expect(filled(A)).toBeNull();
    expect(filled(B)).toBeNull();
  });

  it('sends nothing and fills the ticket when over a cap, would fill at once, unreadable, rejected, stale, or the toggle changed', async () => {
    const cases: [string, (c: ReturnType<typeof setup>) => void][] = [
      ['over a cap', (c) => c.previews[0]!.answer(okPreview({ overCap: true, dayCostAfter: 6_000_000 }))],
      ['would fill at once', (c) => c.previews[0]!.answer(okPreview({ wouldCross: true }))],
      ['would fill at once not said', (c) => c.previews[0]!.answer({ ...okPreview(), wouldCross: undefined } as unknown as TicketPreview)],
      ['unreadable', (c) => c.previews[0]!.answer({ kind: 'unavailable', reason: 'no-live-book' })],
      ['rejected', (c) => c.previews[0]!.fail()],
      ['stale', (c) => {
        c.clock.advance(PREVIEW_MAX_AGE_MS + 1);
        c.previews[0]!.answer(okPreview());
      }],
      ['the toggle changed', (c) => {
        c.controller.setPostOnly(true);
        c.previews[0]!.answer(okPreview());
      }],
    ];
    for (const [name, answer] of cases) {
      const c = setup();
      const click = c.controller.oneClickPlace(A, { ticker: A, side: 'no', action: 'buy', price: 7400, count: 100 }, false);
      answer(c);
      await expect(click, name).resolves.toBe('filled');
      expect(c.places, name).toHaveLength(0);
      expect(filled(A), name).toEqual({ ticker: A, side: 'no', price: 7400 });
    }
  });

  it('sends nothing and fills the ticket when One-click is disarmed while the preview is asked', async () => {
    const { previews, places, controller } = setup();
    const click = controller.oneClickPlace(A, at(A, 2300), false);
    expect(previews).toHaveLength(1); // armed at the click: the preview is asked
    disarmOneClick(); // a stop, or the owner's press, while the preview is open
    previews[0]!.answer(okPreview()); // a clean preview
    await expect(click).resolves.toBe('filled');
    expect(places).toHaveLength(0);
    expect(controller.get(A).sending).toBe(false);
    expect(filled(A)).toEqual({ ticker: A, side: 'yes', price: 2300 });
  });

  it('is held, sending and filling nothing, while a place for the market is in flight, and under a place hold for that intent', async () => {
    const { previews, places, controller } = setup();
    expect(controller.send(A, at(A, 2500), true)).toBe(true);
    await expect(controller.oneClickPlace(A, at(A, 2400), false)).resolves.toBe('held');
    expect(previews).toHaveLength(0);
    places[0]!.answer({ kind: 'unknown' });
    await flush();
    await expect(controller.oneClickPlace(A, at(A, 2500), false)).resolves.toBe('held'); // the held intent
    expect(previews).toHaveLength(0);
    expect(filled(A)).toBeNull();
    // Another intent is checked; a place that goes while its preview is asked holds it after the check.
    const click = controller.oneClickPlace(A, at(A, 2400), false);
    expect(previews).toHaveLength(1);
    controller.stateHeard(A, 0);
    expect(controller.send(A, at(A, 2300), true)).toBe(true);
    previews[0]!.answer(okPreview());
    await expect(click).resolves.toBe('held');
    expect(places).toHaveLength(2);
    expect(filled(A)).toBeNull();
  });

  it('a move is one per order key at a time, and each result gives its note', async () => {
    const { amends, cancels, controller } = setup();
    expect(controller.amend(A, 'k1', 2300, 100)).toBe(true);
    expect(controller.amend(A, 'k1', 2200, 100)).toBe(false);
    expect(controller.amend(A, 'k2', 2200, 200)).toBe(true);
    expect(amends.map((m) => [m.key, m.price, m.count])).toEqual([['k1', 2300, 100], ['k2', 2200, 200]]);
    expect(controller.get(A).moving).toEqual(['k1', 'k2']);
    expect(unknownStake([controller.get(A)])).toBe('an order whose outcome is unknown');
    const results: TicketAmendResult[] = [{ kind: 'amended', filled: 0, left: 100 }, { kind: 'refused', reason: 'daily-cap' }, { kind: 'not-amended', code: 'order_not_found' }, { kind: 'unknown' }];
    amends[0]!.answer(results[0]!);
    await flush();
    expect(controller.get(A).moveNote).toBe('Moved.');
    expect(controller.get(A).moving).toEqual(['k2']);
    expect(controller.amend(A, 'k1', 2100, 100)).toBe(true); // the first move answered: the key may move again
    amends[1]!.answer(results[1]!);
    await flush();
    expect(controller.get(A).moveNote).toBe(moveText(results[1]!));
    expect(moveText(results[1]!)).toMatch(/^Not moved: .+\.$/);
    expect(moveText(results[2]!)).toMatch(/^Not moved: .+\.$/);
    amends[2]!.fail();
    await flush();
    expect(controller.get(A).moveNote).toBe("The move's outcome is unknown: check the orders list.");
    expect(moveText(results[3]!)).toBe(controller.get(A).moveNote);
    expect(controller.get(A).moving).toEqual([]);
    // A move of an order whose cancel is in flight sends nothing.
    expect(controller.cancel(A, 'k3')).toBe(true);
    expect(controller.amend(A, 'k3', 2300, 100)).toBe(false);
    expect(amends).toHaveLength(3);
    expect(cancels).toHaveLength(1);
  });

  it('a cancel is one per order key at a time, for the ticket and the chart alike, with the ticket’s notes, and the panel shows it', async () => {
    const { cancels, controller } = setup();
    expect(controller.cancel(A, 'k1')).toBe(true);
    expect(controller.cancel(A, 'k1')).toBe(false);
    expect(controller.cancel(B, 'k1')).toBe(false); // one set, whichever market asks
    expect(controller.cancel(A, 'k2')).toBe(true);
    expect(cancels.map((c) => c.key)).toEqual(['k1', 'k2']);
    expect(controller.get(A).cancelling).toEqual(['k1', 'k2']);
    cancels[0]!.answer({ kind: 'canceled' });
    await flush();
    expect(controller.get(A).cancelNote).toBe('Cancelled.');
    expect(controller.get(A).cancelling).toEqual(['k2']);
    const html = renderToStaticMarkup(<TicketPanel client={idleClient} controller={controller} tabId={TAB} active ticker={A} yesBid={2400} yesAsk={2600} />);
    expect(html).toContain('Cancelled.');
    cancels[1]!.fail();
    await flush();
    expect(controller.get(A).cancelNote).toContain('did not confirm the cancel');
    expect(controller.cancel(A, 'k1')).toBe(true);
  });

  it('the chart’s Close goes only while the last state heard offered the Close, against the position last heard', async () => {
    const { closes, controller } = setup();
    expect(controller.closeFromChart(A)).toBe(false); // no state heard
    controller.stateHeard(A, 200);
    expect(controller.closeFromChart(A)).toBe(false); // the state offered no Close
    controller.stateHeard(A, 200, true);
    controller.stateLost(A);
    expect(controller.closeFromChart(A)).toBe(false); // not heard now
    controller.stateHeard(A, 200, true);
    expect(controller.closeFromChart(B)).toBe(false);
    expect(controller.closeFromChart(A)).toBe(true);
    expect(controller.closeFromChart(A)).toBe(false); // closing
    expect(closes.map((c) => c.ticker)).toEqual([A]);
    closes[0]!.answer({ kind: 'unknown', putBack: 0 });
    await flush();
    expect(controller.get(A).closeHold).toEqual({ position: 200 });
    expect(controller.closeFromChart(A)).toBe(false); // held after an unknown outcome
    expect(closes).toHaveLength(1);
  });

  it('the ticket panel uses the controller it is given', async () => {
    const { places, controller } = setup();
    controller.send(A, at(A, 2500), true);
    places[0]!.answer({ kind: 'refused', reason: 'daily-cap' });
    await flush();
    const note = placeText({ kind: 'refused', reason: 'daily-cap' }, false);
    const given = renderToStaticMarkup(<TicketPanel client={idleClient} controller={controller} tabId={TAB} active ticker={A} yesBid={2400} yesAsk={2600} />);
    expect(given).toContain(note);
    const own = renderToStaticMarkup(<TicketPanel client={idleClient} tabId={TAB} active ticker={A} yesBid={2400} yesAsk={2600} />);
    expect(own).not.toContain(note);
  });
});

// ---- the count an armed click places, and the orders where they rest (plan step 6) -------------------------------------------------

describe('the ticket’s count for an armed click on the chart (fluffyfiesta\'s decision 29 point 2)', () => {
  const A = 'KXCOUNT-26NOV28-B1';
  const B = 'KXCOUNT-26NOV28-B2';
  const controllerOf = () => new TicketController(idleClient, fakeTimers().timers);

  it('keeps one count per market; none before a ticket reports, and none again after it reports null', () => {
    const controller = controllerOf();
    expect(controller.countFor(A)).toBeNull(); // no ticket has reported
    const snap = controller.snapshot();
    controller.setCount(A, 300);
    controller.setCount(B, 100);
    expect(controller.countFor(A)).toBe(300);
    expect(controller.countFor(B)).toBe(100);
    expect(controller.snapshot()).toBe(snap); // read at the click: no listener is told, no re-render
    controller.setCount(A, null);
    expect(controller.countFor(A)).toBeNull();
    expect(controller.countFor(B)).toBe(100); // another market's count is its own
  });

  it('fails closed on a count that is not a positive safe integer', () => {
    const controller = controllerOf();
    for (const bad of [0, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '200' as unknown as number, undefined as unknown as number]) {
      controller.setCount(A, 200);
      controller.setCount(A, bad);
      expect(controller.countFor(A)).toBeNull();
    }
  });

  // The panel's effect is `reportCount`, run for its market and count text (a static render runs no effects, so the function the effect calls is driven here).
  it('the panel reports the count it holds, as the intent would carry it, and null for a count that does not parse', () => {
    const controller = controllerOf();
    const stop = reportCount(controller, A, '3');
    expect(controller.countFor(A)).toBe(300);
    const check = intentOf(A, { ...INITIAL_FORM, priceText: '25', countText: '3' });
    expect(check.ok && check.intent.count).toBe(controller.countFor(A)); // the same 0.01-contract units Send would send
    stop();
    for (const [text, count] of [[' 2 ', 200], ['abc', null], ['0', null], ['1.5', null], ['', null], ['10001', null]] as const) {
      const off = reportCount(controller, A, text);
      expect(controller.countFor(A)).toBe(count);
      off();
    }
  });

  it('the panel reports null for the market it leaves (unmounted or switched), and a typed change replaces the count', () => {
    const controller = controllerOf();
    let stopA = reportCount(controller, A, '1');
    stopA(); // the count text changed: the effect stops, then runs with the new text
    stopA = reportCount(controller, A, '4');
    expect(controller.countFor(A)).toBe(400);
    stopA(); // switched to B (the panel is keyed by the market) or gone
    const stopB = reportCount(controller, B, '2');
    expect(controller.countFor(A)).toBeNull();
    expect(controller.countFor(B)).toBe(200);
    stopB();
    expect(controller.countFor(B)).toBeNull();
  });

  it('a ticket that only rendered has reported nothing: its market has no count', () => {
    const controller = controllerOf();
    renderToStaticMarkup(<TicketPanel client={idleClient} controller={controller} tabId="t-count" active ticker={A} yesBid={2400} yesAsk={2600} />);
    expect(controller.countFor(A)).toBeNull();
  });
});

describe('the ticket’s own orders where they rest (plan step 6)', () => {
  const k1 = { orderKey: 'k1', side: 'yes', action: 'buy', price: 2500, count: 100, state: 'resting' } as const;
  const k2 = { orderKey: 'k2', side: 'yes', action: 'buy', price: 3000, count: 100, state: 'resting' } as const;
  const state = held(0, { orders: [k1, k2] });
  const moved: AccountOrder[] = [{ ...k1, ticker: TICKER, price: 2200, count: 200 }];

  it('with the account view’s orders, a moved order is listed at its new price and count, with its key, so Cancel still cancels it', () => {
    const market = marketView(state, moved);
    expect(market.orders).toEqual([
      { key: 'k1', text: 'Buy YES 2 @ 22¢ · resting' },
      { key: 'k2', text: 'Buy YES 1 @ 30¢ · resting' },
    ]);
    const html = view({ market });
    expect(html).toContain('Buy YES 2 @ 22¢ · resting');
    expect(html).not.toContain('@ 25¢');
    expect(html).toContain('aria-label="Cancel: Buy YES 2 @ 22¢ · resting"');
    expect(enabledButton(html, 'Cancel')).toBe(true);
    expect(html).not.toContain('k1');
  });

  it('without the account view’s orders, the ticket’s state as it is; with no state yet, the orders are not known', () => {
    expect(marketView(state, undefined)).toEqual(stateView(state));
    expect(marketView(state, null)).toEqual(stateView(state));
    expect(marketView(state, [])).toEqual(stateView(state));
    expect(marketView(undefined, moved)).toEqual(stateView(undefined));
    const html = renderToStaticMarkup(<TicketPanel client={idleClient} tabId="t-resting" active ticker={TICKER} yesBid={2400} yesAsk={2600} accountOrders={moved} />);
    expect(html).toContain('Orders: not known yet'); // the state comes by its subscription, an effect
  });
});
