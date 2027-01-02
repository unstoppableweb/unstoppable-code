import { createHash } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { z } from 'zod';
import type {
  ArchiveChatGetResult,
  ArchiveContainerListResult,
  ArchiveContainerSummary,
  LedgerEntriesSearchParams,
  LedgerEntriesSearchResult,
} from '@canopy/protocol/canopy-core';
import {
  normalizeLedgerViewQuery,
  type LedgerTaskViewScope,
  type LedgerViewReceipt,
  type LedgerViewResult,
} from '@canopy/protocol/ledger-view';
import {
  indexLedgerActorLabels,
  ledgerActorName,
  ledgerExcerpt,
} from '@canopy/ui-shared/lib/ledger-display';
import { clampChatHistoryLimit } from '@canopy/desktop-shared/lib/app-advisor-chat-reads';
import type {
  AppAdvisorAction,
  AppAdvisorActionError,
  AppAdvisorActionResponse,
  AppAdvisorJson,
  AppAdvisorWatcherSummary,
  ArchivedContainerRestoreResponse,
} from '@canopy/desktop-shared/types';
import { storedNameInRequest } from '../approvals/daemon-turn-requests';
import { toAdvisorJson } from './advisor-json';

export const ADVISOR_RECORDS_ACTION_TYPES = [
  'ledger.search',
  'ledger.add_entry',
  'watcher.list',
  'watcher.get',
  'watcher.delete',
  'archived.list',
  'archived.read_chat',
  'archived.restore',
  'archived.set_locked',
] as const;

export type AdvisorRecordsAction = Extract<
  AppAdvisorAction,
  { type: (typeof ADVISOR_RECORDS_ACTION_TYPES)[number] }
>;

export function isAdvisorRecordsAction(
  action: AppAdvisorAction,
): action is AdvisorRecordsAction {
  return ADVISOR_RECORDS_ACTION_TYPES.some((type) => type === action.type);
}

export type PersonConfirmation = 'confirmed' | 'declined' | 'no_person';

export interface AdvisorRecordsActionHost {
  readonly chatId: string;
  readonly callKey: string;
  now(): number;
  searchFeed(
    scope: LedgerTaskViewScope,
    params: LedgerEntriesSearchParams,
  ): Promise<LedgerViewResult<LedgerEntriesSearchResult>>;
  addFeedEntry(
    scope: LedgerTaskViewScope,
    requestKey: string,
    params: AddEntryParams,
  ): Promise<LedgerViewResult<LedgerViewReceipt>>;
  listWatchers(): Promise<AppAdvisorWatcherSummary[]>;
  deleteOwnWatcher(
    watcherId: string,
  ): Promise<
    | { ok: true }
    | { ok: false; reason: 'busy' | 'not_found' | 'failed'; message: string }
  >;
  deleteWatcher(watcherId: string, notifySubscriber: boolean): Promise<boolean>;
  confirm(
    question: string,
    options: { confirm: string; decline: string },
  ): Promise<PersonConfirmation>;
  listArchive(workspaceId: string): Promise<ArchiveContainerListResult>;
  readArchivedChat(
    workspaceId: string,
    archiveId: string,
    chatId: string,
    limit: number,
  ): Promise<ArchiveChatGetResult>;
  setArchiveLocked(
    workspaceId: string,
    archiveId: string,
    locked: boolean,
    itemKey: string,
  ): Promise<ArchiveContainerSummary>;
  restoreArchive(
    workspaceId: string,
    archiveId: string,
  ): Promise<ArchivedContainerRestoreResponse>;
}

type LedgerAddEntryAction = Extract<
  AdvisorRecordsAction,
  { type: 'ledger.add_entry' }
>;

export interface AddEntryParams {
  type: LedgerAddEntryAction['entryType'];
  title: string;
  content: string;
  highlights?: string[];
  status?: NonNullable<LedgerAddEntryAction['status']>;
  owner: 'self';
  supersedesEntryId?: string;
}

type Response = Omit<AppAdvisorActionResponse, 'requestId'>;

const DEFAULT_SEARCH_LIMIT = 20;
const SEARCH_EXCERPT_CODE_POINTS = 200;
const REQUEST_KEY_MAX_LENGTH = 128;

