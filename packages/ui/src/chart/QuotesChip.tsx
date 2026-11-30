/**
 * The charts' Bid/Ask chip (the owner, 2026-11-27): shows or hides the bid and ask lines on every candle chart at once, the event's and
 * the perp's (`chart-quotes.ts`). Pressed while they are shown, its words then in the lines' colours, so it names which line is which.
 */
import { Button } from '../controls';
import { setQuotesShown, useQuotesShown } from './chart-quotes';
import s from './QuotesChip.module.css';

export function QuotesChip({ testId }: { testId: string }) {
  const shown = useQuotesShown();
  return (
    <Button variant="chip" small pressed={shown} data-testid={testId} title={shown ? 'Hide the bid and ask lines' : 'Show the bid and ask lines'} onClick={() => setQuotesShown(!shown)}>
      <span className={shown ? s.bid : undefined}>Bid</span>/<span className={shown ? s.ask : undefined}>Ask</span>
    </Button>
  );
}
