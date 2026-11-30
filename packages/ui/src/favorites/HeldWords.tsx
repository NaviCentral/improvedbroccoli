/**
 * The contracts held in an event per side (Kenning's decision 63, point 5), each side in its colour (the theme's: YES blue, NO purple): "YES 3",
 * "NO 2", "YES 2 · NO 2", never netted. The text is `heldWords`' (sort-lists.ts), so the two always read the same; nothing when none is held.
 */
import { toneClass } from '../theme/semantic';
import type { Held } from './sort-lists';

export function HeldWords({ held }: { held: Held | undefined }) {
  const yes = held !== undefined && held.yes > 0;
  const no = held !== undefined && held.no > 0;
  if (!yes && !no) return null;
  return (
    <>
      {yes ? <span className={toneClass('yes')}>YES {held.yes}</span> : null}
      {yes && no ? ' · ' : null}
      {no ? <span className={toneClass('no')}>NO {held.no}</span> : null}
    </>
  );
}
