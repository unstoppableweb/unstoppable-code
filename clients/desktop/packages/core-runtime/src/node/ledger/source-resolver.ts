import {
  ledgerSourceKindOfOrigin,
  type LedgerOrigin,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  isLedgerTaskViewScope,
  type LedgerTaskViewScope,
  type LedgerViewScope,
  type LedgerViewSource,
  type LedgerViewSummarySnapshot,
} from '@canopy/protocol/ledger-view';
import { worktreeIdForSavedReference } from '../w5/worktree-storage-keys';
import type { LedgerBoundScope } from './scope-bindings';
import type { LedgerSourceAvailabilityOverride } from './service';
import { ledgerViewScopeForContainer } from './view-scope';

interface LedgerSourceChats {
  readonly live: ReadonlySet<string>;
  readonly archived: ReadonlySet<string>;
}

interface LedgerKeptExecution {
  readonly projectId?: string;
  readonly worktreeId?: string;
}

export interface LedgerAdvisorEntry {
  readonly id: string;
  readonly listedChatIds: readonly string[];
}

export interface LedgerSourceStores {
  readonly readChats: (
    scope: LedgerTaskViewScope,
  ) => Promise<LedgerSourceChats>;
  readonly readAdvisorEntries: () => Promise<readonly LedgerAdvisorEntry[]>;
  readonly readKeptExecution: (
    executionId: string,
  ) => Promise<LedgerKeptExecution | null>;
  readonly readSummarySnapshot: (
    scope: LedgerTaskViewScope,
    snapshotId: string,
  ) => Promise<LedgerViewSummarySnapshot | null>;
}

interface LedgerSourcePage extends Pick<
  LedgerSourceStores,
  'readChats' | 'readKeptExecution' | 'readSummarySnapshot'
> {
  readonly advisorChatScope: (
    chatId: string,
  ) => Promise<LedgerTaskViewScope | null>;
}

function once<Value>(
  reads: Map<string, Promise<Value>>,
  key: string,
  read: () => Promise<Value>,
): Promise<Value> {
  let value = reads.get(key);
  if (value === undefined) {
    value = read();
    reads.set(key, value);
  }
  return value;
}

async function findAdvisorChat(
  chatId: string,
  entries: readonly LedgerAdvisorEntry[],
  readChats: LedgerSourceStores['readChats'],
): Promise<LedgerTaskViewScope | null> {
  const rank = ({ id, listedChatIds }: LedgerAdvisorEntry): number =>
    id === chatId ? 0 : listedChatIds.includes(chatId) ? 1 : 2;
  const ordered = [...entries].sort((a, b) => rank(a) - rank(b));
  let archivedIn: LedgerTaskViewScope | null = null;
  let unread: { readonly error: unknown } | undefined;
  for (const { id } of ordered) {
    const scope = { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: id };
    let chats: LedgerSourceChats;
    try {
      chats = await readChats(scope);
    } catch (error) {
      unread ??= { error };
      continue;
    }
    if (chats.live.has(chatId)) return scope;
    if (chats.archived.has(chatId)) archivedIn ??= scope;
  }
  if (unread !== undefined) throw unread.error;
  return archivedIn;
}

function openPage(stores: LedgerSourceStores): LedgerSourcePage {
  const chats = new Map<string, Promise<LedgerSourceChats>>();
  const advisorChats = new Map<string, Promise<LedgerTaskViewScope | null>>();
  let advisorEntries: Promise<readonly LedgerAdvisorEntry[]> | undefined;
  const readChats: LedgerSourceStores['readChats'] = (scope) =>
    once(chats, JSON.stringify([scope.projectId, scope.worktreeId]), () =>
      stores.readChats(scope),
    );
  return {
    readChats,
    advisorChatScope: (chatId) =>
      once(advisorChats, chatId, async () => {
        advisorEntries ??= stores.readAdvisorEntries();
        return findAdvisorChat(chatId, await advisorEntries, readChats);
      }),
    readKeptExecution: stores.readKeptExecution,
    readSummarySnapshot: stores.readSummarySnapshot,
  };
}

