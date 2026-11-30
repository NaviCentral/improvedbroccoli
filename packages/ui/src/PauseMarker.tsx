import { useEffect, useState, type CSSProperties } from 'react';
import type { PauseStatus } from '@improvedbroccoli/protocol';
import { followPause, pauseMarker, usablePause, type PauseMarkerText, type PauseTone } from './pause-model';
import { chipStyle } from './status-chip';
import { onWindowFocus } from './window-focus';

const BAND_STYLE: Record<PauseTone, { background: string; color: string; border: string }> = {
  trading: { background: '#4d4220', color: '#ffe9a8', border: '#e8c766' },
  exchange: { background: '#7a1f1f', color: '#ffe0e0', border: '#ff4d4d' },
};

function bandStyle(tone: PauseTone): CSSProperties {
  return chipStyle(BAND_STYLE[tone]);
}

/** The band itself (marker in, markup out): the marker's text in its tone's colours, and nothing for a null marker. */
export function PauseBand({ marker }: { marker: PauseMarkerText | null }) {
  return marker ? (
    <div role="status" aria-label={`Pause: ${marker.text}`} style={bandStyle(marker.tone)}>
      <span>{marker.text}</span>
    </div>
  ) : null;
}

/**
 * The pause marker (docs/stopping.md, "The status markers"; KaDesk's D43 point 5), a chip in the status line after the trading lock's: TRADING PAUSED (amber) or
 * EXCHANGE PAUSED (red) while Kalshi is in that pause, and nothing otherwise, a status that can't be read and a bridge without a
 * usable pause included (the gateway reads the pause at each order anyway). The page only shows it.
 */
export function PauseMarker({ api: candidate }: { api: unknown }) {
  const api = usablePause(candidate);
  const [status, setStatus] = useState<PauseStatus | null>(null);
  useEffect(() => {
    if (!api) return undefined;
    const f = followPause(api, setStatus, onWindowFocus);
    return () => f.stop();
  }, [api]);
  return <PauseBand marker={pauseMarker(api ? status : null)} />;
}
