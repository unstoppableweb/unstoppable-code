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
  SearchField,
  Skeleton,
} from '@canopy/ui-shared/components';
import {
  BackIcon,
  TrashPermanentlyIcon,
} from '@canopy/ui-shared/icons/AppIcons';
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
import {
  closeCloudArchived,
  navigateCloudArchived,
} from './cloud-archived-nav-link';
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

/**
 * One retained item. A repository worktree (REG-3022) is its project's task
 * owner: it is listed once, as a worktree, and every lifecycle change to it
 * is fenced by the `lifecycleRevision` it was listed at. An item listed over
 * the web core (CAN-6109) carries the container its operations name.
 */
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
  /**
   * The server's count of the scoped project's retained items. A change
   * reloads them: the sidebar archived or deleted one of its hidden rows.
   */
  readonly retainedCount?: number;
  readonly onTerminalHistoryDelete?: (
    items: readonly { kind: ItemKind; externalId: string }[],
  ) => Promise<void>;
  /**
   * With `canopy-web-core-client` on, the connection to list and change
   * items over, or null while it connects; omitted, the routes serve them.
   */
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
/** Worktrees an older server does not list read as none. */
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
/** Our sentence, with the server's raw text kept for Copy details. */
interface PageFailure {
  readonly message: string;
  readonly details?: string;
}
/** A route refusal, keeping its body so the caller picks the sentence. */
class ArchivedRequestError extends Error {
  constructor(readonly body: unknown) {
    super(errorMessage(body).message);
  }
}
/**
 * A refusal's message. A worktree code reads from the fixed table, never
 * from the response (REG-3022); a restore refused by a running archive
 * points at keeping it; any other server text goes behind Copy details.
 */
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
/**
 * A web core refusal reads like the route's answer. Its revision conflict
 * comes as the worktree code, whose copy only a worktree's change may show.
 */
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
/** A cancelled setup's worktree, which never saved anything. */
const CHECKPOINT_UNAVAILABLE_NOTE =
  'Setup was cancelled, so nothing was saved.';
/** The web core connection dropped: nothing listed can change until it is back. */
const WEB_CORE_OFFLINE =
  "Can't reach the server. Archived and deleted items can be changed again once it reconnects.";
/** Approved copy (docs/ux-writing.md) for an item under a retained project. */
const RESTORE_PROJECT_FIRST = 'Restore the project first';
/** A lifecycle request: a worktree's is fenced by the revision it was listed at. */
function lifecycleRequestBody(item: Item, state: CloudLifecycleState): string {
  return JSON.stringify(
    item.kind === 'worktree'
      ? { state, expectedRevision: item.lifecycleRevision }
      : { state },
  );
}
/** Every retained item from the route: projects, tasks, then worktrees. */
async function listArchivedOverRoute(): Promise<readonly Item[]> {
  const body = await fetchJson('/cloud/retained');
  if (!isRecord(body))
    throw new Error("Couldn't load archived and deleted items.");
  return [
    ...readItems(body.workspaces).map(
      (item): Item => ({ ...item, kind: 'workspace' }),
    ),
    ...readItems(body.chats).map(
      (item): Item => ({
        ...item,
        // An untitled task comes with an empty title (CAN-6792).
        title: retainedTaskTitle(item.title),
        kind: 'chat',
      }),
    ),
    ...readWorktreeItems(body.worktrees).map(
      (item): Item => ({ ...item, kind: 'worktree' }),
    ),
  ];
}
/**
 * Empty trash over the web core: each item's delete in list order, so a
 * project goes before its tasks, adding to `purged` each one now gone from
 * the server: deleted, or already removed (not found), whose local history
 * goes too. One changed since it was listed (locked or a revision conflict)
 * still exists, so it keeps its history and is skipped, as the route's batch
 * skips an item no longer in the Trash.
 */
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
/** What a permanent deletion removes; never that GitHub forgot a worktree. */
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
/** A cancelled setup's worktree says it saved nothing. */
function stateNoteOf(item: Item): string | undefined {
  return item.kind === 'worktree' && item.checkpointUnavailable
    ? CHECKPOINT_UNAVAILABLE_NOTE
    : undefined;
}
const itemKey = (item: Item): string => `${item.kind}:${item.externalId}`;

