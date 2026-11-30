/**
 * Text that came from Kalshi (an error body, a ticker in a warning) is untrusted. Before it goes into a log line or
 * a message it is made single-line and short, so it can't forge log lines, flood a log, or use invisible
 * characters (text direction, zero width, soft hyphen, filler and tag characters) to disguise what it says.
 */
const CONTROL_OR_INVISIBLE = new RegExp(
  '[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]+',
  'gu',
);

export function safeText(text: string, max = 120): string {
  // Bound the work first (an error body can be large), then cut on whole characters, never inside a surrogate pair.
  const flat = text.slice(0, max * 4 + 8).replace(CONTROL_OR_INVISIBLE, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : flat;
}
