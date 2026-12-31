'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { useSearchParams } from 'next/navigation';
import {
  archivedMoreWorktreeItem,
  formatMoreWorktreeDate,
  useHiddenMoreWorktreeItems,
  useSidebarMoreWorkspace,
} from '@canopy/ui-app';
import {
  Surface,
  ARCHIVED_LIST_CONTAINER_CLASS_NAME,
  Button,
  MoreWorktreesPage,
  type MoreWorktreeItem,
  ArchivedStateFilterDropdown,
  ConfirmDialog,
  CopyDetailsButton,
  Count,
  DelayedLoadingPlaceholder,
  EmptyTrashDialog,
  HeaderActionButton,
  Notice,
  NoticeButton,
  ErrorBanner,
  OverlayScrollArea,
  PageColumn,
  PageHeader,
  PageSearchField,
  PageSearchRow,
  Skeleton,
  Stack,
} from '@canopy/ui-shared/components';
import { TrashPermanentlyIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  getArchivedContainerStateLabel,
  matchesArchivedQuery,
  type ArchivedContainerState,
} from '@canopy/ui-shared/lib';
import type {
  CloudLifecycleState,
  RetainedItem,
  RetainedWorktreeItem,
} from '@/lib/cloud/cloud-lifecycle-service';
import {
  CLOUD_WORKTREE_STATES,
  isCloudWorktreeErrorCode,
  readCloudWorktreeErrorDetails,
} from '@/lib/cloud/cloud-worktree-contracts';
import { CLOUD_WORKTREE_ERROR_COPY } from '@/lib/cloud/cloud-worktree-errors';
import { CLOUD_WORKTREE_ARCHIVE_CANCEL_REQUIRED_MESSAGE } from '../cloud-worktree-presentation';
import { closeCloudArchived } from './cloud-archived-nav-link';
import {
  cloudExternalIdOf,
  cloudWorkspaceLocalId,
  retainedTaskTitle,
} from '@/lib/cloud-client/cloud-snapshot';
import {
  CloudArchivedRow,
  type CloudArchivedRowItem,
} from './cloud-archived-row';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { CloudRequestError } from '../cloud-request-error';
import {
  changeArchivedOverWebCore,
  listArchivedOverWebCore,
  type WebCoreArchiveRef,
} from './web-core-archive';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

type Item = RetainedItem & { readonly archive?: WebCoreArchiveRef } & (
    | { readonly kind: 'chat' | 'workspace' }
    | {
        readonly kind: 'worktree';
        readonly lifecycleRevision: number;
        readonly checkpointUnavailable: boolean;
      }
  );
type ItemKind = Item['kind'];
type Confirmation =
  | { kind: 'purge'; item: Item }
  | { kind: 'empty-trash'; items: readonly Item[]; workspaceId: string | null };