export const DELETE_WATCHER = 'Delete watcher';
export const KEEP_WATCHER = 'Keep watcher';
export const UNLOCK_ARCHIVE = 'Unlock';
export const KEEP_ARCHIVE_LOCKED = 'Keep locked';

function failure(
  code: AppAdvisorActionError['code'],
  message: string,
  retryable = false,
): Response {
  return { ok: false, error: { code, message, retryable } };
}

function namedScope(action: {
  readonly projectId?: string;
  readonly worktreeId?: string;
}): LedgerTaskViewScope | null {
  return action.projectId !== undefined && action.worktreeId !== undefined
    ? { projectId: action.projectId, worktreeId: action.worktreeId }
    : null;
}

const NO_SCOPE = failure(
  'invalid_payload',
  'Name the project and worktree whose Feed to use.',
);

function fromLedgerResult(
  result: Exclude<LedgerViewResult<unknown>, { status: 'ok' }>,
): Response {
  if (result.status === 'unavailable') {
    return failure(
      'surface_unavailable',
      result.reason === 'disabled'
        ? 'The Feed is not available.'
        : result.reason === 'no_scope'
          ? 'This work has no Feed.'
          : 'The Feed is not running.',
      result.reason === 'runtime_unavailable',
    );
  }
  switch (result.reason) {
    case 'INVALID_INPUT':
      return failure('invalid_payload', result.message);
    case 'NOT_FOUND':
      return failure('not_found', result.message);
    case 'FORBIDDEN':
      return failure('authorization_conflict', result.message);
    default:
      return failure('execution_failed', result.message, true);
  }
}

function feedRequestKey(callKey: string): string {
  const plain = `advisor:${callKey}`;
  if (plain.length <= REQUEST_KEY_MAX_LENGTH) return plain;
  return `advisor-sha256:${createHash('sha256').update(callKey).digest('hex')}`;
}

function operationFailure(error: unknown, fallback: string): Response {
  if (error instanceof CanopyOperationError) {
    switch (error.payload.kind) {
      case 'not_found':
        return failure('not_found', error.payload.message);
      case 'invalid_argument':
        return failure('invalid_payload', error.payload.message);
      case 'permission_denied':
      case 'unauthenticated':
        return failure('authorization_conflict', error.payload.message);
      default:
        return failure('execution_failed', error.payload.message, true);
    }
  }
  return failure(
    'execution_failed',
    error instanceof Error && error.message ? error.message : fallback,
    true,
  );
}

async function searchFeed(
  action: Extract<AdvisorRecordsAction, { type: 'ledger.search' }>,
  host: AdvisorRecordsActionHost,
): Promise<Response> {
  const scope = namedScope(action);
  if (scope === null) return NO_SCOPE;
  const query = normalizeLedgerViewQuery(action.query ?? '');
  const result = await host.searchFeed(scope, {
    ...(query.length > 0 ? { query } : {}),
    ...(action.types && action.types.length > 0
      ? { types: [...action.types] }
      : {}),
    ...(action.statuses && action.statuses.length > 0
      ? { statuses: [...action.statuses] }
      : {}),
    sort: 'created_desc',
    limit: action.limit ?? DEFAULT_SEARCH_LIMIT,
  });
  if (result.status !== 'ok') return fromLedgerResult(result);
  const actors = indexLedgerActorLabels(result.value.actors);
  return {
    ok: true,
    result: {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      hasMore: result.value.hasMore,
      entries: result.value.entries.map((entry) => ({
        entryId: entry.entryId,
        type: entry.type,
        title: entry.title,
        status: entry.status,
        author: ledgerActorName(entry.author, actors),
        owner: ledgerActorName(entry.owner, actors),
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        excerpt: ledgerExcerpt(entry.content, SEARCH_EXCERPT_CODE_POINTS),
      })),
    },
  };
}

