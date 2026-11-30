import { chipButtonStyle } from './status-chip';
import { disarmOneClick, useOneClick } from './ticket/one-click';

/** Production orders' ON red: armed, a click trades at once, so the marker is as loud as the setting that lets it. */
const ARMED_STYLE = { background: '#b71c1c', color: '#ffffff', border: '#ff8a80' };

export const ONE_CLICK_TITLE = 'One-click is armed: a click on the chart, the ladder or the grid places at once. Click to disarm';

/** The chip itself (armed in, markup out), a button: ONE-CLICK while armed (a click disarms), nothing while not. */
export function OneClickBand({ armed, onClick }: { armed: boolean; onClick?: () => void }) {
  if (armed !== true) return null;
  return (
    <button type="button" data-testid="one-click-marker" onClick={onClick} aria-label={ONE_CLICK_TITLE} title={ONE_CLICK_TITLE} style={chipButtonStyle(ARMED_STYLE, true)}>
      <span>ONE-CLICK</span>
    </button>
  );
}

/**
 * The one-click marker (docs/stopping.md, "The status markers"; fluffyfiesta's decision 29 point 2), a chip in the status line beside the keys chip
 * (KEYS: TRADING): red ONE-CLICK while one-click is armed for the session, hidden while it isn't. A click disarms at once.
 */
export function OneClickMarker() {
  const armed = useOneClick();
  return <OneClickBand armed={armed} onClick={disarmOneClick} />;
}
