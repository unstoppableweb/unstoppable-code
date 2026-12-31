import { ControlButton } from '@canopy/ui-shared/components';
import {
  SidebarFooterBannerCornerGlyph,
  SidebarFooterBannerExpandableSurface,
  SidebarFooterBannerSurface,
} from '@canopy/ui-shared/components';
import { type JSX, type ReactNode } from 'react';
import { Button, HoverCard, Tooltip } from '@canopy/ui-shared/components';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

interface SidebarFooterBannerAction {
  ariaLabel: string;
  icon: ReactNode;
  onClick: () => void;
  testId: string;
  title?: string;
}

interface SidebarFooterBannerProps {
  ariaLabel?: string;
  children: ReactNode;
  /**
   * `status` is the raised card every interactive prompt shares (update,
   * sign-in repair, resume queue, clone progress): the card stays under the
   * pointer and a `bg-subtle` wash darkens it, rather than each prompt
   * choosing whether hover replaces the card.
   */
  surface?: 'status' | 'development';
  onClick?: () => void;
  disabled?: boolean;
  testId: string;
  /** Hover content; only a string also becomes a static banner's native title. */
  title?: ReactNode;
  /**
   * Optional secondary icon button rendered at the trailing edge. Only valid
   * together with `onClick`; the banner then renders as a row of two sibling
   * buttons so the markup stays valid (no nested buttons).
   */
  trailingAction?: SidebarFooterBannerAction;
  /**
   * Lets a `status` banner turn in place into a taller card: while
   * `expanded`, `content` replaces the banner row on the same surface, and
   * the height eases between the two. One corner button serves both states:
   * `trailingAction` while collapsed, `collapseAction` (which folds the card
   * back) while open; its glyph turns from a close into a minus. Only valid
   * together with `onClick` and `trailingAction`.
   */
  expansion?: {
    expanded: boolean;
    content: ReactNode;
    collapseAction: SidebarFooterBannerAction;
  };
}

/**
 * Shared compact surface for status banners anchored immediately above the
 * sidebar account divider. Static development context and interactive prompts
 * use the same geometry while supplying their own semantic colors/elevation.
 */
