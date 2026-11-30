/**
 * The Payoff panel's preset cards: five strategies for the event, each a card with its outlook,
 * a small picture of its target on the outcome line, the target in words and the cheapest build's best and worst result. One card opens
 * at a time to show its steppers, its size and its builds as rows, with "Use these legs" on each, and the narrowing under them. The core
 * builds every figure and `payoff-cards-display.ts` words them; this file only draws, and works a stepper's new ends with `moveTarget`.
 * Whether the section is open and which card is open are the panel's (it saves the first in its layout).
 */
import type { PayoffLeg, PayoffPresetKind, PayoffPresets, PayoffPresetSpec } from '@improvedbroccoli/protocol';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Button, Icon, TextInput } from './controls';
import table from './controls/table.module.css';
import text from './controls/text.module.css';
import { cardUpdating, CARD_OUTLOOK, moveTarget, targetWords, type CardMove } from './payoff-cards';
import type { CardDisplay } from './payoff-cards-display';
import { toneClass as semanticTone } from './theme/semantic';
import { readSize, sizeText, type Tone } from './payoff-model';
import s from './PayoffCards.module.css';

export interface PayoffCardsProps {
  /** Why the cards are withheld, in words, when the panel's own message doesn't give the reason: the section then shows just this (`line` and `cards` are empty). Else null. */
  withheld: string | null;
  /** The event's outcome line (`cardsDisplay(...).line`). */
  line: PayoffPresets['line'];
  /** The five cards (`cardsDisplay(...).cards`), in `PAYOFF_PRESET_KINDS` order. */
  cards: CardDisplay[];
  /** What was sent for each card (`presetSpecs(...)`), same order: a card whose push doesn't answer it yet is dimmed (`cardUpdating`). */
  sent: PayoffPresetSpec[];
  /** Whether the section is open (the panel saves it in its layout). */
  open: boolean;
  onToggle: () => void;
  /** The open card, or null (kept in memory by the panel). */
  openKind: PayoffPresetKind | null;
  onOpenKind: (kind: PayoffPresetKind | null) => void;
  /** New ends for a card, from a stepper (the component works them out with `moveTarget` from the settings last sent). */
  onEnds: (kind: PayoffPresetKind, ends: { from: number; to: number }) => void;
  /** A new size for a card, in 0.01-contract units (null: back to the reference size). */
  onSize: (kind: PayoffPresetKind, quantity: number | null) => void;
  /** "Use these legs": the panel replaces its legs with these. */
  onUse: (legs: PayoffLeg[]) => void;
  /** A withheld card's "Reset": its ends and size go back to the defaults. */
  onReset: (kind: PayoffPresetKind) => void;
}

/** The text colour for a result by its sign (a flat result keeps the normal text colour). */
const toneClass = (tone: Tone): string => (tone === 'up' ? `${text.up}` : tone === 'down' ? `${text.down}` : '');

interface Stepper {
  move: CardMove;
  label: string;
  title: string;
}

/** The stepper that takes the keyboard focus when a click leaves this one disabled. */
const PARTNER: Record<CardMove, CardMove> = { left: 'right', right: 'left', narrower: 'wider', wider: 'narrower' };

/** A card's steppers: the level and the single outcome step left and right; a range also gets narrower and wider. */
function steppersOf(kind: PayoffPresetKind): Stepper[] {
  switch (kind) {
    case 'above':
    case 'below':
      return [
        { move: 'left', label: '◀', title: 'Move the level down' },
        { move: 'right', label: '▶', title: 'Move the level up' },
      ];
    case 'not':
      return [
        { move: 'left', label: '◀', title: 'Move to the next lower outcome' },
        { move: 'right', label: '▶', title: 'Move to the next higher outcome' },
      ];
    case 'inside':
    case 'outside':
      return [
        { move: 'left', label: '◀', title: 'Move the range down' },
        { move: 'right', label: '▶', title: 'Move the range up' },
        { move: 'narrower', label: '−', title: 'Narrower: drop the less likely end of the range' },
        { move: 'wider', label: '+', title: 'Widen the range on its more likely side' },
      ];
  }
}

/** The picture of a card's target: one thin bar per outcome of the line, filled where the outcome is in the target. */
function TargetPicture({ inTarget }: { inTarget: boolean[] }) {
  return (
    <span className={s.picture} aria-hidden="true" data-long={inTarget.length > 40 ? 'true' : 'false'} data-testid="payoff-card-picture">
      {inTarget.map((inside, i) => (
        <span key={i} className={inside ? s.barIn : s.barOut} />
      ))}
    </span>
  );
}

