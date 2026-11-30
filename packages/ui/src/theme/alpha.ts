/**
 * A `#rrggbb` or `#rgb` colour at `alpha`, for a canvas, which can't use `color-mix` (pure, so it can be used and tested without the page;
 * `theme.ts` re-exports it). `canvasColors` gives every opaque token as `#rrggbb`; `#rgb` is the form the packaged build's minifier
 * shortens one to (`--improvedbroccoli-bg`'s `#000000` is `#000` there). Any other form is returned as it is, without `alpha`.
 */
export function withAlpha(color: string, alpha: number): string {
  const hex = color.trim().replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, '#$1$1$2$2$3$3');
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return color;
  return `rgba(${parseInt(m[1]!, 16)}, ${parseInt(m[2]!, 16)}, ${parseInt(m[3]!, 16)}, ${alpha})`;
}