async function addFeedEntry(
  action: LedgerAddEntryAction,
  host: AdvisorRecordsActionHost,
): Promise<Response> {
  const scope = namedScope(action);
  if (scope === null) return NO_SCOPE;
  const result = await host.addFeedEntry(scope, feedRequestKey(host.callKey), {
    type: action.entryType,
    title: action.title,
    content: action.content,
    ...(action.highlights === undefined
      ? {}
      : { highlights: action.highlights }),
    ...(action.status === undefined ? {} : { status: action.status }),
    owner: 'self',
    ...(action.supersedesEntryId === undefined
      ? {}
      : { supersedesEntryId: action.supersedesEntryId }),
  });
  if (result.status !== 'ok') return fromLedgerResult(result);
  const { entry } = result.value;
  return {
    ok: true,
    result: {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      entryId: entry.entryId,
      revision: entry.revision,
      type: entry.type,
      title: entry.title,
      status: entry.status,
    },
  };
}

async function deleteWatcher(
  action: Extract<AdvisorRecordsAction, { type: 'watcher.delete' }>,
  host: AdvisorRecordsActionHost,
): Promise<Response> {
  const watcher = (await host.listWatchers()).find(
    (entry) => entry.id === action.id,
  );
  if (!watcher)
    return failure('not_found', `Watcher ${action.id} was not found.`);
  if (
    watcher.destination.chatId === host.chatId &&
    action.notifySubscriber !== true
  ) {
    const deleted = await host.deleteOwnWatcher(action.id);
    if (deleted.ok) return { ok: true, result: { id: action.id } };
    if (deleted.reason !== 'not_found')
      return failure(
        'execution_failed',
        deleted.message,
        deleted.reason === 'busy',
      );
  }
  const answer = await host.confirm(
    `Delete the watcher "${await storedNameInRequest(watcher.label)}"? A person or another chat set it up, and it stops for them too.`,
    { confirm: DELETE_WATCHER, decline: KEEP_WATCHER },
  );
  if (answer !== 'confirmed')
    return failure(
      'authorization_conflict',
      answer === 'declined'
        ? 'The watcher was kept.'
        : "Only a person can delete another chat's watcher, and nobody confirmed it.",
    );
  return (await host.deleteWatcher(action.id, action.notifySubscriber === true))
    ? { ok: true, result: { id: action.id } }
    : failure('execution_failed', 'Watcher not found or currently firing.');
}

function archiveContainerResult(
  container: ArchiveContainerSummary,
): Record<string, AppAdvisorJson> {
  return {
    id: container.archiveId,
    kind: container.kind,
    name: container.name,
    branchName: container.branchName,
    archivedAt: container.archivedAt,
    expiresAt: container.expiresAt,
    locked: container.locked,
    lockedAt: container.lockedAt,
    chatCount: container.chatCount,
    archivedChatCount: container.archivedChatCount,
    executionCount: container.executionCount,
    partiallyRestored: container.partiallyRestored,
  };
}

function storedState(container: ArchiveContainerSummary): string {
  return `${container.locked}|${container.lockedAt ?? ''}|${container.archivedAt}`;
}

