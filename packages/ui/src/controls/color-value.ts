/**
 * The colour control's values: what the control is given and what it hands back. A colour comes in as '#rgb', '#rrggbb',
 * '#rrggbbaa', 'rgb(r, g, b)' or 'rgba(r, g, b, a)' (what a theme token or an earlier version saved), and goes out as lower-case
 * '#rrggbb' when fully opaque, else '#rrggbbaa', so a saved colour is one form whatever picked it. Pure, so it is tested without a page.
 */

export interface Rgba {
  r: number;
  g: number;
  b: number;
  /** 0 to 255, as the two hex digits keep it. */
  a: number;
}

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const NUM = '(\\d+(?:\\.\\d+)?)';
const RGB = new RegExp(`^rgb\\(\\s*${NUM}\\s*,\\s*${NUM}\\s*,\\s*${NUM}\\s*\\)$`, 'i');
const RGBA = new RegExp(`^rgba\\(\\s*${NUM}\\s*,\\s*${NUM}\\s*,\\s*${NUM}\\s*,\\s*(\\d*\\.?\\d+)\\s*\\)$`, 'i');

const byte = (n: number) => Math.round(n);
const hex2 = (n: number) => n.toString(16).padStart(2, '0');

/** The colour's channels, or null when `color` is not one of the forms above. A channel over 255 or an alpha over 1 is not a colour. */
export function parseColor(color: string): Rgba | null {
  const text = color.trim();
  const h = HEX.exec(text);
  if (h) {
    let digits = h[1] as string;
    if (digits.length === 3) digits = [...digits].map((c) => c + c).join('');
    return {
      r: parseInt(digits.slice(0, 2), 16),
      g: parseInt(digits.slice(2, 4), 16),
      b: parseInt(digits.slice(4, 6), 16),
      a: digits.length === 8 ? parseInt(digits.slice(6, 8), 16) : 255,
    };
  }
  const m = RGB.exec(text) ?? RGBA.exec(text);
  if (!m) return null;
  const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const alpha = m[4] === undefined ? 1 : Number(m[4]);
  if (r > 255 || g > 255 || b > 255 || alpha > 1) return null;
  return { r: byte(r), g: byte(g), b: byte(b), a: byte(alpha * 255) };
}

/** The channels as the saved form: '#rrggbb' when fully opaque, else '#rrggbbaa'. */
export function formatColor(c: Rgba): string {
  return `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}${c.a === 255 ? '' : hex2(c.a)}`;
}

/** Any accepted form as the saved one (lower case, alpha rounded to two hex digits), or null when it can't be read. */
export function toSavedHex(color: string): string | null {
  const c = parseColor(color);
  return c ? formatColor(c) : null;
}

/** The colour's opacity as a whole percent (0 to 100); 100 for what can't be read. */
export function opacityPercent(color: string): number {
  const c = parseColor(color);
  return c ? Math.round((c.a / 255) * 100) : 100;
}

/** The colour with its opacity set to `percent` (0 to 100, clamped), in the saved form; null when the colour can't be read. */
export function withOpacityPercent(color: string, percent: number): string | null {
  const c = parseColor(color);
  if (!c) return null;
  // A percent that is not a number counts as fully opaque, so the saved colour never holds 'NaN'.
  const p = Number.isNaN(percent) ? 100 : Math.min(100, Math.max(0, percent));
  return formatColor({ ...c, a: Math.round((p / 100) * 255) });
}

/** The colour with its opacity replaced by that of `keepFrom`: a palette swatch picked keeps the opacity the colour had. */
export function withOpacityOf(color: string, keepFrom: string): string | null {
  const c = parseColor(color);
  const k = parseColor(keepFrom);
  if (!c) return null;
  return formatColor({ ...c, a: k ? k.a : 255 });
}

/** What the hex field accepts: '#rrggbb' or '#rrggbbaa' (the '#' may be left out). Returns the saved form, or null when the text is not one. */
export function parseHexField(text: string): string | null {
  const t = text.trim();
  if (!/^#?([0-9a-f]{6}|[0-9a-f]{8})$/i.test(t)) return null;
  return toSavedHex(t);
}

/**
 * What the hex field does with its text when it is applied: a valid '#rrggbb' or '#rrggbbaa' that is a different colour
 * from `current` (the saved form) is handed on as `apply`, and the field then shows that saved form; the same colour in other letters,
 * or text that is not a colour, applies nothing and the field goes back to `current`. Six digits keep the current opacity, as a swatch
 * does; eight set it.
 */
export function resolveHexDraft(draft: string, current: string): { apply: string | null; draft: string } {
  const typed = parseHexField(draft);
  const next = typed !== null && draft.trim().replace(/^#/, '').length === 6 ? withOpacityOf(typed, current) : typed;
  if (next === null || next === current) return { apply: null, draft: current };
  return { apply: next, draft: next };
}

/** The colour's six-digit form with its opacity left off, for matching a palette swatch. */
export function opaqueHex(color: string): string | null {
  const c = parseColor(color);
  return c ? formatColor({ ...c, a: 255 }) : null;
}
