/**
 * An icon from Tabler Icons, drawn as TradingView draws its own: thin lines. Each icon is imported by name where it is used, so
 * only those are bundled: `<Icon icon={IconPlus} />`. Nothing is taken from TradingView.
 */
import type { Icon as TablerIcon } from '@tabler/icons-react';

/** TradingView's icons are drawn with thin lines; Tabler's default stroke is 2 at 24 px. */
export const ICON_STROKE = 1.5;

export function Icon({ icon: Glyph, size = 18, label }: { icon: TablerIcon; size?: number; label?: string }) {
  return <Glyph size={size} stroke={ICON_STROKE} aria-hidden={label === undefined} aria-label={label} focusable={false} />;
}