export interface CloudArchivedPageProps {
  readonly initialWorkspaceExternalId?: string;
  readonly onBack?: () => void;
  readonly retainedCount?: number;
  readonly onTerminalHistoryDelete?: (
    items: readonly { kind: ItemKind; externalId: string }[],
  ) => Promise<void>;
  readonly webCore?: WebCoreConnection | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isRetainedItem(value: unknown): value is RetainedItem {
  return (
    isRecord(value) &&
    typeof value.externalId === 'string' &&
    value.externalId.length > 0 &&
    typeof value.title === 'string' &&
    typeof value.workspaceExternalId === 'string' &&
    typeof value.workspaceName === 'string' &&
    (value.state === 'archived' || value.state === 'deleted') &&
    typeof value.archivedAtMs === 'number' &&
    Number.isFinite(value.archivedAtMs) &&
    (value.expiresAtMs === null ||
      (typeof value.expiresAtMs === 'number' &&
        Number.isFinite(value.expiresAtMs))) &&
    (value.state === 'archived'
      ? value.expiresAtMs === null
      : value.expiresAtMs !== null)
  );
}
function isRetainedWorktreeItem(value: unknown): value is RetainedWorktreeItem {
  return (
    isRetainedItem(value) &&
    isRecord(value) &&
    typeof value.lifecycleRevision === 'number' &&
    Number.isSafeInteger(value.lifecycleRevision) &&
    CLOUD_WORKTREE_STATES.some((state) => state === value.worktreeState) &&
    typeof value.checkpointUnavailable === 'boolean'
  );
}
function readItems(value: unknown): readonly RetainedItem[] {
  if (!Array.isArray(value))
    throw new Error("Couldn't load archived and deleted items.");
  const items: readonly unknown[] = value;
  if (!items.every(isRetainedItem))
    throw new Error("Couldn't load archived and deleted items.");
  return items;
}
function readWorktreeItems(value: unknown): readonly RetainedWorktreeItem[] {
  if (value === undefined) return [];
  if (!Array.isArray(value))
    throw new Error("Couldn't load archived and deleted items.");
  const items: readonly unknown[] = value;
  if (!items.every(isRetainedWorktreeItem))
    throw new Error("Couldn't load archived and deleted items.");
  return items;
}
const UPDATE_FAILED = "Couldn't update archived and deleted items.";
interface PageFailure {
  readonly message: string;
  readonly details?: string;
}
class ArchivedRequestError extends Error {
  constructor(readonly body: unknown) {
    super(errorMessage(body).message);
  }
}
function errorMessage(
  body: unknown,
  fallback: string = UPDATE_FAILED,
): PageFailure {
  if (!isRecord(body)) return { message: fallback };
  if (typeof body.error === 'string')
    return { message: fallback, details: body.error };
  if (!isRecord(body.error)) return { message: fallback };
  if (
    body.error.code === 'cloud-worktree-archiving' &&
    readCloudWorktreeErrorDetails(body.error.details)?.reason ===
      'archive-cancel-required'
  )
    return { message: CLOUD_WORKTREE_ARCHIVE_CANCEL_REQUIRED_MESSAGE };
  if (isCloudWorktreeErrorCode(body.error.code))
    return { message: CLOUD_WORKTREE_ERROR_COPY[body.error.code] };
  return typeof body.error.message === 'string'
    ? { message: fallback, details: body.error.message }
    : { message: fallback };
}
const refusalMessage = (
  error: unknown,
  fallback: string,
  worktree = false,
): PageFailure =>
  error instanceof CloudRequestError
    ? !worktree && error.code === 'cloud-worktree-changed'
      ? { message: error.message }
      : errorMessage(
          {
            error: {
              code: error.code,
              message: error.message,
              details: error.details,
            },
          },
          fallback,
        )
    : error instanceof ArchivedRequestError
      ? errorMessage(error.body, fallback)
      : error instanceof Error
        ? { message: fallback, details: error.message }
        : { message: fallback };
async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetchBackendUrl(url, {
    cache: 'no-store',
    ...init,
  });
  const body: unknown = await response.json();
  if (!response.ok) throw new ArchivedRequestError(body);
  return body;
}
const LIFECYCLE_COLLECTION: Readonly<Record<ItemKind, string>> = {
  chat: 'chats',
  workspace: 'workspaces',
  worktree: 'worktrees',
};
const CHECKPOINT_UNAVAILABLE_NOTE =
  'Setup was cancelled, so nothing was saved.';
const WEB_CORE_OFFLINE =
  "Can't reach the server. Archived and deleted items can be changed again once it reconnects.";