const noop = (): void => undefined;

/** Plain archived items, like the rows they stand in for. */
const SAMPLE_ROWS: readonly CloudArchivedRowItem[] = [
  'Fix the flaky checkout test',
  'Draft the release notes',
  'Triage new issues',
].map(
  (title, index): CloudArchivedRowItem => ({
    externalId: `sample-${index}`,
    title,
    state: 'archived',
    archivedAtMs: Date.UTC(2026, 0, 1),
    expiresAtMs: null,
  }),
);

/**
 * The list while it loads: the rows themselves, rendered from plain samples
 * inside the measured `Skeleton`, so the items replace it in place.
 */
function CloudArchivedRowsSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading archived and deleted items"
      testId="cloud-archived-loading"
    >
      {/* The list's own stack, as a gap: the same 2px between rows. */}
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
  // The connection it is online at, or null: each new one lists again.
  const onlineGeneration = useSyncExternalStore(
    subscribeWebCore,
    () => {
      const snapshot = webCore?.getSnapshot();
      return snapshot?.state === 'online' ? snapshot.generation : null;
    },
    () => null,
  );
  // Offline (not still connecting), every action waits for it to come back.
  const webCoreOffline = useSyncExternalStore(
    subscribeWebCore,
    () => {
      const state = webCore?.getSnapshot().state;
      return state === 'offline' || state === 'closed';
    },
    () => false,
  );
  const load = useCallback(async (): Promise<void> => {
    // Until it is online, the list waits for the web core, never the routes.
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
  // One pass into per-project buckets (insertion order = first appearance),
  // so rendering stays linear however many projects an account retains.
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
  // A project's own view is its More page: its hidden rows (from the
  // sidebar) with its retained ones. The all-projects view stays a list.
  const scopedLocalId =
    workspaceFilter === null ? '' : cloudWorkspaceLocalId(workspaceFilter);
  const sidebarWorkspace = useSidebarMoreWorkspace(scopedLocalId);
  const hiddenItems = useHiddenMoreWorktreeItems(scopedLocalId, {
    onBeforeOpen: closeCloudArchived,
    testIdPrefix: 'cloud-more',
  });
  // Archive and Delete on a hidden card run through the sidebar, which drops
  // the row from its hidden list. The archive may land after that, so the
  // retained items reload, with growing pauses, until every row that left is
  // listed (an Unhide never is; it stops after a few tries).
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
  // The server's retained count also moves once a change is saved.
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
  // While its dialog is open, the page notice shows a failed purge but the
  // dialog records it: the dialog shows it for the attempt's whole life, while
  // the notice swaps it for the outage when the web core drops and back again.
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
  // Hidden rows never wait for the retained items: they show while those
  // load, and after a failed load, beside its notice.
  const moreItems: readonly MoreWorktreeItem[] | null =
    items === null && hiddenItems.length === 0 && error === null
      ? null
      : [
          ...hiddenItems,
          // Lifecycle runs only after a user click, never during render.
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
            // A new project starts on the All tab with an empty search.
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
          {/* Header: Back, title + scope, count, Empty trash — the desktop
            overview's top bar. */}
          <Surface
            variant="section"
            boundary="bottom"
            gap="item"
            direction="row"
            padding="section-default"
            className="shrink-0 flex-wrap items-center"
          >
            {onBack && (
              <HeaderActionButton
                tone="neutral"
                data-testid="cloud-archived-back"
                onClick={onBack}
                title="Back to chat"
              >
                <BackIcon size="sm" aria-hidden="true" />
                Back
              </HeaderActionButton>
            )}
            <div className="flex min-w-0 flex-col">
              <Heading level={1} variant="title">
                Archived and deleted
              </Heading>
              <span
                className="truncate text-2xs fg-secondary"
                data-testid="cloud-archived-workspace-name"
              >
                {workspaceFilter === null ? 'All projects' : workspaceName}
              </span>
            </div>
            <span
              className="text-2xs fg-secondary"
              data-testid="cloud-archived-count"
            >
              <Count value={totalCount} /> {totalCount === 1 ? 'item' : 'items'}
            </span>
            {workspaceFilter !== null && (
              <HeaderActionButton
                tone="neutral"
                data-testid="cloud-archived-show-all"
                title="Show every project's archived and deleted items"
                onClick={() => navigateCloudArchived()}
              >
                Show all
              </HeaderActionButton>
            )}
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <HeaderActionButton
                tone="destructive"
                data-testid="cloud-archived-empty-trash"
                disabled={
                  deletedItems.length === 0 || deletedItems.some(isPending)
                }
                title={
                  deletedItems.length === 0
                    ? 'Empty trash is unavailable'
                    : workspaceFilter === null
                      ? 'Permanently delete every deleted item'
                      : 'Permanently delete every deleted item in this project'
                }
                onClick={() =>
                  changeConfirmation({
                    kind: 'empty-trash',
                    items: deletedItems,
                    workspaceId: workspaceFilter,
                  })
                }
              >
                <TrashPermanentlyIcon size="sm" aria-hidden="true" />
                Empty trash
              </HeaderActionButton>
            </div>
          </Surface>

          {/* Search + state filter */}
          <Surface
            variant="section"
            boundary="bottom"
            gap="inline"
            direction="row"
            padding="section-default"
            className="shrink-0 items-center"
          >
            <SearchField
              size="sm"
              className="flex-1"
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
          </Surface>

          {/* List: one compact row per retained item. The container-query root
            lets the row ⋯ menu stay visible when there is room and fall back
            to hover-reveal on narrow layouts. */}
          <div
            className={`${ARCHIVED_LIST_CONTAINER_CLASS_NAME} min-h-0 flex-1 overflow-y-auto px-3 py-2`}
          >
            {historyCleanupFailures.length > 0 && (
              <div className="pb-2">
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
                  Couldn&apos;t clear terminal history on this device. Deleted
                  items were updated.
                </Notice>
              </div>
            )}
            {(webCoreOffline || pageError) && (
              <div className="pb-2">
                <Notice
                  {...pageNoticeRecording}
                  intent="destructive"
                  data-testid={
                    webCoreOffline ? 'cloud-archived-offline' : undefined
                  }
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
              </div>
            )}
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
                    {/* Scoped views name the project in the header; the
                      all-projects view groups rows under each name. */}
                    {workspaceFilter === null && (
                      <div className="px-2 py-1">
                        <Heading level={2} variant="label">
                          {rows[0]?.workspaceName}
                        </Heading>
                      </div>
                    )}
                    <div className="flex flex-col gap-0.5">
                      {rows.map((item) => (
                        <CloudArchivedRow
                          key={itemKey(item)}
                          item={item}
                          busy={isPending(item)}
                          restoreBlocked={
                            item.kind !== 'workspace' &&
                            retainedWorkspaceIds.has(item.workspaceExternalId)
                          }
                          restoreBlockedReason={RESTORE_PROJECT_FIRST}
                          stateNote={stateNoteOf(item)}
                          // Lifecycle runs only after a user click, never during render.
                          // eslint-disable-next-line react-hooks/refs
                          onRestore={() => void transition(item, 'active')}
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
              // Keep every request bounded while preserving the reviewed target set.
              for (
                let offset = 0;
                offset < confirm.items.length;
                offset += 100
              ) {
                const batch = confirm.items.slice(offset, offset + 100);
                if (webCore && batch.every((item) => item.archive)) {
                  // History goes for what was purged, even if a later delete fails.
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
