import type { JSX, ReactNode } from 'react';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  Button,
  DetailActionBar,
  DetailActionSlotsProvider,
  DetailHeader,
  DetailHeaderActionsProvider,
  DetailMoreItemsContributionProvider,
  DetailMoreItemsProvider,
  DetailMoreMenu,
  orderDetailMoreItems,
  useDetailActionSlots,
  useDetailHeaderActionsHost,
  useDetailMoreItemContributions,
  type DetailMoreMenuItem,
  Heading,
} from '@canopy/ui-shared/components';
import { ChevronLeftMediumIcon as AppCatalogChevronLeftMediumIcon } from '@canopy/ui-shared/icons/AppIcons';

export interface MarketplaceDetailPageHeader {
  description?: ReactNode;
  meta?: readonly ReactNode[];
}

export interface MarketplaceDetailPageShellProps {
  title: string;
  privateTitle?: boolean;
  onNavigateBack?: () => void;
  headerActions?: ReactNode;
  share?: ReactNode;
  breadcrumbs?: ReactNode;
  contentOwnsTitle?: boolean;
  width?: 'constrained' | 'fluid';
  header?: MarketplaceDetailPageHeader;
  moreItems?: readonly DetailMoreMenuItem[];
  children: ReactNode;
}

export function MarketplaceDetailPageShell({
  title,
  privateTitle = false,
  onNavigateBack,
  headerActions,
  share,
  breadcrumbs,
  contentOwnsTitle = false,
  width = 'constrained',
  header,
  moreItems = [],
  children,
}: MarketplaceDetailPageShellProps): JSX.Element {
  const slots = useDetailActionSlots();
  const contributedMore = useDetailMoreItemContributions();
  const unclaimedMore =
    slots.moreDeclared === 0 ? contributedMore.items : undefined;
  const menuName = privateTitle ? 'this page' : title;
  const menuRows = orderDetailMoreItems(moreItems, unclaimedMore ?? []);
  const fallbackMore =
    slots.moreDeclared === 0 && menuRows.length > 0 ? (
      <DetailMoreMenu
        name={menuName}
        items={menuRows}
        triggerTestId="plugins-entry-detail-more"
        menuTestId="plugins-entry-detail-menu"
        placement="bottom-right"
      />
    ) : undefined;
  const hasActions = Boolean(
    headerActions || share || fallbackMore || slots.declared > 0,
  );
  const shellBar = (
    <DetailActionBar
      more={fallbackMore}
      secondary={headerActions}
      share={share}
      slots={slots}
    />
  );
  const headerActionsHost = useDetailHeaderActionsHost(shellBar);
  const barClaimed = headerActionsHost.claimed && !header;
  const ownsTitle = contentOwnsTitle || barClaimed;
  const body = (
    <DetailActionSlotsProvider slots={slots}>
      <DetailMoreItemsContributionProvider
        contribute={contributedMore.contribute}
      >
        <DetailMoreItemsProvider items={contributedMore.items}>
          {header ? (
            children
          ) : (
            <DetailHeaderActionsProvider host={headerActionsHost.host}>
              {children}
            </DetailHeaderActionsProvider>
          )}
        </DetailMoreItemsProvider>
      </DetailMoreItemsContributionProvider>
    </DetailActionSlotsProvider>
  );
  const sectionClassName =
    width === 'fluid'
      ? 'flex min-h-0 w-full flex-col pt-8'
      : 'mx-auto flex min-h-0 w-full max-w-3xl flex-col pt-8';
  const titleText = privateTitle ? (
    <span className={REPLAY_MASK_CLASS}>{title}</span>
  ) : (
    title
  );
  if (header) {
    return (
      <section
        className={sectionClassName}
        data-testid="plugins-entry-detail"
        aria-labelledby="plugins-entry-detail-title"
      >
        <div className="flex flex-col gap-4 pb-6">
          {breadcrumbs !== undefined && (
            <div className="flex shrink-0 items-center">{breadcrumbs}</div>
          )}
          <DetailHeader
            dataTestId="plugins-entry-detail-header"
            title={titleText}
            titleId="plugins-entry-detail-title"
            description={header.description}
            meta={header.meta}
            actions={
              <>
                <DetailMoreMenu
                  name={menuName}
                  items={menuRows}
                  triggerTestId="plugins-entry-detail-more"
                  menuTestId="plugins-entry-detail-menu"
                />
                <DetailActionBar
                  secondary={headerActions}
                  share={share}
                  slots={slots}
                />
              </>
            }
          />
        </div>
        {body}
      </section>
    );
  }
  return (
    <section
      className={sectionClassName}
      data-testid="plugins-entry-detail"
      aria-labelledby={
        ownsTitle ? 'plugin-detail-title' : 'plugins-entry-detail-title'
      }
    >
      {ownsTitle ? (
        <span id="plugins-entry-detail-title" className="sr-only">
          {privateTitle ? (
            <span className={REPLAY_MASK_CLASS}>{title}</span>
          ) : (
            title
          )}
        </span>
      ) : (
        <Heading
          level={1}
          variant="page"
          id="plugins-entry-detail-title"
          className="sr-only"
        >
          {privateTitle ? (
            <span className={REPLAY_MASK_CLASS}>{title}</span>
          ) : (
            title
          )}
        </Heading>
      )}
      {(breadcrumbs !== undefined ||
        onNavigateBack ||
        (hasActions && !barClaimed)) && (
        <div className="flex shrink-0 items-center justify-between gap-2 pb-6">
          {breadcrumbs !== undefined ? (
            breadcrumbs
          ) : onNavigateBack ? (
            <Button
              type="button"
              variant="ghost"
              size="compact"
              onClick={onNavigateBack}
              data-testid="plugins-entry-detail-back"
            >
              <AppCatalogChevronLeftMediumIcon size="sm" aria-hidden />
              Back
            </Button>
          ) : (
            <span />
          )}
          {hasActions && !barClaimed && shellBar}
        </div>
      )}
      {body}
    </section>
  );
}