const RESTORE_PROJECT_FIRST = 'Restore the project first';
function lifecycleRequestBody(item: Item, state: CloudLifecycleState): string {
  return JSON.stringify(
    item.kind === 'worktree'
      ? { state, expectedRevision: item.lifecycleRevision }
      : { state },
  );
}
async function listArchivedOverRoute(): Promise<readonly Item[]> {
  const body = await fetchJson('/cloud/retained');
  if (!isRecord(body))
    throw new Error("Couldn't load archived and deleted items.");
  return [
    ...readItems(body.workspaces).map((item): Item => ({
      ...item,
      kind: 'workspace',
    })),
    ...readItems(body.chats).map((item): Item => ({
      ...item,
      title: retainedTaskTitle(item.title),
      kind: 'chat',
    })),
    ...readWorktreeItems(body.worktrees).map((item): Item => ({
      ...item,
      kind: 'worktree',
    })),
  ];
}
async function purgeOverWebCore(
  connection: WebCoreConnection,
  items: readonly Item[],
  purged: Item[],
): Promise<void> {
  for (const item of items) {
    if (!item.archive) continue;
    try {
      await changeArchivedOverWebCore(connection, item.archive, 'purged');
      purged.push(item);
    } catch (error: unknown) {
      if (!(error instanceof CloudRequestError)) throw error;
      if (error.status === 404) purged.push(item);
      else if (error.status !== 409) throw error;
    }
  }
}
function purgeMessage(item: Item): string {
  switch (item.kind) {
    case 'workspace':
      return `This permanently removes ${item.title}, its chats and retained history and cannot be undone.`;
    case 'worktree':
      return `This permanently removes ${item.title}, its chats and retained history and cannot be undone. Pushed branches and saved checkpoints may stay on GitHub.`;
    default:
      return `This permanently removes ${item.title}, its tabs and retained history and cannot be undone.`;
  }
}
function stateNoteOf(item: Item): string | undefined {
  return item.kind === 'worktree' && item.checkpointUnavailable
    ? CHECKPOINT_UNAVAILABLE_NOTE
    : undefined;
}
const itemKey = (item: Item): string => `${item.kind}:${item.externalId}`;

const noop = (): void => undefined;

const SAMPLE_ROWS: readonly CloudArchivedRowItem[] = [
  'Fix the flaky checkout test',
  'Draft the release notes',
  'Triage new issues',
].map((title, index): CloudArchivedRowItem => ({
  externalId: `sample-${index}`,
  title,
  state: 'archived',
  archivedAtMs: Date.UTC(2026, 0, 1),
  expiresAtMs: null,
}));

function CloudArchivedRowsSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading archived and deleted items"
      testId="cloud-archived-loading"
    >
      <div className="flex flex-col gap-0.5">
        {SAMPLE_ROWS.map((item) => (
          <CloudArchivedRow
            key={item.externalId}
            item={item}
            busy={false}
            restoreBlocked={false}
            restoreBlockedReason={RESTORE_PROJECT_FIRST}
            onRestore={noop}
            onToggleState={noop}
            onDeletePermanently={noop}
            sampleDate="Jan 1, 2026"
          />
        ))}
      </div>
    </Skeleton>
  );
}

