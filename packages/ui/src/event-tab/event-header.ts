/** The tab's event header, "NYC high temp · Nov 23 · closes in 6h 12m · open" (docs/screen.md, "The page"). Pure: the clock and the app's time zone setting are parameters. */
import type { EventLiveView } from '@improvedbroccoli/protocol';
import { statusWords } from '../market-status';
import { zoneOf, type TimeZoneSetting } from '../time-format';

/** From this far off the close is a date, not a count of days. */
const FAR_DAYS = 60;

/** The most open status first: the event's own status is its most open market's. */
const STATUS_ORDER = ['active', 'inactive', 'initialized', 'determined', 'closed', 'finalized'];

/** "6h 12m", "35m", "3d 4h"; a zero part is left out. The perp header uses it too. */
export function span(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return minutes > 0 ? `${minutes}m` : 'under a minute';
}

function closesText(closeTs: number, nowMs: number, zone: TimeZoneSetting): string {
  const left = closeTs - nowMs / 1000;
  if (left <= 0) return 'closing now';
  if (left >= FAR_DAYS * 86_400) {
    const date = new Date(closeTs * 1000).toLocaleDateString('en-US', { timeZone: zoneOf(zone), year: 'numeric', month: 'short', day: 'numeric' });
    return `closes ${date}`;
  }
  return `closes in ${span(left)}`;
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The sub-title, only when it says something the title doesn't: Kalshi's "On Nov 25, 2026" under "...on Nov 25, 2026?" adds nothing. */
function subtitleOf(view: EventLiveView, title: string): string | null {
  const sub = view.subTitle?.trim();
  if (!sub) return null;
  const known = new Set(wordsOf(title));
  return wordsOf(sub).some((w) => !known.has(w)) ? sub : null;
}

function statusOf(view: EventLiveView): string {
  if (view.state === 'reading') return 'reading';
  if (view.state === 'failed') return "couldn't be read";
  if (view.state === 'not-found') return 'not found';
  const best = STATUS_ORDER.find((s) => view.markets.some((m) => m.status === s));
  return (best && statusWords[best]) || '';
}

/** The title once, the sub-title when it adds to it, when the event closes (the earliest `closeTs` among its open markets; null when none is open or none has one), and its status. */
export function eventHeader(view: EventLiveView | undefined, nowMs: number, zone: TimeZoneSetting): { title: string; subtitle: string | null; closes: string | null; status: string } {
  if (!view) return { title: '', subtitle: null, closes: null, status: '' };
  const closes = view.markets.filter((m) => m.status === 'active' && m.closeTs !== null).map((m) => m.closeTs as number);
  const title = view.title || view.eventTicker;
  return {
    title,
    subtitle: subtitleOf(view, title),
    closes: view.state === 'ready' && closes.length > 0 ? closesText(Math.min(...closes), nowMs, zone) : null,
    status: statusOf(view),
  };
}
