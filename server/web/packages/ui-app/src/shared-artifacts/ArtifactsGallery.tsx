'use client';

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  SharedArtifactsClientError,
  type SharedArtifactsClient,
} from '@canopy/app-core';
import { useAnySharedArtifactList } from '@canopy/app-state/shared-artifacts';
import type { AnySharedArtifact } from '@canopy/protocol/canopy-core';
import {
  SHARED_ARTIFACT_KINDS,
  SHARED_ARTIFACT_LIVE_KIND,
  sharedArtifactSharePath,
  type SharedArtifactAnyKind,
} from '@canopy/protocol/shared-artifacts';
import {
  Button,
  CenteredLoadingSpinner,
  ConfirmDialog,
  EmptyState,
  EmptyStateRow,
  ErrorBanner,
  Notice,
  PageSearchControls,
  PageSearchField,
  PageSearchFilters,
  PageHeader,
  PageSearchRow,
  SearchEmptyState,
  SegmentedControl,
  Stack,
  TabBar,
  pageFilter,
} from '@canopy/ui-shared/components';
import {
  BulletListIcon,
  Copy,
  ExternalLink,
  PanelLayoutIcon,
  Pencil,
  RefreshCw,
  ShareIcon,
  StopIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type { ShareNotify } from '../sharing';
import type { WorkflowsRowMenuItem } from '../workflows/workflows-controls';
import { ArtifactTile } from './ArtifactTile';
import { useArtifactPosters } from './artifact-posters';
import {
  artifactsGalleryNarrowed,
  artifactsInTab,
  filterArtifacts,
  mergeArtifactLists,
  settledArtifacts,
  type ArtifactsGalleryItem,
  type ArtifactsGalleryLayout,
  type ArtifactsGalleryTab,
} from './artifacts-gallery-model';
import { SharedArtifactRenameDialog } from './SharedArtifactRenameDialog';
import { SharedArtifactShareDialog } from './SharedArtifactShareDialog';
import {
  LIVE_ARTIFACT_COPY,
  SHARED_ARTIFACT_COPY,
  SHARED_ARTIFACT_KIND_LABELS,
} from './shared-artifact-copy';
import {
  canManageSharedArtifact,
  canRenameSharedArtifact,
  newSharedArtifactIdempotencyKey,
} from './shared-artifact-view-model';
import {
  useSharedArtifactsHost,
  type SharedArtifactsHost,
} from './shared-artifacts-host';
import { useSharedArtifactUpdate } from './useSharedArtifactUpdate';

const MINE = { view: 'mine' } as const;
const SHARED_WITH_ME = { view: 'sharedWithMe' } as const;

export interface ArtifactsGalleryProps {
  readonly onStartChat?: () => void;
  readonly notify: ShareNotify;
  readonly headingInset?: 'page' | 'none';
}

export function ArtifactsGallery(props: ArtifactsGalleryProps): JSX.Element {
  const host = useSharedArtifactsHost();
  const client = host?.capabilities.view === true ? host.client : null;
  return (
    <Stack gap="group" data-testid="artifacts-gallery">
      {host === null || client === null ? (
        <>
          <PageHeader
            title={SHARED_ARTIFACT_COPY.pageTitle}
            description={SHARED_ARTIFACT_COPY.pageDescription}
            inset={props.headingInset}
          />
          <Notice data-testid="artifacts-gallery-unavailable">
            {SHARED_ARTIFACT_COPY.pageUnavailable}
          </Notice>
        </>
      ) : (
        <GalleryWithClient {...props} host={host} client={client} />
      )}
    </Stack>
  );
}

type Dialog =
  | { readonly kind: 'share'; readonly artifact: AnySharedArtifact }
  | { readonly kind: 'rename'; readonly artifact: AnySharedArtifact }
  | { readonly kind: 'stop'; readonly artifact: AnySharedArtifact };

function GalleryWithClient({
  host,
  client,
  notify,
  onStartChat,
  headingInset,
}: ArtifactsGalleryProps & {
  readonly host: SharedArtifactsHost;
  readonly client: SharedArtifactsClient;
}): JSX.Element {
  const posters = useArtifactPosters(client);
  const mine = useAnySharedArtifactList(client, MINE);
  const sharedWithMe = useAnySharedArtifactList(client, SHARED_WITH_ME);
  const [tab, setTab] = useState<ArtifactsGalleryTab>('all');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<SharedArtifactAnyKind | null>(null);
  const [layout, setLayout] = useState<ArtifactsGalleryLayout>('grid');
  const [replaced, setReplaced] = useState<
    ReadonlyMap<string, AnySharedArtifact>
  >(() => new Map());
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const stopKeyRef = useRef<string | null>(null);
  const now = Date.now();

  const items = useMemo((): readonly ArtifactsGalleryItem[] => {
    const current = (artifact: AnySharedArtifact): AnySharedArtifact =>
      replaced.get(artifact.id) ?? artifact;
    const keep = (artifact: AnySharedArtifact): boolean =>
      !removed.has(artifact.id);
    return mergeArtifactLists(
      mine.state.artifacts.filter(keep).map(current),
      sharedWithMe.state.artifacts.filter(keep).map(current),
    );
  }, [mine.state.artifacts, removed, replaced, sharedWithMe.state.artifacts]);

  const replace = useCallback((artifact: AnySharedArtifact): void => {
    setReplaced((current) => new Map(current).set(artifact.id, artifact));
  }, []);
  const remove = useCallback((artifactId: string): void => {
    setRemoved((current) => new Set(current).add(artifactId));
  }, []);
  const update = useSharedArtifactUpdate({
    client,
    notify,
    onUpdated: replace,
  });
  const retryMine = mine.retry;
  const retrySharedWithMe = sharedWithMe.retry;
  const reload = useCallback((): void => {
    setReplaced(new Map());
    setRemoved(new Set());
    retryMine();
    retrySharedWithMe();
  }, [retryMine, retrySharedWithMe]);

  const closeDialog = (): void => {
    if (busy) return;
    setDialog(null);
    setDialogError(null);
    stopKeyRef.current = null;
  };

  const copyLink = (artifact: AnySharedArtifact): void => {
    void host
      .copyText(host.absoluteUrl(sharedArtifactSharePath(artifact.id)))
      .then((copied) => {
        notify(
          copied
            ? {
                tone: 'success',
                message: SHARED_ARTIFACT_COPY.linkCopied,
              }
            : {
                tone: 'warning',
                message: SHARED_ARTIFACT_COPY.linkCopyFailed,
              },
        );
      });
  };

  const stopSharing = async (artifact: AnySharedArtifact): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setDialogError(null);
    stopKeyRef.current ??= newSharedArtifactIdempotencyKey();
    try {
      await client.unshare({
        artifactId: artifact.id,
        idempotencyKey: stopKeyRef.current,
      });
      stopKeyRef.current = null;
      remove(artifact.id);
      setDialog(null);
      notify({
        tone: 'success',
        message: SHARED_ARTIFACT_COPY.stopSharingToast,
      });
    } catch (error) {
      if (
        error instanceof SharedArtifactsClientError &&
        error.kind === 'not_found'
      ) {
        stopKeyRef.current = null;
        remove(artifact.id);
        setDialog(null);
        return;
      }
      setDialogError(SHARED_ARTIFACT_COPY.stopSharingFailed);
    } finally {
      setBusy(false);
    }
  };

  const menuItems = (item: ArtifactsGalleryItem): WorkflowsRowMenuItem[] => {
    const { artifact } = item;
    const rows: WorkflowsRowMenuItem[] = [
      {
        id: 'open',
        label: SHARED_ARTIFACT_COPY.galleryOpen,
        icon: <ExternalLink size="sm" aria-hidden="true" />,
        group: 'open',
        onSelect: (): void => host.openArtifact(artifact.id),
      },
      {
        id: 'copy-link',
        label: SHARED_ARTIFACT_COPY.galleryCopyLink,
        icon: <Copy size="sm" aria-hidden="true" />,
        group: 'open',
        onSelect: (): void => copyLink(artifact),
      },
    ];
    const active = artifact.takedown === null;
    const renameRows: WorkflowsRowMenuItem[] = canRenameSharedArtifact(
      host,
      artifact,
    )
      ? [
          {
            id: 'rename',
            label: SHARED_ARTIFACT_COPY.menuRename,
            icon: <Pencil size="sm" aria-hidden="true" />,
            group: 'manage',
            disabled: update.isUpdating(artifact.id),
            onSelect: (): void => setDialog({ kind: 'rename', artifact }),
          },
        ]
      : [];
    if (!item.yours) return [...rows, ...renameRows];
    if (active && host.share !== undefined && canManageSharedArtifact(artifact))
      rows.push({
        id: 'share',
        label: SHARED_ARTIFACT_COPY.galleryShare,
        icon: <ShareIcon size="sm" aria-hidden="true" />,
        group: 'manage',
        onSelect: (): void => setDialog({ kind: 'share', artifact }),
      });
    rows.push(...renameRows);
    if (
      active &&
      artifact.kind !== 'live' &&
      artifact.permissions.canEdit &&
      update.available
    )
      rows.push({
        id: 'update',
        label: SHARED_ARTIFACT_COPY.galleryUpdateFromSource,
        icon: <RefreshCw size="sm" aria-hidden="true" />,
        group: 'manage',
        onSelect: (): void => update.update(artifact),
      });
    if (artifact.permissions.canUnshare)
      rows.push({
        id: 'stop-sharing',
        label: SHARED_ARTIFACT_COPY.galleryStopSharing,
        icon: <StopIcon size="sm" aria-hidden="true" />,
        destructive: true,
        onSelect: (): void => {
          setDialogError(null);
          setDialog({ kind: 'stop', artifact });
        },
      });
    return rows;
  };

  const lists =
    tab === 'yours'
      ? [mine]
      : tab === 'sharedWithYou'
        ? [sharedWithMe]
        : [mine, sharedWithMe];
  const anyReady = lists.some((list) => list.state.status === 'ready');
  const stillLoading = lists.some((list) => list.state.status === 'loading');
  const failedLists = lists.filter((list) => list.state.status === 'failed');
  const hasMore = lists.some((list) => list.state.nextCursor !== null);
  const loadingMore = lists.some((list) => list.state.loadingMore);
  const loadMoreFailed = lists.some(
    (list) => list.state.loadMoreFailure !== null,
  );
  const settled = settledArtifacts(
    items,
    lists.map((list) => ({
      artifacts: list.state.artifacts,
      hasMore: list.state.nextCursor !== null,
    })),
  );
  const tabItems = artifactsInTab(settled, tab);
  const shown = filterArtifacts(settled, { tab, query, kind });
  const narrowed = artifactsGalleryNarrowed({ query, kind });
  const nothingShared =
    [mine, sharedWithMe].every((list) => list.state.status === 'ready') &&
    items.length === 0 &&
    !narrowed &&
    [mine, sharedWithMe].every((list) => list.state.nextCursor === null);
  const clearFilters = (): void => {
    setQuery('');
    setKind(null);
  };

  const retryFailed = (): void => {
    for (const list of failedLists) list.retry();
  };

  let body: ReactNode;
  if (stillLoading && (!anyReady || tabItems.length === 0)) {
    body = (
      <div className="flex min-h-24" data-testid="artifacts-gallery-loading">
        <CenteredLoadingSpinner spacing="section" />
      </div>
    );
  } else if (failedLists.length > 0 && tabItems.length === 0) {
    body = (
      <ErrorBanner
        className=""
        errorSource="shared-artifact-list"
        blockMessageFromReplay={false}
        error={SHARED_ARTIFACT_COPY.listFailed}
        onRetry={anyReady ? retryFailed : reload}
        testId="artifacts-gallery-error"
      />
    );
  } else if (tabItems.length === 0 && !hasMore) {
    body = (
      <GalleryEmptyState
        tab={tab}
        canCreate={host.capabilities.create}
        {...(onStartChat === undefined ? {} : { onStartChat })}
      />
    );
  } else if (shown.length === 0 && narrowed && !hasMore) {
    body = (
      <SearchEmptyState
        testId="artifacts-gallery-no-matches"
        title={
          query.trim() === ''
            ? SHARED_ARTIFACT_COPY.galleryNoMatchesFilter
            : SHARED_ARTIFACT_COPY.galleryNoMatchesQuery
        }
        actionLabel={SHARED_ARTIFACT_COPY.galleryClearFilters}
        onAction={clearFilters}
        actionTestId="artifacts-gallery-clear-filters"
      />
    );
  } else {
    body = (
      <Stack gap="item">
        {failedLists.length > 0 && (
          <ErrorBanner
            className=""
            errorSource="shared-artifact-list-partial"
            blockMessageFromReplay={false}
            error={SHARED_ARTIFACT_COPY.galleryPartialFailure}
            onRetry={retryFailed}
            testId="artifacts-gallery-partial-error"
          />
        )}
        {shown.length === 0 && narrowed && (
          <EmptyStateRow
            testId="artifacts-gallery-no-matches-loaded"
            title={SHARED_ARTIFACT_COPY.galleryNoMatchesLoaded}
          />
        )}
        <div
          className={
            layout === 'grid'
              ? 'grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-3'
              : 'flex flex-col gap-1.5'
          }
          data-testid="artifacts-gallery-items"
          data-layout={layout}
        >
          {shown.map((item) => (
            <ArtifactTile
              key={item.artifact.id}
              item={item}
              layout={layout}
              now={now}
              onOpen={(): void => host.openArtifact(item.artifact.id)}
              menuItems={menuItems(item)}
              updating={update.isUpdating(item.artifact.id)}
              posters={posters}
            />
          ))}
        </div>
        {loadMoreFailed && (
          <ErrorBanner
            className=""
            errorSource="shared-artifact-list-more"
            blockMessageFromReplay={false}
            error={SHARED_ARTIFACT_COPY.listLoadMoreFailed}
          />
        )}
        {hasMore && (
          <Button
            type="button"
            variant="secondary"
            size="compact"
            className="self-start"
            loading={loadingMore}
            onClick={(): void => {
              for (const list of lists) list.loadMore();
            }}
            data-testid="artifacts-gallery-load-more"
          >
            {SHARED_ARTIFACT_COPY.listLoadMore}
          </Button>
        )}
      </Stack>
    );
  }

  const kindOptions: { value: SharedArtifactAnyKind; label: string }[] =
    SHARED_ARTIFACT_KINDS.map((value) => ({
      value,
      label: SHARED_ARTIFACT_KIND_LABELS[value],
    }));
  if (items.some((item) => item.artifact.kind === 'live'))
    kindOptions.push({
      value: SHARED_ARTIFACT_LIVE_KIND,
      label: LIVE_ARTIFACT_COPY.kindLabel,
    });
  const kindFilter = pageFilter<SharedArtifactAnyKind>({
    key: 'kind',
    title: SHARED_ARTIFACT_COPY.galleryKindFilterTitle,
    anyLabel: SHARED_ARTIFACT_COPY.galleryKindFilterAny,
    options: kindOptions,
    selected: kind === null ? [] : [kind],
    onToggle: (value): void => setKind(kind === value ? null : value),
    onClear: (): void => setKind(null),
    testId: 'artifacts-gallery-filter-kind',
  });

  return (
    <>
      <PageHeader
        title={SHARED_ARTIFACT_COPY.pageTitle}
        description={SHARED_ARTIFACT_COPY.pageDescription}
        inset={headingInset}
        actions={
          <SegmentedControl<ArtifactsGalleryLayout>
            label={SHARED_ARTIFACT_COPY.galleryLayoutLabel}
            value={layout}
            onChange={setLayout}
            width="content"
            dataTestId="artifacts-gallery-layout"
            options={[
              {
                value: 'grid',
                label: SHARED_ARTIFACT_COPY.galleryLayoutGrid,
                icon: <PanelLayoutIcon size="sm" aria-hidden="true" />,
                tooltip: SHARED_ARTIFACT_COPY.galleryLayoutGrid,
                dataTestId: 'artifacts-gallery-layout-grid',
              },
              {
                value: 'list',
                label: SHARED_ARTIFACT_COPY.galleryLayoutList,
                icon: <BulletListIcon size="sm" aria-hidden="true" />,
                tooltip: SHARED_ARTIFACT_COPY.galleryLayoutList,
                dataTestId: 'artifacts-gallery-layout-list',
              },
            ]}
          />
        }
        tabs={
          <TabBar<ArtifactsGalleryTab>
            label={SHARED_ARTIFACT_COPY.listLabel}
            value={tab}
            onChange={(next): void => setTab(next)}
            dataTestId="artifacts-gallery-tabs"
            items={[
              {
                id: 'all',
                label: SHARED_ARTIFACT_COPY.galleryTabAll,
                dataTestId: 'artifacts-gallery-tab-all',
              },
              {
                id: 'yours',
                label: SHARED_ARTIFACT_COPY.galleryTabYours,
                dataTestId: 'artifacts-gallery-tab-yours',
              },
              {
                id: 'sharedWithYou',
                label: SHARED_ARTIFACT_COPY.galleryTabSharedWithYou,
                dataTestId: 'artifacts-gallery-tab-shared-with-you',
              },
            ]}
          />
        }
      />
      {!nothingShared && (
        <PageSearchRow>
          <PageSearchField
            value={query}
            onValueChange={setQuery}
            placeholder={SHARED_ARTIFACT_COPY.gallerySearchPlaceholder}
            aria-label={SHARED_ARTIFACT_COPY.gallerySearchPlaceholder}
            data-testid="artifacts-gallery-search"
            clearTestId="artifacts-gallery-search-clear"
            fieldTestId="artifacts-gallery-search-field"
            count={
              query.trim() === ''
                ? undefined
                : SHARED_ARTIFACT_COPY.galleryResultCount(
                    shown.length,
                    tabItems.length,
                  )
            }
          />
          <PageSearchControls>
            <PageSearchFilters
              filters={[kindFilter]}
              onClearAll={(): void => setKind(null)}
              testId="artifacts-gallery-filter"
            />
          </PageSearchControls>
        </PageSearchRow>
      )}
      {body}
      {dialog?.kind === 'share' && host.share !== undefined && (
        <SharedArtifactShareDialog
          subject={{ artifact: dialog.artifact }}
          client={client}
          share={host.share}
          absoluteUrl={host.absoluteUrl}
          copyText={host.copyText}
          onArtifact={replace}
          onReload={reload}
          onUnshared={(): void => remove(dialog.artifact.id)}
          onClose={(): void => setDialog(null)}
        />
      )}
      {dialog?.kind === 'rename' && (
        <SharedArtifactRenameDialog
          client={client}
          artifact={dialog.artifact}
          onRenamed={replace}
          onClose={(): void => setDialog(null)}
        />
      )}
      {dialog?.kind === 'stop' && (
        <ConfirmDialog
          title={SHARED_ARTIFACT_COPY.stopSharingTitle}
          message={SHARED_ARTIFACT_COPY.stopSharingBody}
          confirmLabel={SHARED_ARTIFACT_COPY.galleryStopSharingConfirm}
          busyLabel={SHARED_ARTIFACT_COPY.stopSharingBusy}
          busy={busy}
          destructive
          errorMessage={dialogError}
          errorSource="shared-artifact-stop-sharing"
          onConfirm={(): void => {
            void stopSharing(dialog.artifact);
          }}
          onCancel={closeDialog}
          dataTestId="artifacts-gallery-stop-sharing-confirm"
          confirmTestId="artifacts-gallery-stop-sharing-confirm-action"
        />
      )}
      {update.confirmation}
    </>
  );
}

