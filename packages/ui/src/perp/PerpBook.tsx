/**
 * The perp tab's book: what `perp-book-model.ts` returns, as one ladder. The asks sit above (the best at the bottom, next to the spread)
 * and the bids below (the best at the top), so the best prices meet in the middle; each row's depth bar is its running total's share of
 * the deeper side, in the side's colour. It sits in the shell's side panel, in a section whose header names it (`PerpTab`); the tab
 * still owns its reads.
 */
import table from '../controls/table.module.css';
import type { PerpBookModel, PerpBookRow } from './perp-book-model';
import s from './PerpTab.module.css';

function Row({ row, side }: { row: PerpBookRow; side: 'bid' | 'ask' }) {
  return (
    <tr className={table.row} data-testid={`perp-book-${side}`}>
      <td className={`${table.cell} ${table.num} ${side === 'bid' ? table.up : table.down} ${s.depthCell}`}>
        <span className={side === 'bid' ? s.depthBid : s.depthAsk} style={{ width: `${Math.round(row.depth * 100)}%` }} />
        <span className={s.depthText}>{row.underlying}</span>
      </td>
      <td className={`${table.cell} ${table.num} ${s.perContract}`}>{row.perContract}</td>
      <td className={`${table.cell} ${table.num}`}>{row.size}</td>
      <td className={`${table.cell} ${table.num}`}>{row.total}</td>
    </tr>
  );
}

export function PerpBook({ model, note }: { model: PerpBookModel; note: string | null }) {
  const line = note ?? model.message;
  return (
    <section className={`${s.section} ${s.book}`} data-testid="perp-book">
      <div className={s.scroll}>
        <table className={table.table}>
          <thead>
            <tr>
              <th className={`${table.head} ${table.num}`}>Price</th>
              <th className={`${table.head} ${table.num}`}>Per contract</th>
              <th className={`${table.head} ${table.num}`}>Size</th>
              <th className={`${table.head} ${table.num}`}>Total</th>
            </tr>
          </thead>
          <tbody>
            {[...model.asks].reverse().map((r) => (
              <Row key={`a${r.price}`} row={r} side="ask" />
            ))}
            <tr>
              <td className={`${table.cell} ${s.spread}`} colSpan={4} data-testid="perp-spread">
                spread {model.spread}
              </td>
            </tr>
            {model.bids.map((r) => (
              <Row key={`b${r.price}`} row={r} side="bid" />
            ))}
          </tbody>
        </table>
        {line !== null && <div className={table.empty}>{line}</div>}
      </div>
    </section>
  );
}
