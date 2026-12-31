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
  surface?: 'status' | 'development';
  onClick?: () => void;
  disabled?: boolean;
  testId: string;
  title?: ReactNode;
  trailingAction?: SidebarFooterBannerAction;
  expansion?: {
    expanded: boolean;
    content: ReactNode;
    collapseAction: SidebarFooterBannerAction;
  };
}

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
  const tall = tallSidebar || expansion !== undefined;
  if (onClick && trailingAction) {
    const row = (
      <SidebarFooterBannerSurface
        split
        tall={tall}
        surface={expansion ? undefined : surface}
        data-testid={`${testId}-row`}
      >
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