interface DetailProps {
  card: CardDisplay;
  /** What was sent for this card: the steppers work from its ends and the size field shows its size. */
  sent: PayoffPresetSpec | undefined;
  line: PayoffPresets['line'];
  updating: boolean;
  onEnds: PayoffCardsProps['onEnds'];
  onSize: PayoffCardsProps['onSize'];
  onUse: PayoffCardsProps['onUse'];
  onReset: PayoffCardsProps['onReset'];
}

/** The open card's steppers, size, builds and narrowing. Keyed by the card's kind, so the typed size belongs to one card. */
function CardDetail({ card, sent, line, updating, onEnds, onSize, onUse, onReset }: DetailProps) {
  // The size text being typed is kept while the field has the focus, so it isn't rewritten under the cursor.
  const [edit, setEdit] = useState<{ text: string; problem: string | null } | null>(null);
  // A stepper that a click leaves disabled hands the keyboard focus to its partner once the new settings are drawn.
  const steppersEl = useRef<HTMLSpanElement>(null);
  const focusAfter = useRef<CardMove | null>(null);
  useEffect(() => {
    const move = focusAfter.current;
    if (move === null) return;
    focusAfter.current = null;
    const partner = steppersEl.current?.querySelector<HTMLButtonElement>(`[data-move="${move}"]`);
    if (partner && !partner.disabled) partner.focus();
  });
  const { spec } = card;
  // A typed size that was never sent must not outlive the field: when the card is withheld the field unmounts, so the text goes too.
  const withheld = spec === null;
  useEffect(() => {
    if (withheld) setEdit(null);
  }, [withheld]);
  // The steppers work from the settings last sent, not from the core's last answer, so a quick second click isn't lost.
  const base = spec === null ? null : { from: sent?.from ?? spec.from, to: sent?.to ?? spec.to };
  const sentQuantity = sent?.quantity ?? spec?.quantity ?? 0;
  return (
    <div className={s.detail} data-testid="payoff-card-detail" data-kind={card.kind} data-updating={updating ? 'true' : 'false'}>
      {spec === null || base === null ? (
        <div className={s.controls}>
          <span className={text.secondary}>{card.reason}</span>
          <Button small data-testid="payoff-card-reset" title="Put this card's ends and size back to the defaults" onClick={() => onReset(card.kind)}>
            Reset
          </Button>
        </div>
      ) : (
        <>
          <div className={s.controls}>
            <span className={s.steppers} ref={steppersEl}>
              {steppersOf(card.kind).map((st) => {
                const next = moveTarget(card.kind, base, st.move, line);
                return (
                  <Button
                    key={st.move}
                    small
                    variant="chip"
                    data-testid="payoff-card-step"
                    data-move={st.move}
                    aria-label={st.title}
                    title={st.title}
                    disabled={next === null}
                    // A held Enter or Space repeats: only a fresh press clicks, or the focus handed to the partner would be clicked too.
                    onKeyDown={(e) => {
                      if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
                    }}
                    onClick={(e) => {
                      if (next === null) return;
                      if (moveTarget(card.kind, next, st.move, line) === null && document.activeElement === e.currentTarget) focusAfter.current = PARTNER[st.move];
                      onEnds(card.kind, next);
                    }}
                  >
                    {st.label}
                  </Button>
                );
              })}
            </span>
            <span className={s.sizeField}>
              <span className={text.secondary}>Size</span>
              <TextInput
                compact
                className={s.sizeInput}
                data-testid="payoff-card-size"
                aria-label={`Size of the ${CARD_OUTLOOK[card.kind].title} builds, in contracts`}
                aria-invalid={edit?.problem != null}
                title={edit?.problem ?? 'Size in contracts; empty is the reference size'}
                inputMode="decimal"
                value={edit ? edit.text : sizeText(sentQuantity)}
                onChange={(e) => {
                  const typed = e.target.value;
                  if (typed.trim() === '') {
                    setEdit({ text: typed, problem: null });
                    onSize(card.kind, null);
                    return;
                  }
                  const read = readSize(typed);
                  setEdit({ text: typed, problem: read.problem });
                  if (read.quantity !== null) onSize(card.kind, read.quantity);
                }}
                onBlur={() => setEdit(null)}
              />
              <span className={text.secondary}>contracts</span>
              {edit?.problem && (
                <span className={text.warning} data-testid="payoff-card-size-problem">
                  {edit.problem}
                </span>
              )}
            </span>
          </div>

          {card.builds.length === 0 ? (
            <span className={text.secondary}>{card.summary && 'reason' in card.summary ? card.summary.reason : 'No build pays this target.'}</span>
          ) : (
            <div className={`${s.tableWrap} ${updating ? s.dimmed : ''}`}>
              <table className={`${table.table} ${s.builds}`} data-testid="payoff-builds">
                <thead>
                  <tr>
                    <th className={table.head}>Legs</th>
                    <th className={`${table.head} ${table.num}`}>Cost</th>
                    <th className={`${table.head} ${table.num}`}>Best case</th>
                    <th className={`${table.head} ${table.num}`}>Worst case</th>
                    <th className={`${table.head} ${table.num}`} title="The chance of a profit by the market's prices">
                      Market
                    </th>
                    <th className={`${table.head} ${table.num}`} title="The chance of a profit by my probabilities">
                      Mine
                    </th>
                    <th className={table.head} />
                  </tr>
                </thead>
                <tbody>
                  {card.builds.map((row, i) => (
                    <tr key={i} className={table.row} data-testid="payoff-build" data-cheapest={row.cheapest ? 'true' : 'false'}>
                      <td className={`${table.cell} ${s.legsCell}`} title={row.legsTitle} data-testid="payoff-build-legs">
                        {row.legsText}
                        {row.cheapest && <span className={s.cheapest}>Cheapest</span>}
                      </td>
                      <td className={`${table.cell} ${table.num} ${s.num}`} data-testid="payoff-build-cost">
                        {row.cost}
                      </td>
                      <td className={`${table.cell} ${table.num} ${s.num} ${toneClass(row.maxProfitTone)}`} data-testid="payoff-build-max-profit">
                        {row.maxProfit}
                      </td>
                      <td className={`${table.cell} ${table.num} ${s.num} ${toneClass(row.maxLossTone)}`} data-testid="payoff-build-max-loss">
                        {row.maxLoss}
                      </td>
                      <td className={`${table.cell} ${table.num} ${s.num}`} title={row.marketTitle ?? undefined} data-testid="payoff-build-market">
                        {row.market}
                      </td>
                      <td className={`${table.cell} ${table.num} ${s.num}`} title={row.mineTitle ?? undefined} data-testid="payoff-build-mine">
                        {row.mine}
                      </td>
                      <td className={`${table.cell} ${s.useCell}`}>
                        <Button
                          small
                          data-testid="payoff-build-use"
                          disabled={!row.usable || updating}
                          title={updating ? 'This card is updating: wait for its new builds' : (row.reason ?? 'Replace the panel’s legs with these')}
                          onClick={() => onUse(row.legs)}
                        >
                          Use these legs
                        </Button>
                        {row.reason && (
                          <span className={`${text.secondary} ${s.reason}`} data-testid="payoff-build-reason">
                            {row.reason}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {card.narrowing !== null && (
            <div className={`${s.narrowing} ${updating ? s.dimmed : ''}`} data-testid="payoff-narrowing">
              <span className={text.heading}>Fewer legs</span>
              <div className={s.tableWrap}>
                <table className={table.table}>
                  <thead>
                    <tr>
                      <th className={table.head}>Run</th>
                      <th className={`${table.head} ${table.num}`}>Legs</th>
                      <th className={`${table.head} ${table.num}`}>Cost</th>
                      <th className={`${table.head} ${table.num}`} title="The chance of a profit by the market's prices">
                        Chance of a profit
                      </th>
                      <th className={`${table.head} ${table.num}`}>Best case</th>
                    </tr>
                  </thead>
                  <tbody>
                    {card.narrowing.map((row, i) => (
                      <tr key={i} className={table.row} data-testid="payoff-narrow-row">
                        <td className={table.cell} data-testid="payoff-narrow-run">
                          {targetWords('inside', row.from, row.to, line)}
                        </td>
                        {row.reason !== null ? (
                          <td className={`${table.cell} ${text.secondary} ${s.reasonCell}`} colSpan={4} data-testid="payoff-narrow-reason">
                            {row.reason}
                          </td>
                        ) : (
                          <>
                            <td className={`${table.cell} ${table.num} ${s.num}`} data-testid="payoff-narrow-legs">
                              {row.legs}
                            </td>
                            <td className={`${table.cell} ${table.num} ${s.num}`} data-testid="payoff-narrow-cost">
                              {row.cost}
                            </td>
                            <td className={`${table.cell} ${table.num} ${s.num}`} data-testid="payoff-narrow-chance">
                              {row.pProfit}
                            </td>
                            <td className={`${table.cell} ${table.num} ${s.num}`} data-testid="payoff-narrow-max-profit">
                              {row.maxProfit}
                            </td>
                          </>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function PayoffCards({ withheld, line, cards, sent, open, onToggle, openKind, onOpenKind, onEnds, onSize, onUse, onReset }: PayoffCardsProps) {
  const updatingOf = (card: CardDisplay, i: number): boolean => {
    const was = sent[i];
    return was !== undefined && cardUpdating(was, card.spec ? { kind: card.kind, ...card.spec } : null);
  };
  const toggleCard = (kind: PayoffPresetKind) => onOpenKind(openKind === kind ? null : kind);
  const onCardKey = (kind: PayoffPresetKind) => (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleCard(kind);
    }
  };
  const openIndex = cards.findIndex((c) => c.kind === openKind);
  const openCard = open && openIndex >= 0 ? cards[openIndex] : undefined;

  return (
    <section className={s.section} aria-label="Strategies" data-testid="payoff-cards">
      <Button small className={s.toggle} data-testid="payoff-cards-toggle" aria-expanded={open} title={open ? 'Hide the strategies' : 'Show the strategies'} onClick={onToggle}>
        <Icon icon={open ? IconChevronDown : IconChevronRight} size={14} />
        <span className={text.heading}>Strategies</span>
      </Button>
      {open && withheld !== null && (
        <span className={`${text.secondary} ${s.withheld}`} data-testid="payoff-cards-withheld">
          {withheld}
        </span>
      )}
      {open && withheld === null && (
        <>
          <div className={s.row}>
            {cards.map((card, i) => {
              const { outlook, title } = CARD_OUTLOOK[card.kind];
              const isOpen = card.kind === openKind;
              const updating = updatingOf(card, i);
              return (
                <div
                  key={card.kind}
                  role="button"
                  tabIndex={0}
                  className={`${s.card} ${isOpen ? s.cardOpen : ''} ${updating ? s.dimmed : ''}`}
                  aria-expanded={isOpen}
                  data-testid="payoff-card"
                  data-kind={card.kind}
                  data-open={isOpen ? 'true' : 'false'}
                  data-updating={updating ? 'true' : 'false'}
                  onClick={() => toggleCard(card.kind)}
                  onKeyDown={onCardKey(card.kind)}
                >
                  <span className={s.outlook}>
                    {outlook} · {title}
                  </span>
                  <TargetPicture inTarget={card.inTarget} />
                  {card.spec ? (
                    <span className={s.target} data-testid="payoff-card-target">
                      {targetWords(card.kind, card.spec.from, card.spec.to, line)}
                    </span>
                  ) : (
                    // A withheld card says why once, where the target goes.
                    <span className={`${s.target} ${text.secondary}`} data-testid="payoff-card-reason">
                      {card.reason}
                    </span>
                  )}
                  <span className={s.summary} data-testid="payoff-card-summary">
                    {card.spec === null ? null : 'reason' in card.summary ? (
                      <span className={text.secondary} data-testid="payoff-card-reason">
                        {card.summary.reason}
                      </span>
                    ) : (
                      <>
                        <span className={s.summaryItem}>
                          <span className={text.secondary}>Best case</span>
                          <span className={`${s.num} ${toneClass(card.summary.maxProfitTone) || semanticTone('value')}`} data-testid="payoff-card-profit">
                            {card.summary.maxProfit}
                          </span>
                        </span>
                        <span className={s.summaryItem}>
                          <span className={text.secondary}>Worst case</span>
                          <span className={`${s.num} ${toneClass(card.summary.maxLossTone) || semanticTone('value')}`} data-testid="payoff-card-loss">
                            {card.summary.maxLoss}
                          </span>
                        </span>
                      </>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
          {openCard && (
            <CardDetail
              key={openCard.kind}
              card={openCard}
              sent={sent[openIndex]}
              line={line}
              updating={updatingOf(openCard, openIndex)}
              onEnds={onEnds}
              onSize={onSize}
              onUse={onUse}
              onReset={onReset}
            />
          )}
        </>
      )}
    </section>
  );
}