function newestFirst(
  a: Pick<ArchiveContainerSummary, 'archivedAt' | 'archiveId'>,
  b: Pick<ArchiveContainerSummary, 'archivedAt' | 'archiveId'>,
): number {
  if (a.archivedAt !== b.archivedAt)
    return a.archivedAt < b.archivedAt ? 1 : -1;
  if (a.archiveId === b.archiveId) return 0;
  return a.archiveId < b.archiveId ? -1 : 1;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const LIST_DEFAULT_LIMIT = 50;
const BATCH_MAX = 1000;
const RECHECK_CHUNK = 25;
const REPORT_MAX = 50;

function cutoffFor(
  days: number | undefined,
  host: AdvisorRecordsActionHost,
): number | null {
  return days === undefined ? null : host.now() - days * DAY_MS;
}

function archivedBefore(
  container: ArchiveContainerSummary,
  cutoff: number,
): boolean {
  return Date.parse(container.archivedAt) < cutoff;
}

const ListCursorSchema = z.strictObject({
  archivedAt: z.string(),
  archiveId: z.string(),
  cutoff: z.number().nullable(),
  olderThanDays: z.number().nullable(),
  locked: z.boolean().nullable(),
});
type ListCursor = z.output<typeof ListCursorSchema>;

function readCursor(raw: string): ListCursor | null {
  try {
    const parsed = ListCursorSchema.safeParse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function listArchives(
  action: Extract<AdvisorRecordsAction, { type: 'archived.list' }>,
  host: AdvisorRecordsActionHost,
): Promise<Response> {
  const locked = action.locked ?? null;
  let cutoff = cutoffFor(action.olderThanDays, host);
  let after: ListCursor | null = null;
  if (action.cursor !== undefined) {
    after = readCursor(action.cursor);
    if (
      after === null ||
      after.locked !== locked ||
      after.olderThanDays !== (action.olderThanDays ?? null)
    )
      return failure(
        'invalid_payload',
        'This cursor belongs to another list. List again without it.',
      );
    cutoff = after.cutoff;
  }
  const matching = (await host.listArchive(action.workspaceId)).containers
    .filter(
      (entry) =>
        (locked === null || entry.locked === locked) &&
        (cutoff === null || archivedBefore(entry, cutoff)),
    )
    .sort(newestFirst);
  const position = after;
  const start =
    position === null
      ? 0
      : matching.findIndex((entry) => newestFirst(entry, position) > 0);
  const from = start < 0 ? matching.length : start;
  const page = matching.slice(
    from,
    from + (action.limit ?? LIST_DEFAULT_LIMIT),
  );
  const last = page[page.length - 1];
  return {
    ok: true,
    result: {
      workspaceId: action.workspaceId,
      summary: {
        total: matching.length,
        locked: matching.filter((entry) => entry.locked).length,
        newestArchivedAt: matching[0]?.archivedAt ?? null,
        oldestArchivedAt: matching[matching.length - 1]?.archivedAt ?? null,
      },
      containers: page.map(archiveContainerResult),
      nextCursor:
        last !== undefined && from + page.length < matching.length
          ? Buffer.from(
              JSON.stringify({
                archivedAt: last.archivedAt,
                archiveId: last.archiveId,
                cutoff,
                olderThanDays: action.olderThanDays ?? null,
                locked,
              } satisfies ListCursor),
            ).toString('base64url')
          : null,
    },
  };
}

type SetLockedAction = Extract<
  AdvisorRecordsAction,
  { type: 'archived.set_locked' }
>;

const shownName = ({ name }: ArchiveContainerSummary): Promise<string> =>
  storedNameInRequest(name || 'Untitled');

async function unlockQuestion(
  action: SetLockedAction,
  targets: readonly ArchiveContainerSummary[],
  remaining: number,
): Promise<{ question: string; confirm: string }> {
  const [only] = targets;
  if (targets.length === 1 && only !== undefined)
    return {
      question: `Unlock the archived "${await shownName(only)}"? It can then be deleted when its retention period ends.`,
      confirm: UNLOCK_ARCHIVE,
    };
  const which =
    action.olderThanDays === undefined
      ? 'that the agent chose'
      : action.olderThanDays === 0
        ? 'in this project'
        : `archived more than ${action.olderThanDays} days ago`;
  const names = await Promise.all(targets.slice(0, 3).map(shownName));
  const shown = names.map((name) => `"${name}"`).join(', ');
  const more = targets.length > 3 ? ` and ${targets.length - 3} more` : '';
  const dates = targets.map((entry) => entry.archivedAt.slice(0, 10)).sort();
  const left =
    remaining > 0 ? ` ${remaining} more stay locked for another request.` : '';
  return {
    question: `Unlock ${targets.length} archived items ${which} (archived ${dates[0]} to ${dates[dates.length - 1]}): ${shown}${more}? They move to Deleted and are removed when their retention period ends, counted from now.${left}`,
    confirm: `Unlock ${targets.length}`,
  };
}

function itemError(error: unknown): AppAdvisorActionError {
  const mapped = operationFailure(error, '').error;
  return {
    code: mapped?.code ?? 'execution_failed',
    message: 'The archive was not changed.',
    retryable: mapped?.retryable ?? true,
  };
}

type ItemOutcome =
  | { kind: 'written' | 'unchanged'; container: ArchiveContainerSummary }
  | { kind: 'gone' }
  | { kind: 'changed_since' }
  | { kind: 'failed'; error: AppAdvisorActionError };

async function applyLocked(
  action: SetLockedAction,
  targets: readonly ArchiveContainerSummary[],
  host: AdvisorRecordsActionHost,
): Promise<Map<string, ItemOutcome>> {
  const outcomes = new Map<string, ItemOutcome>();
  for (let index = 0; index < targets.length; index += RECHECK_CHUNK) {
    let current: Map<string, ArchiveContainerSummary>;
    try {
      current = new Map(
        (await host.listArchive(action.workspaceId)).containers.map((entry) => [
          entry.archiveId,
          entry,
        ]),
      );
    } catch (error) {
      for (const target of targets.slice(index))
        outcomes.set(target.archiveId, {
          kind: 'failed',
          error: itemError(error),
        });
      break;
    }
    for (const target of targets.slice(index, index + RECHECK_CHUNK)) {
      const now = current.get(target.archiveId);
      if (now === undefined) {
        outcomes.set(target.archiveId, { kind: 'gone' });
      } else if (now.locked === action.locked) {
        outcomes.set(target.archiveId, { kind: 'unchanged', container: now });
      } else if (storedState(now) !== storedState(target)) {
        outcomes.set(target.archiveId, { kind: 'changed_since' });
      } else {
        try {
          const container = await host.setArchiveLocked(
            action.workspaceId,
            target.archiveId,
            action.locked,
            createHash('sha256')
              .update(`${target.archiveId}\n${storedState(target)}`)
              .digest('hex')
              .slice(0, 32),
          );
          outcomes.set(target.archiveId, { kind: 'written', container });
        } catch (error) {
          outcomes.set(target.archiveId, {
            kind: 'failed',
            error: itemError(error),
          });
        }
      }
    }
  }
  return outcomes;
}

async function setArchivesLocked(
  action: SetLockedAction,
  host: AdvisorRecordsActionHost,
): Promise<Response> {
  const selectors = [
    action.containerId,
    action.containerIds,
    action.olderThanDays,
  ].filter((value) => value !== undefined).length;
  if (selectors !== 1)
    return failure(
      'invalid_payload',
      'Name exactly one of containerId, containerIds or olderThanDays.',
    );
  const snapshot = (await host.listArchive(action.workspaceId)).containers;
  const byId = new Map(snapshot.map((entry) => [entry.archiveId, entry]));
  const missing: string[] = [];
  let selected: ArchiveContainerSummary[] = [];
  const cutoff = cutoffFor(action.olderThanDays, host);
  if (cutoff !== null) {
    selected = snapshot
      .filter((entry) => archivedBefore(entry, cutoff))
      .sort((a, b) => newestFirst(b, a));
  } else {
    const ids =
      action.containerIds ??
      (action.containerId === undefined ? [] : [action.containerId]);
    for (const id of new Set(ids)) {
      const entry = byId.get(id);
      if (entry === undefined) missing.push(id);
      else selected.push(entry);
    }
  }
  if (action.containerId !== undefined && missing.length > 0)
    return failure(
      'not_found',
      'That archived container was not found in this project.',
    );
  const pending = selected.filter((entry) => entry.locked !== action.locked);
  const targets = pending.slice(0, BATCH_MAX);
  if (!action.locked && targets.length > 0) {
    const card = await unlockQuestion(
      action,
      targets,
      pending.length - targets.length,
    );
    const answer = await host.confirm(card.question, {
      confirm: card.confirm,
      decline: KEEP_ARCHIVE_LOCKED,
    });
    if (answer !== 'confirmed')
      return failure(
        'authorization_conflict',
        answer === 'declined'
          ? 'The archives stay locked.'
          : 'Only a person can unlock an archive, and nobody confirmed it.',
      );
  }
  const outcomes = await applyLocked(action, targets, host);
  if (action.containerId !== undefined) {
    const [only] = selected;
    if (only === undefined)
      return failure(
        'not_found',
        'That archived container was not found in this project.',
      );
    const outcome = outcomes.get(only.archiveId) ?? {
      kind: 'unchanged',
      container: only,
    };
    if (outcome.kind === 'gone')
      return failure('not_found', 'The archive is no longer there.');
    if (outcome.kind === 'changed_since')
      return failure(
        'authorization_conflict',
        'The archive changed before it could be written; nothing was written.',
      );
    if (outcome.kind === 'failed') return { ok: false, error: outcome.error };
    return {
      ok: true,
      result: {
        workspaceId: action.workspaceId,
        containerId: only.archiveId,
        locked: outcome.container.locked,
        lockedAt: outcome.container.lockedAt,
        expiresAt: outcome.container.expiresAt,
      },
    };
  }
  const skipped = [
    ...missing.map((id) => ({ containerId: id, reason: 'gone' })),
    ...[...outcomes].flatMap(([id, outcome]) =>
      outcome.kind === 'gone' || outcome.kind === 'changed_since'
        ? [
            {
              containerId: id,
              reason: outcome.kind === 'gone' ? 'gone' : 'changed',
            },
          ]
        : [],
    ),
  ];
  const failed = [...outcomes].flatMap(([id, outcome]) =>
    outcome.kind === 'failed'
      ? [{ containerId: id, code: outcome.error.code }]
      : [],
  );
  const count = (kind: ItemOutcome['kind']): number =>
    [...outcomes.values()].filter((outcome) => outcome.kind === kind).length;
  return {
    ok: true,
    result: {
      workspaceId: action.workspaceId,
      locked: action.locked,
      matched: selected.length,
      changed: count('written'),
      unchanged: selected.length - pending.length + count('unchanged'),
      remaining: pending.length - targets.length,
      skippedCount: skipped.length,
      skipped: skipped.slice(0, REPORT_MAX),
      failedCount: failed.length,
      failed: failed.slice(0, REPORT_MAX),
    },
  };
}

async function run(
  action: AdvisorRecordsAction,
  host: AdvisorRecordsActionHost,
): Promise<Response> {
  switch (action.type) {
    case 'ledger.search':
      return searchFeed(action, host);
    case 'ledger.add_entry':
      return addFeedEntry(action, host);
    case 'watcher.list':
      return {
        ok: true,
        result: { watchers: toAdvisorJson(await host.listWatchers()) },
      };
    case 'watcher.get': {
      const watcher = (await host.listWatchers()).find(
        (entry) => entry.id === action.id,
      );
      return watcher
        ? { ok: true, result: { watcher: toAdvisorJson(watcher) } }
        : failure('not_found', `Watcher ${action.id} was not found.`);
    }
    case 'watcher.delete':
      return deleteWatcher(action, host);
    case 'archived.list':
      return listArchives(action, host);
    case 'archived.read_chat': {
      const limit = clampChatHistoryLimit(action.limit);
      const chat = await host.readArchivedChat(
        action.workspaceId,
        action.containerId,
        action.chatId,
        limit,
      );
      return {
        ok: true,
        result: {
          workspaceId: action.workspaceId,
          containerId: action.containerId,
          chatId: action.chatId,
          title: chat.title,
          limit,
          totalMessages: chat.totalMessages,
          returnedMessages: chat.messages.length,
          messages: chat.messages,
        },
      };
    }
    case 'archived.restore': {
      const restored = await host.restoreArchive(
        action.workspaceId,
        action.containerId,
      );
      const pending = (
        await host.listArchive(action.workspaceId)
      ).containers.some((entry) => entry.archiveId === action.containerId);
      return {
        ok: true,
        result: {
          workspaceId: action.workspaceId,
          containerId: action.containerId,
          kind: restored.kind,
          restoredWorktreeId: restored.restoredWorktreeId ?? null,
          restoredEntryId: restored.restoredEntryId ?? null,
          branchName: restored.branchName ?? null,
          warnings: restored.warnings,
          pending,
        },
      };
    }
    case 'archived.set_locked':
      return setArchivesLocked(action, host);
  }
}

export async function dispatchAdvisorRecordsAction(
  action: AdvisorRecordsAction,
  host: AdvisorRecordsActionHost,
): Promise<Response> {
  try {
    return await run(action, host);
  } catch (error) {
    return operationFailure(error, 'The action failed.');
  }
}