async function chatSource(
  scope: LedgerTaskViewScope,
  chatId: string,
  delegationId: string | undefined,
  page: LedgerSourcePage,
): Promise<LedgerViewSource> {
  const { live, archived } = await page.readChats(scope);
  const isLive = live.has(chatId);
  if (!isLive && !archived.has(chatId))
    return { availability: 'deleted', target: null };
  return {
    availability: isLive ? 'available' : 'archived',
    target: {
      kind: 'chat',
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId,
      archived: !isLive,
      ...(delegationId === undefined ? {} : { delegationId }),
    },
  };
}

async function pipelineSource(
  executionId: string,
  attempt: {
    readonly jobId: string;
    readonly stepId: string;
    readonly attempt: number;
  } | null,
  page: LedgerSourcePage,
): Promise<LedgerViewSource> {
  const kept = await page.readKeptExecution(executionId);
  if (kept === null) return { availability: 'expired', target: null };
  return {
    availability: 'available',
    target: {
      kind: 'pipeline',
      ...(kept.projectId === undefined ? {} : { projectId: kept.projectId }),
      ...(kept.worktreeId === undefined ? {} : { worktreeId: kept.worktreeId }),
      executionId,
      ...(attempt === null ? {} : attempt),
    },
  };
}

async function resolveSource(
  scope: LedgerViewScope,
  origin: LedgerOrigin,
  page: LedgerSourcePage,
): Promise<LedgerViewSource> {
  const task = isLedgerTaskViewScope(scope) ? scope : null;
  switch (origin.kind) {
    case 'user':
      return { availability: 'available', target: null };
    case 'chat': {
      if (task === null) return { availability: 'deleted', target: null };
      const source = await chatSource(task, origin.chatId, undefined, page);
      if (source.availability !== 'deleted') return source;
      const advisor = await page.advisorChatScope(origin.chatId);
      return advisor === null
        ? source
        : chatSource(advisor, origin.chatId, undefined, page);
    }
    case 'managed_delegation':
      if (origin.root.kind !== 'chat') {
        return pipelineSource(origin.root.executionId, null, page);
      }
      return task === null
        ? { availability: 'deleted', target: null }
        : chatSource(task, origin.root.chatId, origin.delegationId, page);
    case 'pipeline_agent':
      return pipelineSource(
        origin.executionId,
        {
          jobId: origin.physicalJobId,
          stepId: origin.stepId,
          attempt: origin.attempt,
        },
        page,
      );
    case 'summary': {
      if (task === null) return { availability: 'expired', target: null };
      const snapshot = await page.readSummarySnapshot(task, origin.snapshotId);
      return snapshot === null
        ? { availability: 'expired', target: null }
        : { availability: 'available', target: { kind: 'summary', snapshot } };
    }
  }
}

function viewScopeOf({
  container,
  ledgerId,
}: LedgerBoundScope): LedgerViewScope {
  return container.kind === 'code_worktree'
    ? {
        projectId: container.workspaceId,
        worktreeId: worktreeIdForSavedReference(
          container.workspaceId,
          container.worktreeId,
        ),
      }
    : ledgerViewScopeForContainer(container, ledgerId);
}

interface LedgerSourceResolver {
  readonly source: (
    scope: LedgerBoundScope,
    origin: LedgerOrigin,
  ) => Promise<LedgerViewSource>;
  readonly availability: LedgerSourceAvailabilityOverride;
}

export function createLedgerSourceResolver(
  stores: LedgerSourceStores,
): LedgerSourceResolver {
  const pages = new WeakMap<object, LedgerSourcePage>();
  const pageFor = (key: object): LedgerSourcePage => {
    let page = pages.get(key);
    if (page === undefined) pages.set(key, (page = openPage(stores)));
    return page;
  };
  return {
    source: async (scope, origin) =>
      resolveSource(viewScopeOf(scope), origin, openPage(stores)),
    availability: async ({ scope, subject, stored, page }) => {
      if (
        subject.kind === 'search_item' &&
        (ledgerSourceKindOfOrigin(subject.origin) !== 'chat' ||
          scope.container.kind === 'global')
      )
        return stored;
      const origin =
        subject.kind === 'entry' ? subject.entry.origin : subject.origin;
      try {
        return (await resolveSource(viewScopeOf(scope), origin, pageFor(page)))
          .availability;
      } catch {
        return stored;
      }
    },
  };
}