export function SidebarFooterBanner({
  ariaLabel,
  children,
  surface,
  onClick,
  disabled,
  testId,
  title,
  trailingAction,
  expansion,
}: SidebarFooterBannerProps): JSX.Element {
  const tallSidebar = useLabsExperimentEnabled('sidebar');
  // An expandable banner is always the 32px one: its corner button (close,
  // then minimize) needs room to sit 4px in from the top, side and bottom.
  const tall = tallSidebar || expansion !== undefined;
  if (onClick && trailingAction) {
    const row = (
      <SidebarFooterBannerSurface
        split
        tall={tall}
        // An expandable banner draws its surface on the card around the row.
        surface={expansion ? undefined : surface}
        data-testid={`${testId}-row`}
      >
        {/* `data-banner-primary` lets the consumer scope row-level hover
            treatments to the primary action via `has-[...]` so hovering the
            trailing icon button highlights only itself. */}
        {/* HoverCard (not Tooltip): its wrapper carries no `shrink-0`,
            so it can take over the primary button's `min-w-0 flex-1` slot and
            the label keeps truncating. */}
        <HoverCard
          disabled={title === undefined}
          triggerWrapperClassName="h-full min-w-0 flex-1"
          surfaceClassName="w-max max-w-72"
          surfacePadding="compact"
          content={<span className="text-xs fg-primary">{title}</span>}
        >
          <ControlButton
            type="button"
            onClick={onClick}
            disabled={disabled}
            aria-label={ariaLabel}
            presentation="sidebar-banner-primary"
            data-testid={testId}
            data-banner-primary
            aria-expanded={expansion ? expansion.expanded : undefined}
          >
            {children}
          </ControlButton>
        </HoverCard>
        {/* The 24px quiet icon button sits as far in from the banner's
            trailing edge as from its top and bottom: 4px in the 32px banner
            (-mr-1 against its pr-2), 2px in the 28px one (-mr-1.5), which
            has no room for 4px. Its corners nest inside the banner's: row
            radius minus the inset. An expandable banner keeps the slot empty:
            its card draws one corner button over both states instead. */}
        {expansion ? (
          <span
            aria-hidden="true"
            className={`h-6 w-6 shrink-0 ${tall ? '-mr-1' : '-mr-1.5'}`}
          />
        ) : (
          <Tooltip
            label={trailingAction.title ?? trailingAction.ariaLabel}
            className={tall ? '-mr-1' : '-mr-1.5'}
          >
            <Button
              variant="ghost"
              size="xs"
              iconOnly
              iconShape={tall ? 'nested' : 'nested-banner'}
              onClick={trailingAction.onClick}
              aria-label={trailingAction.ariaLabel}
              data-testid={trailingAction.testId}
            >
              {trailingAction.icon}
            </Button>
          </Tooltip>
        )}
      </SidebarFooterBannerSurface>
    );
    if (!expansion) {
      return row;
    }
    // The corner button sits where the banner's close was and stays there
    // while the card opens: close when collapsed, minimize when open, its
    // glyph turning from one into the other.
    const cornerAction = expansion.expanded
      ? expansion.collapseAction
      : trailingAction;
    return (
      <SidebarFooterBannerExpandableSurface
        data-testid={`${testId}-card`}
        expanded={expansion.expanded}
        header={row}
        cornerAction={
          <div
            className={`absolute ${tall ? 'right-1 top-1' : 'right-0.5 top-0.5'}`}
          >
            <Tooltip label={cornerAction.title ?? cornerAction.ariaLabel}>
              <Button
                variant="ghost"
                size="xs"
                iconOnly
                iconShape={tall ? 'nested' : 'nested-banner'}
                onClick={cornerAction.onClick}
                aria-label={cornerAction.ariaLabel}
                data-testid={cornerAction.testId}
              >
                <SidebarFooterBannerCornerGlyph
                  shape={expansion.expanded ? 'minus' : 'close'}
                />
              </Button>
            </Tooltip>
          </div>
        }
      >
        {expansion.content}
      </SidebarFooterBannerExpandableSurface>
    );
  }

  if (onClick) {
    return (
      <Tooltip
        label={title}
        suppressed={title === undefined}
        className="w-full"
      >
        <ControlButton
          type="button"
          onClick={onClick}
          disabled={disabled}
          aria-label={ariaLabel}
          presentation="sidebar-banner-action"
          appearance={{ tall, surface: surface ?? 'plain' }}
          data-testid={testId}
        >
          {children}
        </ControlButton>
      </Tooltip>
    );
  }

  return (
    <SidebarFooterBannerSurface
      tall={tall}
      surface={surface}
      title={typeof title === 'string' ? title : undefined}
      data-testid={testId}
      // Non-interactive banners with an accessible label are live statuses
      // (e.g. update download progress); unlabeled ones are decorative.
      role={ariaLabel ? 'status' : undefined}
      aria-label={ariaLabel}
    >
      {children}
    </SidebarFooterBannerSurface>
  );
}

export type SidebarFooterBannerIconTone =
  | 'secondary'
  | 'accent'
  | 'warning'
  | 'destructive';

/**
 * The banner's 20px leading slot, 6px from the card edge, so every banner's
 * label starts on the same line. The glyph's ink carries the state; the label
 * stays `fg-primary`.
 */
export function SidebarFooterBannerIconSlot({
  tone = 'secondary',
  children,
}: {
  tone?: SidebarFooterBannerIconTone;
  children: ReactNode;
}): JSX.Element {
  const toneClassName =
    tone === 'accent'
      ? 'fg-accent'
      : tone === 'warning'
        ? 'fg-warning'
        : tone === 'destructive'
          ? 'fg-destructive'
          : 'fg-secondary';
  return (
    <span
      data-testid="sidebar-footer-banner-icon"
      className={`ml-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center ${toneClassName}`}
    >
      {children}
    </span>
  );
}

export { SidebarFooterBannerIconSlot as SidebarFooterBannerIcon };
