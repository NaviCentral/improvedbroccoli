/**
 * The toolbar's One-click chip (plan step 6; fluffyfiesta's decision 29 point 2): shows whether One-click is armed (`useOneClick`) and arms or disarms it.
 * Armed, it is pressed and its word is red, as a trading arm. Disarmed with any stop applying (`blocks`), it is disabled and its title
 * names the stops; while armed it stays enabled, so it can always be disarmed. A list that isn't one counts as blocked (fail closed).
 * `blocks` only draws the chip: a press arms against the stops as they are at the press (`oneClickBlocks`), not as they were at the last render.
 */
import { Button } from '../controls';
import { toneClass } from '../theme/semantic';
import { armOneClick, disarmOneClick, oneClickBlocks, oneClickChip, useOneClick, type OneClickBlock } from '../ticket/one-click';

export function OneClickChip({ blocks }: { blocks: readonly OneClickBlock[] }) {
  const armed = useOneClick();
  const { blocked, title } = oneClickChip(armed, blocks);
  return (
    <Button variant="chip" small pressed={armed} disabled={blocked} data-testid="one-click-chip" title={title} onClick={() => (armed ? disarmOneClick() : armOneClick(oneClickBlocks()))}>
      <span className={armed ? toneClass('error') : undefined}>One-click</span>
    </Button>
  );
}
