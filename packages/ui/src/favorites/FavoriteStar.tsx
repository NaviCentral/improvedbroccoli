/**
 * The favorite star on a tab's top bar (Kenning's decision 58; on a perp's too from 2026-12-03, the owner's): a compact icon button on
 * the bar's line, filled while the tab's event or perp is among the favorites. The event tab's and the perp tab's top bars both draw it.
 */
import { IconStar, IconStarFilled } from '@tabler/icons-react';
import { Icon } from '../controls/Icon';
import s from './FavoriteStar.module.css';

export interface FavoriteStarProps {
  starred: boolean;
  onToggle(): void;
  testId: string;
}

export function FavoriteStar({ starred, onToggle, testId }: FavoriteStarProps) {
  return (
    <button
      type="button"
      className={`${s.star} ${starred ? s.starred : ''}`}
      aria-pressed={starred}
      aria-label="Favorite"
      title={starred ? 'Remove from favorites' : 'Add to favorites'}
      data-testid={testId}
      onClick={onToggle}
    >
      <Icon icon={starred ? IconStarFilled : IconStar} size={16} />
    </button>
  );
}
