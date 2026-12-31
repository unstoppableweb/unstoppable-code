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

/**
 * The one Share action: the share glyph, labelled `Share`, wherever a
 * shareable resource is listed or opened. A list row and a detail header
 * render the same control, so sharing looks and reads the same for skills,
 * pipelines, automations, agents, collections, plugins and project templates.
 *
 * The icon placements show `Share` as their tooltip. Their accessible name
 * names the resource, so a screen reader can tell a list's Share buttons
 * apart. The `detail` placement shows a visible `Share` label instead, with
 * the shared secondary recipe. Every Marketplace detail puts it in the same
 * place: the top right of its Back row, or of a dialog's title bar. The
 * `inline` placement is the quiet labeled button on a chat card (CAN-8222):
 * the state's glyph and `Share`, with the audience in its tooltip.
 *
 * A disabled Share stays focusable, using `aria-disabled` instead of the
 * native attribute. Keyboard users can still reach the tooltip and its
 * `aria-description`, which explain why sharing is unavailable. Activation
 * never calls `onClick`.
 */
export interface ShareActionButtonProps {
  /** Accessible name, e.g. `Share Release notes`. */
  ariaLabel: string;
  onClick: () => void;
  /**
   * `row` is the quiet circle at the end of a list row; `header` is the
   * secondary circle that sits with a detail header's other actions;
   * `detail` is the labeled secondary button at the top right of a
   * Marketplace detail's Back row or dialog title bar; `inline` is the
   * labeled ghost button inside a chat card (a file chip, a one-file
   * changes header, an inline visual); `toolbar` is the quiet icon tile
   * among a toolbar's other `HeaderActionButton` tiles (the in-app
   * browser's address bar).
   */
  placement: 'row' | 'header' | 'detail' | 'inline' | 'toolbar';
  /**
   * The `header` and `detail` buttons' size: `compact`, the 28px capsule a
   * page header's actions use. The deprecated `control` rectangle is gone.
   */
  size?: 'compact';
  disabled?: boolean;
  disabledReason?: string;
  dataTestId?: string;
  /**
   * Share panel v2 (CAN-8226): the resource's current access. The glyph
   * shows it (a lock when not shared, people for a team, a building for an
   * organization, a globe for anyone with the link) and the tooltip names
   * the audience. The label stays `Share`. Omitted, the share glyph shows.
   */
  shareState?: ShareActionState;
  /** The button element, for a panel anchored to it. */
  buttonRef?: Ref<HTMLButtonElement>;
  /** The panel this button opens is showing. */
  expanded?: boolean;
  /**
   * What `expanded` opens, for `aria-haspopup`: the share panel (`dialog`,
   * the default) or a menu of what to share (`menu`, CAN-8241).
   */
  popup?: 'dialog' | 'menu';
}

/** Which glyph shows a resource's access on its Share button. */
export type ShareActionStateIcon = 'lock' | 'people' | 'building' | 'globe';

/** A resource's access as its Share button shows it. */
export interface ShareActionState {
  readonly icon: ShareActionStateIcon;
  /** Names the audience, e.g. `Shared with Design` or `Not shared`. */
  readonly label: string;
}

/** The label every Share action shows. */
export const SHARE_ACTION_LABEL = 'Share';

/** The glyph for a share state; also used by the share panel's rows. */
export function ShareStateGlyph({
  icon,
  size = 'sm',
  px,
}: {
  readonly icon: ShareActionStateIcon;
  readonly size?: 'sm' | 'md';
  /** An exact square size, for a control with its own glyph size. */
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

/**
 * A share state line (CAN-8230), such as `Not shared` or `Shared with
 * Design`: the state's glyph and the caller's text, in the quiet caption
 * ink. For a surface that can't hold a Share button, such as a changed-file
 * row that is one whole-row button (CAN-8222).
 */
export function ShareStateCaption({
  state,
  text,
  dataTestId,
}: {
  readonly state: ShareActionState;
  /** The whole line; the caller names the resource and the audience. */
  readonly text: string;
  readonly dataTestId?: string;
}): JSX.Element {
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1 text-xs fg-tertiary"
      data-testid={dataTestId}
      data-share-state={state.icon}
    >
      <ShareStateGlyph icon={state.icon} px={12} />
      <span className="min-w-0 truncate">{text}</span>
    </span>
  );
}

const PLACEMENT_VARIANT: Record<
  ShareActionButtonProps['placement'],
  ButtonVariant
> = {
  // The row placement sits on a list row's hover surface.
  row: 'ghost',
  header: 'secondary',
  detail: 'secondary',
  // Quiet inside a chat card, beside the card's own text.
  inline: 'ghost',
  // Drawn by `HeaderActionButton`, which takes its own quiet variant.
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
    // Beside an address field a lock reads as the page's security, so the
    // tile keeps the share glyph until the resource is shared; a shared
    // audience shows its own glyph and names it in the tooltip.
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
            // The open tooltip describes the button and overrides its
            // `aria-description`, so it shows `Share` and is read as the
            // state (`Not shared`), which the name doesn't already say.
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
    // The square placements keep the 28px frame of the header's other
    // actions: the deprecated rectangle by default, the capsule on request.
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
  // The state's tooltip names the audience, which the label doesn't.
  if (shareState !== undefined)
    return <Tooltip label={shareState.label}>{button}</Tooltip>;
  // A labeled button already reads `Share`; a redundant tooltip adds noise.
  if (labeled) return button;
  return <Tooltip label={SHARE_ACTION_LABEL}>{button}</Tooltip>;
}

/**
 * The space an `inline` Share button takes, kept empty while its state is
 * unknown (CAN-8327). A chat card that reserves it doesn't move when the
 * state arrives mid-scroll: the button takes the space instead. It is the
 * same button, so the space always fits, hidden from sight, pointer, focus
 * and screen readers.
 */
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
  /** Omitted when the host has no sharing capability: nothing renders. */
  action: MarketplaceShareAction | undefined;
  /** The resource name, used in the accessible name. */
  name: string;
  placement: ShareActionButtonProps['placement'];
  dataTestId?: string;
}

/**
 * Renders a Marketplace entry's share action from its one discriminated
 * state: an enabled callback or a blocked reason. Hosts never pass separate
 * callback, reason and visibility props that could disagree.
 */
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
