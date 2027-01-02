import { SPACE_ROLE_GAP_CLASS, type SpaceRole } from '../primitives/Stack';
import {
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  BUBBLE_INDICATOR_BADGE_CLASS,
  BUBBLE_INFO_SURFACE_CLASS,
  BUBBLE_MUTED_SURFACE_CLASS,
  BUBBLE_SURFACE_CLASS,
} from './bubble-badge';
import type { ChatMessageContextMenuTargetProps } from './ChatMessageContextMenu';
import { BubbleCopyBadge } from './BubbleCopyBadge';
import { Button } from '../primitives/Button';
import { getWindow } from '../lib/window-registry';
import { Tooltip } from '../primitives/Tooltip';
import { useIsPhone } from '../primitives/useMediaQuery';
import { RevertIcon as AppCatalogRevertIcon } from '../icons/AppIcons';
import type { BotColor } from '@canopy/protocol/bot-glyph';
import { BotTintLayer } from './bots/BotIdentityDirectory';

const NAVIGATE_EXCLUDED_SELECTOR =
  'a, button, [role="button"], input, textarea, select, summary';

const BUBBLE_ACTIONS_SELECTOR = '[data-bubble-actions]';
const FOOTER_INSET_CLASS: Readonly<Record<SpaceRole, string>> = {
  tight: 'pt-1',
  inline: 'pt-2',
  item: 'pt-3',
  group: 'pt-4',
  block: 'pt-5',
  section: 'pt-6',
  page: 'pt-8',
  hero: 'pt-10',
};

export interface UserBubbleProps {
  copyText: string;
  children?: ReactNode;
  onRevert?: () => void;
  leading?: ReactNode;
  header?: ReactNode;
  variant?: 'default' | 'info' | 'muted' | 'transcript-row' | 'bot';
  botColor?: BotColor | null;
  media?: ReactNode;
  footer?: ReactNode;
  footerGap?: SpaceRole;
  dataTestId?: string;
  dataStatus?: string;
  onNavigate?: (element: HTMLElement) => void;
  actionsOnCorner?: boolean;
  contextMenu?: ChatMessageContextMenuTargetProps;
}

export function UserBubble({
  copyText,
  children,
  onRevert,
  leading,
  header,
  variant = 'default',
  botColor = null,
  media,
  footer,
  footerGap,
  dataTestId,
  dataStatus,
  onNavigate,
  actionsOnCorner = false,
  contextMenu,
}: UserBubbleProps): JSX.Element {
  const handleNavigateClick = (event: MouseEvent<HTMLDivElement>): void => {
    if (!onNavigate) return;
    if (startedOutside(event.target, event.currentTarget)) return;
    const view = getWindow(event.currentTarget);
    const target = event.target;
    if (
      target instanceof view.Element &&
      target.closest(NAVIGATE_EXCLUDED_SELECTOR)
    ) {
      return;
    }
    const selection = view.getSelection();
    if (selection && !selection.isCollapsed) return;
    onNavigate(event.currentTarget);
  };
  const navigateClass = onNavigate ? ' cursor-pointer' : '';

  const isPhone = useIsPhone();
  const botTint = variant === 'bot' ? botColor : null;

  const handleContextMenu = contextMenu
    ? (event: MouseEvent<HTMLDivElement>): void => {
        if (startedOutside(event.target, event.currentTarget)) return;
        if (isFromBubbleActions(event.target, event.currentTarget)) return;
        contextMenu.onContextMenu(event);
      }
    : undefined;
  const handleKeyDown = contextMenu
    ? (event: KeyboardEvent<HTMLDivElement>): void => {
        if (startedOutside(event.target, event.currentTarget)) return;
        contextMenu.onKeyDown(event);
      }
    : undefined;

  const showCopy = variant !== 'transcript-row';
  const phoneSurfaceClass =
    isPhone && variant !== 'transcript-row' ? ' ml-auto w-fit max-w-17/20' : '';

  const badgeClusterClass =
    isPhone && !actionsOnCorner
      ? 'absolute right-1 top-1 z-10 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:gap-4 pointer-coarse:opacity-100'
      : 'absolute -right-4 -top-2 z-10 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:gap-4 pointer-coarse:opacity-100';

  const badgeCount = (onRevert ? 1 : 0) + (showCopy ? 1 : 0);
  const phoneBadgeClearanceClass =
    !isPhone || actionsOnCorner || badgeCount === 0
      ? ''
      : badgeCount === 2
        ? ' pr-17 pointer-coarse:pr-20'
        : ' pr-9';

  return (
    <div
      className={`group relative${phoneSurfaceClass}${contextMenu ? ' focus-ring rounded-xl' : ''}`}
      data-testid={dataTestId}
      data-status={dataStatus}
      data-role="user"
      tabIndex={contextMenu ? -1 : undefined}
      onContextMenu={handleContextMenu}
      onKeyDown={handleKeyDown}
    >
      {leading != null && (
        <span
          className={`absolute -left-2 -top-2 z-10 ${BUBBLE_INDICATOR_BADGE_CLASS}`}
        >
          {leading}
        </span>
      )}
      <div className={badgeClusterClass} data-bubble-actions="">
        {onRevert && (
          <Tooltip label="Revert this turn">
            <Button
              variant="secondary"
              size="compact"
              iconOnly
              onClick={onRevert}
              aria-label="Revert this turn"
              data-testid="reset-to-point-button"
            >
              <AppCatalogRevertIcon size="sm" aria-hidden="true" />
            </Button>
          </Tooltip>
        )}
        {showCopy && (
          <BubbleCopyBadge copyText={copyText} dataTestId="user-bubble-copy" />
        )}
      </div>
      <div
        className={
          (variant === 'transcript-row'
            ? 'min-w-0'
            : variant === 'info'
              ? `${BUBBLE_INFO_SURFACE_CLASS} text-s fg-primary`
              : variant === 'muted'
                ? `${BUBBLE_MUTED_SURFACE_CLASS} text-s fg-primary`
                : `${BUBBLE_SURFACE_CLASS} text-s fg-primary`) +
          (botTint ? ' relative isolate' : '') +
          navigateClass +
          phoneBadgeClearanceClass
        }
        data-testid="remote-control-chat-message-content"
        data-bot-tint={botTint ? '' : undefined}
        onClick={onNavigate ? handleNavigateClick : undefined}
      >
        {botTint ? <BotTintLayer color={botTint} /> : null}
        {header}
        {media}
        {children}
      </div>
      {footerGap === undefined ? (
        footer
      ) : (
        <div
          className={`flex flex-col ${SPACE_ROLE_GAP_CLASS[footerGap]} ${FOOTER_INSET_CLASS[footerGap]} empty:hidden`}
        >
          {footer}
        </div>
      )}
    </div>
  );
}

function startedOutside(
  target: EventTarget | null,
  bubble: HTMLElement,
): boolean {
  return !(isNode(target) && bubble.contains(target));
}

function isNode(target: EventTarget | null): target is Node {
  return target !== null && 'nodeType' in target;
}

function isFromBubbleActions(
  target: EventTarget | null,
  wrapper: HTMLElement,
): boolean {
  const view = getWindow(wrapper);
  return (
    target instanceof view.Element &&
    target.closest(BUBBLE_ACTIONS_SELECTOR) !== null
  );
}
