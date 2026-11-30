/**
 * The toolbar's One-click chip (plan step 6; fluffyfiesta's decision 29 point 2): shows whether One-click is armed (`useOneClick`) and arms or disarms it.
 * Armed, it is pressed and its word is red, as a trading arm. Disarmed with any stop applying (`blocks`), it is disabled and its title
 * names the stops; while armed it stays enabled, so it can always be disarmed. A list that isn't one counts as blocked (fail closed).
 * `blocks` only draws the chip: a press arms against the stops as they are at the press (`oneClickBlocks`), not as they were at the last render.
 */
import { Button } from '../controls';
import { toneClass } from '../theme/semantic';
import { armOneClick, disarmOneClick, oneClickBlocks, useOneClick, type OneClickBlock } from '../ticket/one-click';

/** Each stop in words, for the chip's title. */
const BLOCK_WORDS: Record<OneClickBlock, string> = {
  latched: 'the kill switch is latched',
  tripped: 'an order group is tripped or not checked yet',
  locked: 'trading is locked',
  'production-off': 'production orders are off',
  'core-not-ready': 'the core is not ready',
};

export function OneClickChip({ blocks }: { blocks: readonly OneClickBlock[] }) {
  const armed = useOneClick();
  const list: readonly OneClickBlock[] | null = Array.isArray(blocks) ? blocks : null;
  const blocked = !armed && (list === null || list.length > 0);
  const title = armed
    ? 'One-click is armed: a click on the chart places at once; press to disarm'
    : blocked
      ? `One-click is blocked: ${list === null ? 'its stops are unknown' : list.map((b) => BLOCK_WORDS[b] ?? 'a stop is unknown').join('; ')}`
      : 'One-click is off: a click on the chart fills the ticket; press to arm';
  return (
    <Button variant="chip" small pressed={armed} disabled={blocked} data-testid="one-click-chip" title={title} onClick={() => (armed ? disarmOneClick() : armOneClick(oneClickBlocks()))}>
      <span className={armed ? toneClass('error') : undefined}>One-click</span>
    </Button>
  );
}
