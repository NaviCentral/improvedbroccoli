import { useMemo, useRef } from 'react';
import type { LiveBook } from '@improvedbroccoli/protocol';
import { depthText, sideLabelText, sizeText } from './book-format';
import type { LadderRow } from './ladder';
import { bookDanger, bookGrey, bookModel, bookNote, dollarText, hiddenNote, levelsThatFit } from './order-book-model';
import s from './OrderBook.module.css';
import { SideSwitch } from './SideSwitch';
import { useElementSize } from './use-element-size';

/** The book's status line, kept whether or not it has a note. */
const STATUS_LINE_PX = 22;

const UP = 'var(--improvedbroccoli-up-text)';
const DOWN = 'var(--improvedbroccoli-down-text)';

/** One row of the ladder: the price, its size, and the running total from the best price outwards, over a bar of its relative size. Sizes are whole contracts; the exact size is the cell's title. */
function Row({ row, side }: { row: LadderRow; side: 'ask' | 'bid' }) {
  const colour = side === 'ask' ? DOWN : UP;
  return (
    <div data-testid={`ladder-${side}`} data-price={row.price} className={s.row}>
      <div aria-hidden className={s.bar} style={{ width: `${(row.width * 100).toFixed(1)}%`, background: colour }} />
      <span style={{ color: colour }}>{dollarText(row.price)}</span>
      <span className={s.size} title={sizeText(row.qty)}>{depthText(row.qty)}</span>
      <span className={s.dim} title={sizeText(row.cumulative)}>
        {depthText(row.cumulative)}
      </span>
    </div>
  );
}

function None({ text }: { text: string }) {
  return <div className={s.none}>{text}</div>;
}

/**
 * The drawn book. It owns the region the levels are counted in (asks, spread, bids and the side labels), measures it, and builds the
 * ladder with as many levels a side as fit. It is its own component so that the measured element exists whenever it does.
 */
function LadderView({ book, feedLive, no }: { book: LiveBook; feedLive: boolean; no: boolean }) {
  const regionRef = useRef<HTMLDivElement>(null);
  const { h } = useElementSize(regionRef);
  const perSide = levelsThatFit(h);
  const model = useMemo(() => bookModel(book, no, perSide), [book, no, perSide]);
  if (model.kind !== 'ladder') return null;
  const { ladder } = model;
  const side = no ? 'NO' : 'YES';
  const grey = bookGrey(model, feedLive);
  const hidden = hiddenNote(ladder);
  return (
    <div data-testid="ladder" data-soft={model.soft ? 'true' : 'false'} data-stale={feedLive ? 'false' : 'true'} data-side={side.toLowerCase()} className={s.ladder} style={{ opacity: grey ? 0.45 : 1 }}>
      <div className={s.cols}>
        <span>Price ({side.toLowerCase()})</span>
        <span>Size</span>
        <span>Total</span>
      </div>
      <div ref={regionRef} className={s.region}>
        <div data-testid="ladder-label-ask" className={s.sideLabel} style={{ color: DOWN }}>
          {sideLabelText('Asks', ladder.asks[0]?.cumulative ?? null)}
        </div>
        <div className={`${s.asks}`}>
          {ladder.asks.length === 0 ? <None text={model.sound ? 'no asks' : '–'} /> : null}
          {ladder.asks.map((r) => (
            <Row key={`a${r.price}`} row={r} side="ask" />
          ))}
        </div>
        <div data-testid="ladder-spread" className={s.spread}>
          <span style={ladder.crossed ? { color: DOWN } : undefined}>{model.spread}</span>
          <span className={s.dim}>{model.mid}</span>
        </div>
        <div className={s.bids}>
          {ladder.bids.map((r) => (
            <Row key={`b${r.price}`} row={r} side="bid" />
          ))}
          {ladder.bids.length === 0 ? <None text={model.sound ? 'no bids' : '–'} /> : null}
        </div>
        <div data-testid="ladder-label-bid" className={s.sideLabel} style={{ color: UP }}>
          {sideLabelText('Bids', ladder.bids.at(-1)?.cumulative ?? null)}
        </div>
      </div>
      <div className={s.hidden}>{hidden}</div>
    </div>
  );
}

/**
 * The order-book view of an event tab's Book section: the book of the market the tab has selected as a ladder, asks above the spread and
 * bids below it, filling the section and showing as many levels a side as fit; a size bar and a running total on each row, and a YES / NO
 * switch (NO shows every price as $1 minus the YES price, with the bids and asks swapped). `book` is in YES terms as the core pushes it.
 * A book that has not come is "waiting", never empty; one that is resyncing, crossed or unreliable is shown greyed with its warning; and the
 * whole view is greyed, with a note, while the feed is not LIVE (`feedLive`), as the quote is. Prices are in dollars, as the quote's are;
 * sizes are whole contracts rounded down (book-format.ts, `depthText`), the exact size in the cell's title. `no` (the NO view) is held by the
 * tab, so it survives a reset or a refusal, which unmount this view. A side with no real order shows a dash, never $0 or $1 (docs/order-entry.md).
 */
export function OrderBook({ book, feedLive, no, onNoChange }: { book: LiveBook | null; feedLive: boolean; no: boolean; onNoChange: (no: boolean) => void }) {
  // The ladder only decides the note and the danger colour; `LadderView` builds the one that is drawn, at the size that fits.
  const model = useMemo(() => bookModel(book, no), [book, no]);
  const note = bookNote(model, feedLive);
  const danger = bookDanger(model, feedLive);
  return (
    <section aria-label="Order book" data-testid="order-book" className={s.root}>
      <div className={s.top}>
        <span className={s.title}>Order book</span>
        <SideSwitch no={no} onChange={onNoChange} testId="book-side" label="Order book prices" />
      </div>
      {book && model.kind === 'ladder' ? <LadderView book={book} feedLive={feedLive} no={no} /> : null}
      {/* The status line's height is kept while a ladder shows, so a note coming or going never changes how many levels fit (review, 2026-11-24). */}
      {note ? (
        <div data-testid="book-status" aria-live="polite" style={{ flex: 'none', minHeight: STATUS_LINE_PX, fontSize: 14, color: danger ? 'var(--improvedbroccoli-danger-text)' : 'var(--improvedbroccoli-warning)' }}>
          {note}
        </div>
      ) : book && model.kind === 'ladder' ? (
        <div aria-hidden="true" style={{ flex: 'none', minHeight: STATUS_LINE_PX }} />
      ) : null}
    </section>
  );
}