export function CloudArchivedPage({
  onTerminalHistoryDelete,
  initialWorkspaceExternalId,
  onBack,
  webCore,
  retainedCount,
}: CloudArchivedPageProps): JSX.Element {
  const params = useSearchParams();
  const workspaceFilter =
    params === null
      ? (initialWorkspaceExternalId ?? null)
      : params.get('workspace');
  const [items, setItems] = useState<readonly Item[] | null>(null);
  const [hiddenStates, setHiddenStates] = useState<ArchivedContainerState[]>(
    [],
  );
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLowerCase();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [error, setError] = useState<PageFailure | null>(null);
  const [mutationError, setMutationError] = useState<PageFailure | null>(null);
  const changeConfirmation = (next: Confirmation | null): void => {
    setMutationError(null);
    setConfirm(next);
  };
  const pageError =
    error ?? (confirm?.kind === 'empty-trash' ? null : mutationError);
  const [historyCleanupFailures, setHistoryCleanupFailures] = useState<
    readonly Item[]
  >([]);
  const [historyCleanupBusy, setHistoryCleanupBusy] = useState(false);
  const cleanupTerminalHistory = async (
    targets: readonly Item[],
  ): Promise<void> => {
    const keys = new Set(targets.map(itemKey));
    try {
      await onTerminalHistoryDelete?.(targets);
      setHistoryCleanupFailures((current) =>
        current.filter((item) => !keys.has(itemKey(item))),
      );
    } catch {
      setHistoryCleanupFailures((current) => [
        ...current.filter((item) => !keys.has(itemKey(item))),
        ...targets,
      ]);
    }
  };
  const retryHistoryCleanup = async (): Promise<void> => {
    if (historyCleanupBusy) return;
    setHistoryCleanupBusy(true);
    try {
      await cleanupTerminalHistory(historyCleanupFailures);
    } finally {
      setHistoryCleanupBusy(false);
    }
  };
  const loadSequence = useRef(0);
  const subscribeWebCore = useCallback(
    (listener: () => void): (() => void) =>
      webCore ? webCore.subscribe(listener) : () => undefined,
    [webCore],
  );
  const onlineGeneration = useSyncExternalStore(
    subscribeWebCore,
    () => {
      const snapshot = webCore?.getSnapshot();
      return snapshot?.state === 'online' ? snapshot.generation : null;
    },
    () => null,
  );
  const webCoreOffline = useSyncExternalStore(
    subscribeWebCore,
    () => {
      const state = webCore?.getSnapshot().state;
      return state === 'offline' || state === 'closed';
    },
    () => false,
  );
  const load = useCallback(async (): Promise<void> => {
    if (webCore !== undefined && onlineGeneration === null) return;
    const sequence = ++loadSequence.current;
    const next = webCore
      ? await listArchivedOverWebCore(webCore)
      : await listArchivedOverRoute();
    if (sequence === loadSequence.current) setItems(next);
  }, [webCore, onlineGeneration]);
  useEffect(() => {
    let active = true;
    void load().catch((error: unknown) => {
      if (active)
        setError(
          refusalMessage(error, "Couldn't load archived and deleted items."),
        );
    });
    return () => {
      active = false;
      loadSequence.current += 1;
    };
  }, [load]);
  const scopedItems = (items ?? []).filter(
    (item) =>
      workspaceFilter === null || item.workspaceExternalId === workspaceFilter,
  );
  const deletedItems = scopedItems.filter((item) => item.state === 'deleted');
  const visibleItems = scopedItems.filter(
    (item) =>
      !hiddenStates.includes(item.state) &&
      matchesArchivedQuery(
        normalizedQuery,
        item.title,
        item.workspaceName,
        getArchivedContainerStateLabel(item.state),
      ),
  );
  const workspaceName =
    items?.find((item) => item.workspaceExternalId === workspaceFilter)
      ?.workspaceName ?? 'project';
  const totalCount = scopedItems.length;
  const rowsByWorkspace = new Map<string, Item[]>();
  for (const item of visibleItems) {
    const rows = rowsByWorkspace.get(item.workspaceExternalId);
    if (rows) rows.push(item);
    else rowsByWorkspace.set(item.workspaceExternalId, [item]);
  }
  const retainedWorkspaceIds = new Set(
    items?.flatMap((item) =>
      item.kind === 'workspace' ? [item.externalId] : [],
    ),
  );
  const isPending = (item: Item): boolean =>
    webCoreOffline ||
    pending.has(itemKey(item)) ||
    pending.has(`workspace:${item.workspaceExternalId}`);
  const mutate = async (
    targets: readonly Item[],
    operation: () => Promise<unknown>,
  ): Promise<void> => {
    const keys = targets.map(itemKey);
    if (targets.some(isPending)) return;
    setPending((current) => new Set([...current, ...keys]));
    setError(null);
    setMutationError(null);
    try {
      await operation();
      changeConfirmation(null);
      window.dispatchEvent(new Event('cloud:retained-changed'));
      await load().catch((error: unknown) =>
        setError(
          refusalMessage(error, "Couldn't load archived and deleted items."),
        ),
      );
    } catch (error: unknown) {
      setMutationError(
        refusalMessage(
          error,
          UPDATE_FAILED,
          targets.every((item) => item.kind === 'worktree'),
        ),
      );
    } finally {
      setPending(
        (current) => new Set([...current].filter((key) => !keys.includes(key))),
      );
    }
  };
  const transition = (item: Item, state: CloudLifecycleState): Promise<void> =>
    mutate([item], async () => {
      if (webCore && item.archive)
        await changeArchivedOverWebCore(webCore, item.archive, state);
      else
        await fetchJson(
          `/cloud/${LIFECYCLE_COLLECTION[item.kind]}/${encodeURIComponent(item.externalId)}/lifecycle`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: lifecycleRequestBody(item, state),
          },
        );
      if (state === 'deleted' || state === 'purged')
        await cleanupTerminalHistory([item]);
    });
  const confirmBusy =
    confirm?.kind === 'purge'
      ? isPending(confirm.item)
      : (confirm?.items.some(isPending) ?? false);
  const retry = (): void => {
    setError(null);
    setMutationError(null);
    void load().catch((error: unknown) =>
      setError(
        refusalMessage(error, "Couldn't load archived and deleted items."),
      ),
    );
  };
  const scopedLocalId =
    workspaceFilter === null ? '' : cloudWorkspaceLocalId(workspaceFilter);
  const sidebarWorkspace = useSidebarMoreWorkspace(scopedLocalId);
  const hiddenItems = useHiddenMoreWorktreeItems(scopedLocalId, {
    onBeforeOpen: closeCloudArchived,
    testIdPrefix: 'cloud-more',
  });
  const hiddenIdsKey = hiddenItems.map((item) => item.id).join('\n');
  const previousHiddenIds = useRef(hiddenIdsKey);
  const latestItems = useRef(items);
  useEffect(() => {
    latestItems.current = items;
  }, [items]);
  useEffect(() => {
    const before = previousHiddenIds.current;
    previousHiddenIds.current = hiddenIdsKey;
    if (before === '') return undefined;
    const now = new Set(hiddenIdsKey.split('\n'));
    const left = before
      .split('\n')
      .filter((id) => !now.has(id))
      .map(cloudExternalIdOf);
    if (left.length === 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const reload = (): void => {
      const listed = new Set(
        (latestItems.current ?? []).map((item) => item.externalId),
      );
      if (attempt > 0 && left.every((id) => listed.has(id))) return;
      if (attempt >= 5) return;
      attempt += 1;
      void load().catch((error: unknown) =>
        setError(
          refusalMessage(error, "Couldn't load archived and deleted items."),
        ),
      );
      timer = setTimeout(reload, 1500 * attempt);
    };
    reload();
    return (): void => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [hiddenIdsKey, load]);
  const previousRetainedCount = useRef(retainedCount);
  useEffect(() => {
    const before = previousRetainedCount.current;
    previousRetainedCount.current = retainedCount;
    if (before === undefined || before === retainedCount) return;
    void load().catch((error: unknown) =>
      setError(
        refusalMessage(error, "Couldn't load archived and deleted items."),
      ),
    );
  }, [retainedCount, load]);
  const pageNoticeRecording =
    confirm?.kind === 'purge' && !webCoreOffline && error === null
      ? { errorRecordingDisabled: true as const }
      : {
          errorSource:
            webCoreOffline || error
              ? 'cloud-archive-list'
              : 'cloud-archive-mutation',
        };
  const notices = (
    <>
      {historyCleanupFailures.length > 0 && (
        <Notice
          errorSource="cloud-archive-clear-terminal-history"
          intent="destructive"
          actions={
            <NoticeButton
              disabled={historyCleanupBusy}
              onClick={() => void retryHistoryCleanup()}
            >
              Try again
            </NoticeButton>
          }
        >
          Couldn&apos;t clear terminal history on this device. Deleted items
          were updated.
        </Notice>
      )}
      {(webCoreOffline || pageError) && (
        <Notice
          {...pageNoticeRecording}
          intent="destructive"
          data-testid={webCoreOffline ? 'cloud-archived-offline' : undefined}
          actions={
            webCoreOffline ? undefined : (
              <>
                {pageError?.details === undefined ? null : (
                  <CopyDetailsButton details={pageError.details} />
                )}
                <NoticeButton onClick={retry}>Try again</NoticeButton>
              </>
            )
          }
        >
          {webCoreOffline ? WEB_CORE_OFFLINE : pageError?.message}
        </Notice>
      )}
    </>
  );
  const moreItems: readonly MoreWorktreeItem[] | null =
    items === null && hiddenItems.length === 0 && error === null
      ? null
      : [
          ...hiddenItems,
          // eslint-disable-next-line react-hooks/refs
          ...scopedItems.map((item) => ({
            ...archivedMoreWorktreeItem({
              id: itemKey(item),
              state: item.state,
              title: item.title,
              date: formatMoreWorktreeDate(item.archivedAtMs),
              expiresAt: item.expiresAtMs,
              busy: isPending(item),
              ...(item.kind !== 'workspace' &&
              retainedWorkspaceIds.has(item.workspaceExternalId)
                ? { restoreBlockedReason: RESTORE_PROJECT_FIRST }
                : {}),
              ...(stateNoteOf(item) === undefined
                ? {}
                : { note: stateNoteOf(item) }),
              onRestore: () => void transition(item, 'active'),
              onToggleState: () =>
                void transition(
                  item,
                  item.state === 'archived' ? 'deleted' : 'archived',
                ),
              onDeletePermanently: () =>
                changeConfirmation({ kind: 'purge', item }),
              testIdPrefix: 'cloud-more',
            }),
            testId: `cloud-archived-row-${item.externalId}`,
          })),
        ];
  return (
    <>
      {workspaceFilter !== null ? (
        <section
          aria-label="More"
          data-testid="cloud-archived-page"
          className="flex h-full min-h-0 w-full flex-col"
        >
          <MoreWorktreesPage
            key={workspaceFilter}
            projectName={sidebarWorkspace?.name ?? workspaceName}
            {...(sidebarWorkspace === undefined
              ? {}
              : { unitLabelPlural: sidebarWorkspace.unitLabelPlural })}
            items={moreItems}
            {...(error !== null || webCoreOffline
              ? { emptyMessage: 'Nothing hidden here.' }
              : {})}
            notices={notices}
            {...(deletedItems.length > 0
              ? {
                  actions: (
                    <Button
                      variant="ghost-destructive"
                      size="compact"
                      data-testid="cloud-archived-empty-trash"
                      disabled={deletedItems.some(isPending)}
                      onClick={() =>
                        changeConfirmation({
                          kind: 'empty-trash',
                          items: deletedItems,
                          workspaceId: workspaceFilter,
                        })
                      }
                    >
                      Empty trash
                    </Button>
                  ),
                }
              : {})}
            testIdPrefix="cloud-more"
          />
        </section>
      ) : (
        <Surface
          as="section"
          variant="pane"
          extent="parent"
          aria-label="Archived and deleted"
          data-testid="cloud-archived-page"
          className="flex min-h-0 w-full flex-col"
        >
          <OverlayScrollArea className="min-h-0 flex-1">
            <PageColumn width="content">
              <PageHeader
                title="Archived and deleted"
                description={
                  <span data-testid="cloud-archived-workspace-name">
                    All projects
                  </span>
                }
                badge={
                  <span data-testid="cloud-archived-count">
                    <Count value={totalCount} />{' '}
                    {totalCount === 1 ? 'item' : 'items'}
                  </span>
                }
                {...(onBack === undefined
                  ? {}
                  : {
                      back: {
                        label: 'Back',
                        onClick: onBack,
                        testId: 'cloud-archived-back',
                      },
                    })}
                actions={
                  <HeaderActionButton
                    tone="destructive"
                    data-testid="cloud-archived-empty-trash"
                    disabled={
                      deletedItems.length === 0 || deletedItems.some(isPending)
                    }
                    title={
                      deletedItems.length === 0
                        ? 'Empty trash is unavailable'
                        : 'Permanently delete every deleted item'
                    }
                    onClick={() =>
                      changeConfirmation({
                        kind: 'empty-trash',
                        items: deletedItems,
                        workspaceId: null,
                      })
                    }
                  >
                    <TrashPermanentlyIcon size="sm" aria-hidden="true" />
                    Empty trash
                  </HeaderActionButton>
                }
              />
              <Stack gap="section">
                <PageSearchRow>
                  <PageSearchField
                    value={query}
                    onValueChange={setQuery}
                    placeholder="Search archived and deleted"
                    aria-label="Search archived and deleted"
                    data-testid="cloud-archived-search"
                  />
                  <ArchivedStateFilterDropdown
                    hiddenStates={hiddenStates}
                    onChange={setHiddenStates}
                  />
                </PageSearchRow>
                {notices}
                <div
                  className={`${ARCHIVED_LIST_CONTAINER_CLASS_NAME} -mx-2 pb-8`}
                >
                  {items === null ? (
                    <DelayedLoadingPlaceholder slowNote="Still loading archived and deleted items…">
                      <CloudArchivedRowsSkeleton />
                    </DelayedLoadingPlaceholder>
                  ) : totalCount === 0 ? (
                    <div
                      className="px-2 py-6 text-center text-xs fg-secondary"
                      data-testid="cloud-archived-empty"
                    >
                      Restore archived or deleted items from your projects here.
                    </div>
                  ) : visibleItems.length === 0 ? (
                    <div
                      className="px-2 py-6 text-center text-xs fg-secondary"
                      data-testid="cloud-archived-no-matches"
                    >
                      {normalizedQuery.length > 0 ? (
                        <>No items match &ldquo;{query.trim()}&rdquo;</>
                      ) : (
                        'No items match the current filter'
                      )}
                    </div>
                  ) : (
                    [...rowsByWorkspace].map(([workspaceId, rows]) => {
                      return (
                        <section
                          key={workspaceId}
                          data-testid={`cloud-archived-section-${workspaceId}`}
                          className="pb-3 last:pb-0"
                        >
                          <div className="px-2 py-1">
                            <Heading level={2} variant="label">
                              {rows[0]?.workspaceName}
                            </Heading>
                          </div>
                          <div className="flex flex-col gap-0.5">
                            {rows.map((item) => (
                              <CloudArchivedRow
                                key={itemKey(item)}
                                item={item}
                                busy={isPending(item)}
                                restoreBlocked={
                                  item.kind !== 'workspace' &&
                                  retainedWorkspaceIds.has(
                                    item.workspaceExternalId,
                                  )
                                }
                                restoreBlockedReason={RESTORE_PROJECT_FIRST}
                                stateNote={stateNoteOf(item)}
                                // eslint-disable-next-line react-hooks/refs
                                onRestore={() =>
                                  void transition(item, 'active')
                                }
                                onToggleState={() =>
                                  void transition(
                                    item,
                                    item.state === 'archived'
                                      ? 'deleted'
                                      : 'archived',
                                  )
                                }
                                onDeletePermanently={() =>
                                  changeConfirmation({ kind: 'purge', item })
                                }
                              />
                            ))}
                          </div>
                        </section>
                      );
                    })
                  )}
                </div>
              </Stack>
            </PageColumn>
          </OverlayScrollArea>
        </Surface>
      )}
      {confirm?.kind === 'purge' && (
        <ConfirmDialog
          title="Delete permanently?"
          message={<>{purgeMessage(confirm.item)}</>}
          errorMessage={mutationError?.message}
          errorSource="cloud-archive-mutation"
          confirmLabel="Delete permanently"
          destructive
          busy={confirmBusy}
          onConfirm={() => void transition(confirm.item, 'purged')}
          onCancel={() => {
            if (!confirmBusy) changeConfirmation(null);
          }}
        />
      )}
      {confirm?.kind === 'empty-trash' && (
        <EmptyTrashDialog
          includesWorkspaces={confirm.items.some(
            (item) => item.kind === 'workspace',
          )}
          items={confirm.items.map((item) => ({
            id: itemKey(item),
            name: item.title,
          }))}
          summary={
            mutationError ? (
              <ErrorBanner
                errorSource="cloud-archive-mutation"
                className=""
                error={mutationError.message}
                {...(mutationError.details === undefined
                  ? {}
                  : { details: mutationError.details })}
              />
            ) : undefined
          }
          busy={confirmBusy}
          onCancel={() => changeConfirmation(null)}
          onConfirm={() =>
            void mutate(confirm.items, async () => {
              for (
                let offset = 0;
                offset < confirm.items.length;
                offset += 100
              ) {
                const batch = confirm.items.slice(offset, offset + 100);
                if (webCore && batch.every((item) => item.archive)) {
                  const purged: Item[] = [];
                  try {
                    await purgeOverWebCore(webCore, batch, purged);
                  } finally {
                    await cleanupTerminalHistory(purged);
                  }
                  continue;
                }
                await fetchJson('/cloud/retained/empty-trash', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    items: batch.map(({ kind, externalId }) => ({
                      kind,
                      externalId,
                    })),
                    ...(confirm.workspaceId
                      ? { workspaceId: confirm.workspaceId }
                      : {}),
                  }),
                });
                await cleanupTerminalHistory(batch);
              }
            })
          }
        />
      )}
    </>
  );
}
