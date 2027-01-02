import {
  createContext,
  useContext,
  type JSX,
  type ReactElement,
  type ReactNode,
} from 'react';
import type { TurnFeedbackRating } from '@canopy/protocol/turn-feedback';
import { ThumbsDownIcon } from '../icons/ThumbsDownIcon';
import { ThumbsUpIcon } from '../icons/ThumbsUpIcon';
import { Button } from '../primitives/Button';
import { CLEAN_ICON_BUTTON_VARIANT } from './chat-look';
import { MenuItem, MenuItemIcon } from '../primitives/MenuItem';

export const TurnFeedbackAsMenuItemsContext = createContext(false);

export interface TurnFeedbackControlProps {
  rating?: TurnFeedbackRating;
  syncState?: 'pending' | 'synced' | 'failed';
  onRate: (rating: TurnFeedbackRating | null) => void;
  renderTooltip?: (node: ReactElement, label: string) => ReactNode;
}

export function TurnFeedbackControl({
  rating,
  syncState,
  onRate,
  renderTooltip,
}: TurnFeedbackControlProps): JSX.Element {
  const asMenuItems = useContext(TurnFeedbackAsMenuItemsContext);
  const wrap = (node: ReactElement, label: string): ReactNode =>
    renderTooltip ? renderTooltip(node, label) : node;

  const upSelected = rating === 'up';
  const downSelected = rating === 'down';

  if (asMenuItems) {
    return (
      <>
        <MenuItem
          role="menuitemcheckbox"
          aria-checked={upSelected}
          data-testid="turn-feedback-up"
          onClick={(): void => {
            onRate(upSelected ? null : 'up');
          }}
        >
          <MenuItemIcon>
            <ThumbsUpIcon
              aria-hidden="true"
              {...(upSelected ? { fill: 'currentColor' } : {})}
            />
          </MenuItemIcon>
          Good response
        </MenuItem>
        <MenuItem
          role="menuitemcheckbox"
          aria-checked={downSelected}
          data-testid="turn-feedback-down"
          onClick={(): void => {
            onRate(downSelected ? null : 'down');
          }}
        >
          <MenuItemIcon>
            <ThumbsDownIcon
              aria-hidden="true"
              {...(downSelected ? { fill: 'currentColor' } : {})}
            />
          </MenuItemIcon>
          Bad response
        </MenuItem>
      </>
    );
  }

  return (
    <div
      data-testid="turn-feedback-control"
      data-rating={rating ?? 'none'}
      data-sync-state={syncState ?? 'none'}
      className="flex items-center gap-0.5 pointer-coarse:gap-4"
    >
      {wrap(
        <Button
          variant={CLEAN_ICON_BUTTON_VARIANT}
          size="sm"
          iconOnly
          data-testid="turn-feedback-up"
          aria-label="Good response"
          aria-pressed={upSelected}
          onClick={(): void => {
            onRate(upSelected ? null : 'up');
          }}
        >
          <ThumbsUpIcon
            size="sm"
            aria-hidden="true"
            {...(upSelected ? { fill: 'currentColor' } : {})}
          />
        </Button>,
        'Good response',
      )}
      {wrap(
        <Button
          variant={CLEAN_ICON_BUTTON_VARIANT}
          size="sm"
          iconOnly
          data-testid="turn-feedback-down"
          aria-label="Bad response"
          aria-pressed={downSelected}
          onClick={(): void => {
            onRate(downSelected ? null : 'down');
          }}
        >
          <ThumbsDownIcon
            size="sm"
            aria-hidden="true"
            {...(downSelected ? { fill: 'currentColor' } : {})}
          />
        </Button>,
        'Bad response',
      )}
    </div>
  );
}
