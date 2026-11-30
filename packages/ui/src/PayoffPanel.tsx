/**
 * The Payoff panel: what a basket of buy-only legs on one event pays on every outcome, from the core's pushed preview. It places no
 * orders. The owner adds legs from the event's markets (a side and a size) and edits the size in place and a typed "what if" price in
 * cents (empty is the live book); the core prices them, and the panel shows the order costs, the summary line, the outcome table with
 * its "close now" row, and why there are no figures when there are none.
 *
 * It has its own search box and event, and follows one more: a Shift+click on a price in the grid or the ladder adds a leg to the one
 * draft in `payoff-drafts.ts`, and the section moves to that event. The draft lives in that store, in memory only: the store holds the
 * legs, not the panel's React state, so that a click elsewhere can add a leg; they are not saved, and a different event starts with none. All the logic (merging legs, reading the typed
 * text, the words and the figures) is in `payoff-model.ts`; this file wires state and draws. The risk graph is drawn above the summary,
 * only while the summary shows. The five preset cards sit between the summary and the legs: their settings (ends and size per card) are
 * in the same page-level store as the legs, the settings are turned into what is sent (`presetSpecs`) and the core's cards into words
 * (`cardsDisplay`); "Use these legs" replaces the legs. Whether the section is open and which
 * card is open are kept in memory; a new event resets the open card.
 *
 * In a tab (the `tab` prop) the section is the page's Strategy: no search box, the tab's event, and the draft of that tab alone (one
 * tab's legs are never another's). It tells the tab registry whether the tab holds payoff legs (a stake that stops the tab being replaced).
 */
import type { PayoffLeg, PayoffPresetKind } from '@improvedbroccoli/protocol';
import { IconX } from '@tabler/icons-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Icon, Select, TextInput, type SelectOption } from './controls';
import table from './controls/table.module.css';
import text from './controls/text.module.css';
import toolbar from './controls/toolbar.module.css';
import { useAppSettings } from './app-settings';
import { liveClient } from './channel';
import { getMarket, isCancelled } from './data';
import { chooseMarket, type GridSource } from './event-grid-model';
import { MarketPicker } from './MarketPicker';
import { referenceQuantity } from './payoff-clicks';
import { cardsDisplay } from './payoff-cards-display';
import { presetSpecs } from './payoff-cards';
import { cardsFor, changePayoffCards, DEFAULT_CARDS, changePayoffDraft, dropOtherEvent, getPayoffDraft, legsFor, usePayoffDraft, WINDOW_TAB, type CardSetting } from './payoff-drafts';
import { addLeg, legsFromBuild, payoffDisplay, readSize, removeLeg, setPrice, setQuantity, sizeText, wireLegs, type DraftLeg, type PayoffLegRow, type Tone } from './payoff-model';
import { PayoffCards } from './PayoffCards';
import { PayoffRiskGraph } from './PayoffRiskGraph';
import { sideTone, toneClass as semanticTone } from './theme/semantic';
import { reportStake } from './shell/tab-registry';
import { usePayoff } from './use-payoff';
import s from './PayoffPanel.module.css';

/** The core's words for a refusal, and that improvedbroccoli asks again by itself (`use-payoff.ts`, every 5 s), as the grid and the ladder say it. */
const refusalLine = (message: string): string => `${message}${/[.!?]$/.test(message) ? '' : '.'} improvedbroccoli is trying again.`;

type SizeEdits = Record<string, { text: string; problem: string | null }>;
const NO_EDITS: SizeEdits = {};

const SIDE_OPTIONS: SelectOption<'yes' | 'no'>[] = [
  { value: 'yes', label: 'YES' },
  { value: 'no', label: 'NO' },
];

/** The text colour for a result by its sign (the model decides the tone; a flat result keeps the normal text colour). */
const toneClass = (tone: Tone | null): string => (tone === 'up' ? `${text.up}` : tone === 'down' ? `${text.down}` : '');

const NO_ROW: PayoffLegRow = { key: '', cost: null, combined: false, livePrice: null, refused: null };

export interface PayoffTab {
  tabId: string;
  eventTicker: string;
}

