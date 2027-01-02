import type { JSX, MouseEvent, Ref } from 'react';
import {
  BuildingIcon,
  GlobeIcon,
  Lock,
  ShareIcon,
  UserGroupIcon,
} from '../icons/AppIcons';
import type { MarketplaceShareAction } from '../lib/marketplace-share';
import { Button, type ButtonVariant } from '../primitives/Button';
import { Tooltip } from '../primitives/Tooltip';
import { HeaderActionButton } from './HeaderActionButton';

export interface ShareActionButtonProps {
  ariaLabel: string;
  onClick: () => void;
  placement: 'row' | 'header' | 'detail' | 'inline' | 'toolbar';
  size?: 'compact';
  disabled?: boolean;
  disabledReason?: string;
  dataTestId?: string;
  shareState?: ShareActionState;
  buttonRef?: Ref<HTMLButtonElement>;
  expanded?: boolean;
  popup?: 'dialog' | 'menu';
}

export type ShareActionStateIcon = 'lock' | 'people' | 'building' | 'globe';

export interface ShareActionState {
  readonly icon: ShareActionStateIcon;
  readonly label: string;
}

export const SHARE_ACTION_LABEL = 'Share';

export function ShareStateGlyph({
  icon,
  size = 'sm',
  px,
}: {
  readonly icon: ShareActionStateIcon;
  readonly size?: 'sm' | 'md';
  readonly px?: number;
}): JSX.Element {
  const dimensions = px === undefined ? { size } : { width: px, height: px };
  switch (icon) {
    case 'lock':
      return <Lock {...dimensions} aria-hidden />;
    case 'people':
      return <UserGroupIcon {...dimensions} aria-hidden />;
    case 'building':
      return <BuildingIcon {...dimensions} aria-hidden />;
    case 'globe':
      return <GlobeIcon {...dimensions} aria-hidden />;
  }
}

const PLACEMENT_VARIANT: Record<
  ShareActionButtonProps['placement'],
  ButtonVariant
> = {
  row: 'ghost',
  header: 'secondary',
  detail: 'secondary',
  inline: 'ghost',
  toolbar: 'ghost',
};

export function ShareActionButton({
  ariaLabel,
  onClick,
  placement,
  size = 'compact',
  disabled = false,
  disabledReason,
  dataTestId,
  shareState,
  buttonRef,
  expanded,
  popup = 'dialog',
}: ShareActionButtonProps): JSX.Element {
  if (placement === 'toolbar') {
    const shared = shareState !== undefined && shareState.icon !== 'lock';
    return (
      <HeaderActionButton
        ref={buttonRef}
        stateStyle="toolbar"
        iconOnly
        tone="neutral"
        aria-label={ariaLabel}
        aria-disabled={disabled ? true : undefined}
        aria-description={disabled ? disabledReason : shareState?.label}
        aria-haspopup={expanded === undefined ? undefined : popup}
        aria-expanded={expanded}
        data-testid={dataTestId}
        data-share-state={shareState?.icon}
        tooltipLabel={
          disabled && disabledReason ? (
            disabledReason
          ) : shared ? (
            shareState.label
          ) : shareState === undefined ? (
            SHARE_ACTION_LABEL
          ) : (
            <>
              <span aria-hidden>{SHARE_ACTION_LABEL}</span>
              <span className="sr-only">{shareState.label}</span>
            </>
          )
        }
        onClick={(event: MouseEvent<HTMLButtonElement>): void => {
          if (disabled) {
            event.preventDefault();
            return;
          }
          onClick();
        }}
      >
        {shared ? (
          <ShareStateGlyph icon={shareState.icon} px={16} />
        ) : (
          <ShareIcon size={16} aria-hidden />
        )}
      </HeaderActionButton>
    );
  }
  const labeled = placement === 'detail' || placement === 'inline';
  const icon =
    shareState === undefined ? (
      <ShareIcon size="sm" aria-hidden />
    ) : (
      <ShareStateGlyph icon={shareState.icon} />
    );
  const shared = {
    ref: buttonRef,
    variant: PLACEMENT_VARIANT[placement],
    'data-testid': dataTestId,
    'data-share-state': shareState?.icon,
    'aria-label': ariaLabel,
    'aria-disabled': disabled ? true : undefined,
    'aria-description': disabled ? disabledReason : shareState?.label,
    'aria-haspopup': expanded === undefined ? undefined : popup,
    'aria-expanded': expanded,
    onClick: (event: MouseEvent<HTMLButtonElement>): void => {
      if (disabled) {
        event.preventDefault();
        return;
      }
      onClick();
    },
  };
  const button = labeled ? (
    <Button {...shared} size={size}>
      {icon}
      {SHARE_ACTION_LABEL}
    </Button>
  ) : (
    <Button {...shared} size={size} iconOnly>
      {icon}
    </Button>
  );
  if (disabled && disabledReason) {
    return (
      <Tooltip label={disabledReason} showOnTouch>
        {button}
      </Tooltip>
    );
  }
  if (shareState !== undefined)
    return <Tooltip label={shareState.label}>{button}</Tooltip>;
  if (labeled) return button;
  return <Tooltip label={SHARE_ACTION_LABEL}>{button}</Tooltip>;
}

export function InlineShareActionSpace({
  dataTestId,
}: {
  readonly dataTestId?: string;
}): JSX.Element {
  return (
    <span
      aria-hidden
      className="invisible inline-flex shrink-0"
      data-testid={dataTestId}
    >
      <Button
        variant={PLACEMENT_VARIANT.inline}
        size="compact"
        tabIndex={-1}
        onClick={noop}
      >
        <ShareIcon size="sm" aria-hidden />
        {SHARE_ACTION_LABEL}
      </Button>
    </span>
  );
}

export interface MarketplaceShareButtonProps {
  action: MarketplaceShareAction | undefined;
  name: string;
  placement: ShareActionButtonProps['placement'];
  dataTestId?: string;
}

export function MarketplaceShareButton({
  action,
  name,
  placement,
  dataTestId,
}: MarketplaceShareButtonProps): JSX.Element | null {
  if (!action) return null;
  return (
    <ShareActionButton
      placement={placement}
      dataTestId={dataTestId}
      ariaLabel={`Share ${name}`}
      onClick={action.status === 'shareable' ? action.onShare : noop}
      disabled={action.status === 'blocked'}
      disabledReason={action.status === 'blocked' ? action.reason : undefined}
    />
  );
}

function noop(): void {}