function GalleryEmptyState({
  tab,
  canCreate,
  onStartChat,
}: {
  readonly tab: ArtifactsGalleryTab;
  readonly canCreate: boolean;
  readonly onStartChat?: () => void;
}): JSX.Element {
  if (tab === 'sharedWithYou')
    return (
      <EmptyState
        testId="artifacts-gallery-empty"
        title={SHARED_ARTIFACT_COPY.galleryEmptySharedWithYouTitle}
        subtitle={SHARED_ARTIFACT_COPY.galleryEmptySharedWithYouBody}
      />
    );
  return (
    <EmptyState
      testId="artifacts-gallery-empty"
      title={
        tab === 'yours'
          ? SHARED_ARTIFACT_COPY.galleryEmptyYoursTitle
          : SHARED_ARTIFACT_COPY.galleryEmptyTitle
      }
      subtitle={
        canCreate
          ? SHARED_ARTIFACT_COPY.galleryEmptyBody
          : SHARED_ARTIFACT_COPY.galleryEmptyBodyCreateElsewhere
      }
      {...(onStartChat === undefined || !canCreate
        ? {}
        : {
            action: (
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={onStartChat}
                data-testid="artifacts-gallery-start-chat"
              >
                {SHARED_ARTIFACT_COPY.galleryEmptyAction}
              </Button>
            ),
          })}
    />
  );
}
