/** The perp tab's header: what `perp-header.ts` returns, on the event tab's header line (title, then facts, each a label and a value). */
import type { ReactNode } from 'react';
import type { PerpHeaderModel, PriceText } from './perp-header';
import s from './PerpTab.module.css';

function Fact({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <span className={s.fact} data-testid={testId}>
      <span className={s.label}>{label}</span> <span className={s.value}>{children}</span>
    </span>
  );
}

/** The underlying's price, then the price per contract in the secondary colour. */
function Price({ p }: { p: PriceText }) {
  return (
    <>
      {p.underlying} <span className={s.perContract}>{p.perContract}</span>
    </>
  );
}

export function PerpHeader({ model, note }: { model: PerpHeaderModel; note: string | null }) {
  return (
    <div className={s.header} data-testid="perp-header">
      <span className={s.title}>{model.title || model.ticker}</span>
      {model.ticker !== '' && model.title !== '' && <span className={s.ticker}>{model.ticker}</span>}
      <Fact label="Status">{model.status}</Fact>
      <Fact label="Hours">{model.schedule}</Fact>
      <Fact label="Last" testId="perp-last">
        <Price p={model.last} />
      </Fact>
      <Fact label="Mark" testId="perp-mark">
        <Price p={model.settlementMark} />
      </Fact>
      <Fact label="Liquidation mark">
        <Price p={model.liquidationMark} />
      </Fact>
      <Fact label="Index" testId="perp-index">
        <Price p={model.index} />
      </Fact>
      <Fact label="Funding" testId="perp-funding">
        {model.fundingRate} <span className={s.perContract}>{model.nextFunding}</span>
      </Fact>
      <Fact label="Leverage" testId="perp-leverage">
        {model.leverage}
        {model.leverageByNotional.map((e) => (
          <span key={e.notional} className={s.perContract}>
            {' '}
            {e.notional} {e.leverage}
          </span>
        ))}
      </Fact>
      <Fact label="Volume 24h">{model.volume24h}</Fact>
      <Fact label="Open interest">{model.openInterest}</Fact>
      {note !== null && <span className={s.note}>{note}</span>}
    </div>
  );
}