export function PayoffPanel({ tab }: { tab?: PayoffTab } = {}) {
  const tabId = tab?.tabId ?? WINDOW_TAB;
  const [own, setOwn] = useState<GridSource>(() => ({ event: tab?.eventTicker ?? getPayoffDraft().event, selected: undefined }));
  const eventTicker = tab ? tab.eventTicker : own.event;
  // Cancels the market pick on its way from this section's own search, if any.
  const lookup = useRef<(() => void) | undefined>(undefined);
  const [pickNote, setPickNote] = useState('');

  // The draft legs are in the page-level store (they outlast the mount, and a mount starts under the draft's event); the size texts being typed (kept while the field has the focus so what is typed is not rewritten under the cursor) are
  // this mount's own. Both belong to the event they were made under: under another event they read as empty, so the first render after a
  // change of event sends no legs.
  const draft = usePayoffDraft(tabId);
  const [openKind, setOpenKind] = useState<PayoffPresetKind | null>(null);
  const [editState, setEditState] = useState<{ event: string | undefined; edits: SizeEdits }>({ event: undefined, edits: {} });
  const legsInUse = useMemo(() => legsFor(draft, eventTicker), [draft, eventTicker]);
  const sizeEdits = editState.event === eventTicker ? editState.edits : NO_EDITS;
  const changeLegs = (change: (legs: readonly DraftLeg[]) => DraftLeg[]) => changePayoffDraft(tabId, eventTicker, change);
  const changeEdits = (change: (edits: SizeEdits) => SizeEdits) =>
    setEditState((d) => ({ event: eventTicker, edits: change(d.event === eventTicker ? d.edits : {}) }));

  // A change of event drops the stored draft, so coming back to an earlier event starts with no legs. The reads above already give none
  // under another event, so the first render under the new event sends none either. This also runs on mount, where legs kept under the
  // same event stay.
  useEffect(() => {
    dropOtherEvent(tabId, eventTicker);
    setEditState((d) => (Object.keys(d.edits).length === 0 ? d : { event: undefined, edits: {} }));
    setOpenKind(null);
  }, [tabId, eventTicker]);

  // A click in the grid or the ladder moves the draft to the clicked event: this section follows it. The draft is read fresh, after the
  // effect above has dropped the old event's legs, so an event chosen here is not pulled back to the old draft's event. A tab's event is
  // the tab's: it follows nothing.
  useEffect(() => {
    if (tab) return;
    const event = getPayoffDraft().event;
    if (event !== undefined && event !== own.event) {
      // A market pick still on its way from this section's own search would move it to the picked event and lose the click's legs.
      lookup.current?.();
      lookup.current = undefined;
      setPickNote('');
      setOwn({ event, selected: undefined });
    }
  }, [tab, draft, own.event]);

  // Payoff legs in this tab's draft are something at stake (a tab holding them is never replaced).
  const hasLegs = legsInUse.length > 0;
  useEffect(() => {
    if (tab) reportStake(tab.tabId, 'legs', hasLegs ? 'payoff legs' : null);
  }, [tab, hasLegs]);

  const wire = useMemo(() => wireLegs(legsInUse), [legsInUse]);
  // The store keeps the last settings it read when a reload fails, so any state's value counts; only a value that cannot be used falls
  // back to one contract. The same rule as a click on a bid or an ask uses.
  const appSettings = useAppSettings();
  const referenceSize = referenceQuantity(appSettings.settings.referenceSize);
  // The cards' settings belong to the event too (under another event they read as the defaults), so the first render under a new
  // event sends the default cards.
  const cards = useMemo(() => cardsFor(draft, eventTicker), [draft, eventTicker]);
  const sent = useMemo(() => presetSpecs(cards, referenceSize), [cards, referenceSize]);
  const { view, error, retry } = usePayoff(eventTicker, wire.legs, sent);
  const display = useMemo(() => payoffDisplay(view, legsInUse, wire.legs), [view, legsInUse, wire.legs]);
  const cardsView = useMemo(() => cardsDisplay(view?.presets ?? null, view?.markets ?? []), [view]);
  // Withheld cards show their reason unless the panel's own message already gives it: an event not found, no fresh read of it, or an event
  // the panel doesn't support. The section is hidden only while that message is on screen: while the legs are updating the panel's
  // message is null, so the section stays, with its reason.
  const ownMessage =
    display.message !== null &&
    view !== null && (view.kind === null || (view.figures.kind === 'withheld' && (view.figures.reason === 'event-not-found' || view.figures.reason === 'no-fresh-event-read')));
  const [cardsOpen, setCardsOpen] = useState(true);
  const changeCards = (kind: PayoffPresetKind, change: (c: CardSetting) => CardSetting) =>
    changePayoffCards(tabId, eventTicker, (all) => {
      const before = all[kind];
      const after = change(before);
      // A change that changes nothing returns the same settings, so the draft is not replaced.
      return after.from === before.from && after.to === before.to && after.quantity === before.quantity ? all : { ...all, [kind]: after };
    });
  // "Use these legs": the build's legs replace the panel's, each at the live book; the size edits being typed go too.
  const useLegs = (legs: PayoffLeg[]) => {
    changeLegs(() => legsFromBuild(legs));
    setEditState({ event: undefined, edits: {} });
  };

  // A market picked in the search box opens its event, as in the ladder.
  const [pickerKey, setPickerKey] = useState(0);
  useEffect(() => () => lookup.current?.(), []);
  const pick = (ticker: string) => {
    lookup.current?.();
    setPickNote('Opening its event…');
    const pending = getMarket(ticker, false);
    lookup.current = pending.cancel;
    pending.promise.then(
      ({ market }) => {
        lookup.current = undefined;
        setPickerKey((k) => k + 1);
        if (!market.eventTicker) {
          setPickNote('improvedbroccoli has no event for this market.');
          return;
        }
        setPickNote('');
        setOwn(chooseMarket(market.eventTicker, market.ticker));
      },
      (err: unknown) => {
        if (isCancelled(err)) return;
        lookup.current = undefined;
        setPickNote(err instanceof Error ? err.message : 'could not open the event');
      },
    );
  };

  // The size a new leg starts at: the reference size setting once the settings are read (one contract until then); typing wins.
  const [addSize, setAddSize] = useState(sizeText(referenceSize));
  const addSizeTouched = useRef(false);
  useEffect(() => {
    if (!addSizeTouched.current) setAddSize(sizeText(referenceSize));
  }, [referenceSize]);

  // The add-leg row.
  const markets = useMemo(() => view?.markets ?? [], [view]);
  const [addMarket, setAddMarket] = useState('');
  const [addSide, setAddSide] = useState<'yes' | 'no'>('yes');
  const addTicker = markets.some((m) => m.ticker === addMarket) ? addMarket : (markets[0]?.ticker ?? '');
  // Rebuilt only when the tickers or labels change, not on every push.
  const marketsKey = markets.map((m) => `${m.ticker}\u0000${m.label}`).join('\u0001');
  const marketOptions = useMemo<SelectOption<string>[]>(() => {
    if (marketsKey === '') return [{ value: '', label: '–' }];
    return marketsKey.split('\u0001').map((entry) => {
      const [value = '', label = ''] = entry.split('\u0000');
      return { value, label: label || value };
    });
  }, [marketsKey]);
  const addRead = readSize(addSize);
  const canAdd = addTicker !== '' && addRead.quantity !== null;
  const add = () => {
    const quantity = addRead.quantity;
    if (addTicker === '' || quantity === null) return;
    changeLegs((legs) => addLeg(legs, { ticker: addTicker, side: addSide, quantity }));
    addSizeTouched.current = false;
    setAddSize(sizeText(referenceSize));
  };

  const labelOf = (ticker: string) => markets.find((m) => m.ticker === ticker)?.label || ticker;
  const rowOf = (key: string): PayoffLegRow => display.legs.find((r) => r.key === key) ?? { ...NO_ROW, key };
  const stateText = !eventTicker
    ? 'Search for a market above, or Shift+click a price in the grid or the ladder, to preview a payoff.'
    : !error && view === null
      ? 'Reading the event…'
      : null;
  const dropEdit = (key: string) =>
    changeEdits((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });

  return (
    <div className={s.panel} data-testid="payoff" data-event={eventTicker} data-tab={tab?.tabId}>
      {!tab && (
        <div className={toolbar.toolbar}>
          <MarketPicker key={pickerKey} client={liveClient} onPick={pick} />
          {eventTicker && (
            <>
              <span className={toolbar.divider} />
              <span data-testid="payoff-event" className={`${s.eventName} ${text.strong}`}>
                {eventTicker}
              </span>
            </>
          )}
          {pickNote && <span className={toolbar.note}>{pickNote}</span>}
        </div>
      )}
      <div className={s.scroll}>
        {stateText && (
          <div data-testid="payoff-state" className={s.state}>
            {stateText}
          </div>
        )}
        {error && (
          <div data-testid="payoff-error" className={`${s.state} ${s.errorRow} ${text.warning}`}>
            <span>{refusalLine(error)}</span>
            <Button small data-testid="payoff-retry" title="Ask the core for the payoff again" onClick={retry}>
              Try again
            </Button>
          </div>
        )}

        {display.message && (
          <div className={s.messages}>
            <span className={s.message} data-testid="payoff-message">
              {display.message}
            </span>
          </div>
        )}
        {display.ownerNote && (
          <div className={s.messages}>
            <span className={s.message} data-testid="payoff-owner-note">
              {display.ownerNote}
            </span>
          </div>
        )}

        {eventTicker && (legsInUse.length > 0 || display.updating) && (
          // Always in its place, so the legs table never moves; only the shown state carries the test id.
          <span className={`${s.updating} ${display.updating ? '' : s.updatingHidden}`} data-testid={display.updating ? 'payoff-updating' : undefined} aria-hidden={!display.updating}>
            Updating…
          </span>
        )}

        {(display.summary || display.leftOut || display.held) && (
          <div className={s.block}>
            {display.summary && view?.figures.kind === 'value' && (
              <PayoffRiskGraph figures={view.figures.value} outcomes={display.outcomes} dimmed={display.updating} />
            )}
            {display.summary && (
              <section className={`${s.summary} ${display.updating ? s.dimmed : ''}`} data-testid="payoff-summary" aria-label="Summary">
                <span className={s.summaryItem}>
                  <span className={s.label}>Cost (at most)</span>
                  <span className={`${s.value} ${semanticTone('value')}`} data-testid="payoff-summary-cost">
                    {display.summary.cost}
                  </span>
                </span>
                <span className={s.summaryItem}>
                  <span className={s.label}>Best case</span>
                  <span className={`${s.value} ${toneClass(display.summary.maxProfitTone)}`} data-testid="payoff-summary-max-profit">
                    {display.summary.maxProfit}
                  </span>
                </span>
                <span className={s.summaryItem}>
                  <span className={s.label}>Worst case</span>
                  <span className={`${s.value} ${toneClass(display.summary.maxLossTone)}`} data-testid="payoff-summary-max-loss">
                    {display.summary.maxLoss}
                  </span>
                </span>
                <span className={s.summaryItem}>
                  <span className={s.label}>Close now</span>
                  <span className={`${s.value} ${toneClass(display.summary.closeNowTone)}`} data-testid="payoff-summary-close-now">
                    {display.summary.closeNow}
                  </span>
                </span>
                <span className={s.summaryItemWide}>
                  <span className={s.label}>Market view</span>
                  <span className={`${s.value} ${semanticTone('value')}`} data-testid="payoff-summary-market">
                    {display.summary.market}
                  </span>
                </span>
                <span className={s.summaryItemWide}>
                  <span className={s.label}>My view</span>
                  <span className={`${s.value} ${semanticTone('value')}`} data-testid="payoff-summary-mine">
                    {display.summary.mine}
                  </span>
                </span>
              </section>
            )}
            {(display.leftOut || display.held || display.summary?.interest) && (
              <div className={`${s.messages} ${display.updating ? s.dimmed : ''}`}>
                {display.leftOut && (
                  <span className={`${s.message} ${text.warning}`} data-testid="payoff-left-out">
                    {display.leftOut}
                  </span>
                )}
                {display.held && (
                  <span className={s.message} data-testid="payoff-held">
                    {display.held}
                  </span>
                )}
                {display.summary?.interest && (
                  <span className={s.message} data-testid="payoff-interest">
                    {display.summary.interest}
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {cardsView !== null && (!('reason' in cardsView) || !ownMessage) && (
          <PayoffCards
            line={'cards' in cardsView ? cardsView.line : []}
            cards={'cards' in cardsView ? cardsView.cards : []}
            withheld={'reason' in cardsView ? cardsView.reason : null}
            sent={sent}
            open={cardsOpen}
            onToggle={() => setCardsOpen((o) => !o)}
            openKind={openKind}
            onOpenKind={setOpenKind}
            onEnds={(kind, ends) => changeCards(kind, (c) => ({ ...c, from: ends.from, to: ends.to }))}
            onSize={(kind, quantity) => changeCards(kind, (c) => ({ ...c, quantity }))}
            onUse={useLegs}
            onReset={(kind) => changeCards(kind, () => DEFAULT_CARDS[kind])}
          />
        )}

        {((eventTicker && markets.length > 0 && !display.notSupported) || legsInUse.length > 0) && (
          <section className={s.section} aria-label="Legs">
            <span className={s.sectionTitle}>Legs</span>
            {eventTicker && markets.length > 0 && !display.notSupported && (
              <div className={s.addRow} data-testid="payoff-add-row">
                <span className={text.secondary}>Add</span>
                <Select testId="payoff-add-market" ariaLabel="Market" title="The market to buy" small value={addTicker} options={marketOptions} onChange={setAddMarket} />
                <Select testId="payoff-add-side" ariaLabel="Side" title="Buy YES or NO" small value={addSide} options={SIDE_OPTIONS} onChange={setAddSide} />
                <TextInput
                  compact
                  className={s.sizeInput}
                  data-testid="payoff-add-size"
                  aria-label="Size in contracts"
                  aria-invalid={addRead.problem !== null}
                  title={addRead.problem ?? 'Size in contracts'}
                  inputMode="decimal"
                  value={addSize}
                  onChange={(e) => {
                    addSizeTouched.current = true;
                    setAddSize(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') add();
                  }}
                />
                <Button small data-testid="payoff-add" disabled={!canAdd} title={addRead.problem ?? 'Add this leg'} onClick={add}>
                  Add leg
                </Button>
                {addRead.problem && <span className={text.warning}>{addRead.problem}</span>}
              </div>
            )}
            {legsInUse.length > 0 && (
              <table className={table.table} data-testid="payoff-legs">
                <thead>
                  <tr>
                    <th className={table.head}>Market</th>
                    <th className={table.head}>Side</th>
                    <th className={`${table.head} ${table.num}`}>Size</th>
                    <th className={`${table.head} ${table.num}`}>Price ¢</th>
                    <th className={`${table.head} ${table.num}`}>Cost (at most)</th>
                    <th className={table.head} />
                  </tr>
                </thead>
                <tbody>
                  {legsInUse.map((leg) => {
                    const edit = sizeEdits[leg.key];
                    const localProblem = wire.problems.get(leg.key) ?? null;
                    const row = rowOf(leg.key);
                    const problem = edit?.problem ?? localProblem?.text ?? row.refused;
                    const sizeInvalid = edit?.problem != null || localProblem?.field === 'size';
                    return (
                      <tr key={leg.key} className={table.row} data-testid="payoff-leg" data-key={leg.key} data-ticker={leg.ticker} data-side={leg.side}>
                        <td className={`${table.cell} ${s.legCell}`} data-testid="payoff-leg-label" title={leg.ticker}>
                          {labelOf(leg.ticker)}
                          {problem && (
                            <span className={s.problem} data-testid="payoff-leg-problem">
                              {problem}
                            </span>
                          )}
                        </td>
                        <td className={`${table.cell} ${s.legCell}`} data-testid="payoff-leg-side">
                          <span className={semanticTone(sideTone(leg.side))}>{leg.side === 'yes' ? 'YES' : 'NO'}</span>
                        </td>
                        <td className={`${table.cell} ${table.num} ${s.legCell}`}>
                          <TextInput
                            compact
                            className={s.sizeInput}
                            data-testid="payoff-leg-size"
                            aria-label={`Size of ${labelOf(leg.ticker)} ${leg.side}`}
                            aria-invalid={sizeInvalid}
                            inputMode="decimal"
                            value={edit ? edit.text : sizeText(leg.quantity)}
                            onChange={(e) => {
                              const typed = e.target.value;
                              const { problem } = setQuantity([], leg.key, typed); // the problem depends on the typed text only
                              changeLegs((legs) => setQuantity(legs, leg.key, typed).legs);
                              changeEdits((prev) => ({ ...prev, [leg.key]: { text: typed, problem } }));
                            }}
                            onBlur={() => dropEdit(leg.key)}
                          />
                        </td>
                        <td className={`${table.cell} ${table.num} ${s.legCell}`}>
                          <span className={s.priceCell}>
                            {leg.priceText.trim() === '' && row.livePrice && (
                              <span className={`${s.livePrice} ${text.secondary}`} data-testid="payoff-leg-live-price">
                                live · {row.livePrice}
                              </span>
                            )}
                            <TextInput
                              compact
                              className={s.priceInput}
                              data-testid="payoff-leg-price"
                              aria-label={`Price in cents of ${labelOf(leg.ticker)} ${leg.side}`}
                              aria-invalid={localProblem?.field === 'price'}
                              placeholder="live"
                              inputMode="decimal"
                              value={leg.priceText}
                              onChange={(e) => changeLegs((legs) => setPrice(legs, leg.key, e.target.value))}
                            />
                          </span>
                        </td>
                        <td className={`${table.cell} ${table.num} ${s.num} ${s.legCell}`} data-testid="payoff-leg-cost">
                          {row.combined ? <span className={text.secondary}>combined with a leg above</span> : (row.cost ?? '–')}
                        </td>
                        <td className={`${table.cell} ${s.legCell}`}>
                          <Button
                            variant="icon"
                            small
                            data-testid="payoff-leg-remove"
                            aria-label={`Remove ${labelOf(leg.ticker)} ${leg.side}`}
                            title="Remove this leg"
                            onClick={() => {
                              changeLegs((legs) => removeLeg(legs, leg.key));
                              dropEdit(leg.key);
                            }}
                          >
                            <Icon icon={IconX} size={14} />
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>
        )}

        {display.outcomes.length > 0 && (
          <section className={`${s.section} ${display.updating ? s.dimmed : ''}`} aria-label="Outcomes">
            <span className={s.sectionTitle}>Outcomes</span>
            <table className={table.table} data-testid="payoff-outcomes">
              <thead>
                <tr>
                  <th className={table.head}>Outcome</th>
                  <th className={`${table.head} ${table.num}`}>Result</th>
                  <th className={`${table.head} ${table.num}`}>Market</th>
                  <th className={`${table.head} ${table.num}`}>Mine</th>
                </tr>
              </thead>
              <tbody>
                {display.outcomes.map((o, i) => (
                  <tr key={i} className={table.row} data-testid="payoff-outcome" data-tone={o.tone}>
                    <td className={table.cell} data-testid="payoff-outcome-range">
                      {o.range}
                    </td>
                    <td className={`${table.cell} ${table.num} ${s.num} ${toneClass(o.tone)}`} data-testid="payoff-outcome-settle">
                      {o.settle}
                    </td>
                    <td className={`${table.cell} ${table.num} ${s.num}`} data-testid="payoff-outcome-market">
                      {o.market}
                    </td>
                    <td className={`${table.cell} ${table.num} ${s.num}`} data-testid="payoff-outcome-mine">
                      {o.mine}
                    </td>
                  </tr>
                ))}
                {display.closeNow && (
                  <tr className={`${table.row} ${s.closeNow}`} data-testid="payoff-close-now" data-tone={display.closeNow.tone}>
                    <td className={table.cell}>Close now</td>
                    <td className={`${table.cell} ${table.num} ${s.num} ${toneClass(display.closeNow.tone)}`} data-testid="payoff-close-now-settle">
                      {display.closeNow.settle}
                    </td>
                    <td className={table.cell} />
                    <td className={table.cell} />
                  </tr>
                )}
              </tbody>
            </table>
          </section>
        )}
      </div>
    </div>
  );
}
