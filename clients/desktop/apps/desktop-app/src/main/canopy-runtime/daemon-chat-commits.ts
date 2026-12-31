import type {
  ChatStateChange,
  ChatStateChangedEvent,
} from '@canopy/desktop-shared/types';
import type { BotRegistryStore } from '@canopy/core-runtime/node/bots/registry-store';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { readChatScopeCommittedAt } from '../lib/chat-scope-commit-time';
import { logMainProcessWarn } from '../lib/main-process-logging';

export interface DaemonChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

export interface DaemonChatCommit extends DaemonChatScope {
  readonly chatIds: readonly string[];
  readonly changeTypes: readonly ChatStateChange['type'][];
  readonly event: ChatStateChangedEvent;
}

export type DaemonChatCatchUpReason = 'started' | 'reconnected' | 'missed';

export interface DaemonChatCatchUp extends DaemonChatScope {
  readonly reason: DaemonChatCatchUpReason;
  readonly committedAt: number | null;
}

export interface DaemonChatCommitStep {
  readonly name: string;
  onCommit(commit: DaemonChatCommit): void | Promise<void>;
  readonly onCatchUp?: (scope: DaemonChatCatchUp) => void | Promise<void>;
}

export interface DaemonChatCommitFeed {
  opened(): void;
  commit(event: ChatStateChangedEvent): void;
  lost(): void;
}

export interface DaemonChatCommitListener extends DaemonChatCommitFeed {
  register(step: DaemonChatCommitStep): () => void;
}

export interface ListedDaemonChatScopes {
  readonly scopes: readonly DaemonChatScope[];
  readonly missing?: string;
}

export type DaemonChatScopeList =
  | readonly DaemonChatScope[]
  | ListedDaemonChatScopes;

export function listedScopes(
  list: DaemonChatScopeList,
): ListedDaemonChatScopes {
  return 'scopes' in list ? list : { scopes: list };
}

export interface DaemonChatCommitListenerOptions {
  readonly listScopes?: () => Promise<DaemonChatScopeList>;
  readonly committedAt?: (scope: DaemonChatScope) => Promise<number | null>;
  readonly now?: () => number;
  readonly warn?: (message: string, error: unknown) => void;
  readonly retryDelayMs?: number;
}

const CATCH_UP_SLACK_MS = 5_000;
const CATCH_UP_RETRY_MS = 30_000;

export interface DaemonChatBotHomesSource {
  readonly labs: () => Promise<{
    readonly ready: boolean;
    readonly experiments: readonly { id: string; enabled: boolean }[];
  }>;
  readonly store: () => Promise<BotRegistryStore>;
}

const electronBotHomes: DaemonChatBotHomesSource = {
  labs: async () =>
    (await import('../services/labs-experiments-runtime'))
      .getLabsExperimentsService()
      .getSnapshot(),
  store: async () =>
    (await import('../bots/store-runtime')).getBotRegistryStore(),
};
let botHomes = electronBotHomes;
let loggedMissing: string | undefined;

export function setDaemonChatBotHomesForTests(
  replacement?: DaemonChatBotHomesSource,
): void {
  botHomes = replacement ?? electronBotHomes;
}

async function customBotHomes(): Promise<
  { readonly projectIds: readonly string[] } | { readonly missing: string }
> {
  const labs = await botHomes.labs();
  if (!labs.ready)
    return { missing: 'Labs are not known yet, so custom Bots are not' };
  if (!labs.experiments.some(({ id, enabled }) => id === 'bots' && enabled))
    return { projectIds: [] };
  const store = await botHomes.store();
  const { readBotRegistryLoadState } =
    await import('@canopy/core-runtime/node/bots/registry-store');
  const { status } = await readBotRegistryLoadState(store, APP_ADVISOR_BOT_ID, {
    readOnly: true,
  });
  if (status !== 'loaded' && status !== 'healthy-absent')
    return {
      missing: `The Bot file is ${status}, so custom Bots are not known`,
    };
  return {
    projectIds: store
      .snapshot()
      .filter(
        ({ botId, deletedAt }) =>
          deletedAt === null && botId !== APP_ADVISOR_BOT_ID && isBotId(botId),
      )
      .map(({ botId }) => projectIdForBotId(botId)),
  };
}

export async function readDaemonChatScopes({
  complete = false,
}: {
  readonly complete?: boolean;
} = {}): Promise<ListedDaemonChatScopes> {
  const { readAllSidebarItems } = await import('../lib/sidebar-items');
  const { readWorkEntriesFile } =
    await import('../lib/cowork-work-entries-file');
  const { items, stale } = await readAllSidebarItems();
  if (complete && stale) throw new Error('The workspace list is out of date.');
  const scopes: DaemonChatScope[] = [];
  const listed = new Set<string>();
  const add = (scope: DaemonChatScope): void => {
    const key = JSON.stringify([scope.workspaceId, scope.worktreeId]);
    if (listed.has(key)) return;
    listed.add(key);
    scopes.push(scope);
  };
  const addEntries = async (workspaceId: string): Promise<void> => {
    try {
      const { entries } = await readWorkEntriesFile(workspaceId);
      for (const entry of entries) add({ workspaceId, worktreeId: entry.id });
    } catch (error) {
      if (complete) throw error;
      logMainProcessWarn(
        '[daemon-chat-commits] Could not list a workspace for catch-up',
        error,
      );
    }
  };
  for (const item of items) {
    if (item.type === 'cowork') await addEntries(item.id);
    else
      for (const { uuid } of item.worktrees)
        add({ workspaceId: item.id, worktreeId: uuid });
  }
  await addEntries(APP_ADVISOR_PROJECT_ID);
  add({
    workspaceId: APP_ADVISOR_PROJECT_ID,
    worktreeId: BOT_PRIMARY_SCOPE_ID,
  });
  let bots: Awaited<ReturnType<typeof customBotHomes>>;
  try {
    bots = await customBotHomes();
  } catch (error) {
    if (complete) throw error;
    bots = {
      missing: `Custom Bots could not be read (${
        error instanceof Error ? error.message : 'unknown error'
      })`,
    };
  }
  if ('missing' in bots) {
    if (complete) throw new Error(`${bots.missing}.`);
    if (loggedMissing !== bots.missing)
      logMainProcessWarn(
        `[daemon-chat-commits] ${bots.missing}; their homes are listed later`,
        undefined,
      );
    loggedMissing = bots.missing;
    return { scopes, missing: bots.missing };
  }
  loggedMissing = undefined;
  for (const projectId of bots.projectIds)
    add({ workspaceId: projectId, worktreeId: BOT_PRIMARY_SCOPE_ID });
  return { scopes };
}

export async function listDaemonChatScopes({
  complete = false,
}: { readonly complete?: boolean } = {}): Promise<readonly DaemonChatScope[]> {
  return (await readDaemonChatScopes({ complete })).scopes;
}

function changedChatId(change: ChatStateChange): string | undefined {
  switch (change.type) {
    case 'tab.upserted':
      return change.tab.id;
    case 'tab.removed':
    case 'tab.metadata_patched':
      return change.tabId;
    case 'tab.order_changed':
    case 'tab.active_changed':
      return undefined;
    case 'pending_question.upserted':
      return change.question.chatId;
    case 'archive.upserted':
      return change.archive.chatId;
    default:
      return change.chatId;
  }
}

export function createDaemonChatCommitListener(
  options: DaemonChatCommitListenerOptions = {},
): DaemonChatCommitListener {
  const listScopes =
    options.listScopes ??
    ((): Promise<DaemonChatScopeList> => readDaemonChatScopes());
  const readCommittedAt =
    options.committedAt ??
    (({ workspaceId, worktreeId }): Promise<number | null> =>
      readChatScopeCommittedAt({ projectId: workspaceId, worktreeId }));
  const now = options.now ?? Date.now;
  const warn = options.warn ?? logMainProcessWarn;
  const retryDelayMs = options.retryDelayMs ?? CATCH_UP_RETRY_MS;

  const steps = new Set<DaemonChatCommitStep>();
  const revisions = new Map<string, number>();
  let everOpened = false;
  let completeUntil: number | undefined;
  let resumeFrom: number | undefined;
  let passes: Promise<void> = Promise.resolve();
  let waiting: { since: number | undefined } | undefined;

  const run = async (
    step: DaemonChatCommitStep,
    work: () => void | Promise<void>,
  ): Promise<void> => {
    try {
      await work();
    } catch (error) {
      warn(`[daemon-chat-commits] The ${step.name} step failed`, error);
    }
  };

  const catchUpScope = async (
    scope: DaemonChatCatchUp,
    only?: DaemonChatCommitStep,
  ): Promise<void> => {
    for (const step of Array.from(steps)) {
      if (!step.onCatchUp || (only && step !== only)) continue;
      await run(step, () => step.onCatchUp?.(scope));
    }
  };

  let retry:
    | {
        since: number | undefined;
        only: DaemonChatCommitStep | undefined;
        reason: DaemonChatCatchUpReason;
        readonly done: Set<string>;
      }
    | undefined;
  const again = (
    reason: DaemonChatCatchUpReason,
    since: number | undefined,
    only: DaemonChatCommitStep | undefined,
    done: ReadonlySet<string>,
  ): void => {
    if (retry) {
      retry.since =
        retry.since === undefined || since === undefined
          ? undefined
          : Math.min(retry.since, since);
      if (retry.only !== only) retry.only = undefined;
      if (reason === 'reconnected') retry.reason = 'reconnected';
      for (const key of Array.from(retry.done))
        if (!done.has(key)) retry.done.delete(key);
      return;
    }
    const waiting = { reason, since, only, done: new Set(done) };
    retry = waiting;
    const timer = setTimeout(() => {
      retry = undefined;
      queuePass(waiting.reason, waiting.since, waiting.only, waiting.done);
    }, retryDelayMs);
    timer.unref?.();
  };

  const runPass = async (
    reason: DaemonChatCatchUpReason,
    since: number | undefined,
    only?: DaemonChatCommitStep,
    done: ReadonlySet<string> = new Set(),
  ): Promise<void> => {
    const wanted = Array.from(steps).some(
      (step) => step.onCatchUp && (!only || step === only),
    );
    if (!wanted) return;
    let listed: ListedDaemonChatScopes;
    try {
      listed = listedScopes(await listScopes());
    } catch (error) {
      warn(
        '[daemon-chat-commits] Catch-up could not list the chat scopes; it runs again',
        error,
      );
      again(reason, since, only, done);
      return;
    }
    const seen = new Set(done);
    for (const { workspaceId, worktreeId } of listed.scopes) {
      const key = JSON.stringify([workspaceId, worktreeId]);
      if (seen.has(key)) continue;
      seen.add(key);
      let committedAt: number | null = null;
      try {
        committedAt = await readCommittedAt({ workspaceId, worktreeId });
        if (committedAt === null) continue;
        if (since !== undefined && committedAt < since) continue;
      } catch {}
      await catchUpScope(
        { workspaceId, worktreeId, reason, committedAt },
        only,
      );
    }
    if (listed.missing !== undefined) again(reason, since, only, seen);
  };

  const queuePass = (
    reason: DaemonChatCatchUpReason,
    since: number | undefined,
    only?: DaemonChatCommitStep,
    done?: ReadonlySet<string>,
  ): void => {
    passes = passes.then(() => runPass(reason, since, only, done));
  };

  return {
    register: (step): (() => void) => {
      steps.add(step);
      if (everOpened && step.onCatchUp) queuePass('started', undefined, step);
      return (): void => {
        steps.delete(step);
      };
    },
    opened: (): void => {
      const since =
        resumeFrom === undefined ? undefined : resumeFrom - CATCH_UP_SLACK_MS;
      const reason = everOpened ? 'reconnected' : 'started';
      everOpened = true;
      resumeFrom = undefined;
      completeUntil = now();
      revisions.clear();
      if (waiting) {
        if (waiting.since !== undefined && since !== undefined)
          waiting.since = Math.min(waiting.since, since);
        else waiting.since = undefined;
        return;
      }
      const pass = { since };
      waiting = pass;
      passes = passes.then(() => {
        waiting = undefined;
        return runPass(reason, pass.since);
      });
    },
    commit: (event): void => {
      const { projectId: workspaceId, worktreeId } = event;
      const key = JSON.stringify([workspaceId, worktreeId]);
      const delivered = revisions.get(key);
      revisions.set(key, event.revision);
      const occurredAt = Date.parse(event.occurredAt);
      if (Number.isFinite(occurredAt))
        completeUntil = Math.max(completeUntil ?? occurredAt, occurredAt);
      const chatIds = new Set<string>();
      for (const change of event.changes) {
        const chatId = changedChatId(change);
        if (chatId !== undefined) chatIds.add(chatId);
      }
      const commit: DaemonChatCommit = {
        workspaceId,
        worktreeId,
        chatIds: Array.from(chatIds),
        changeTypes: Array.from(new Set(event.changes.map(({ type }) => type))),
        event,
      };
      for (const step of Array.from(steps))
        void run(step, () => step.onCommit(commit));
      if (delivered !== undefined && event.baseRevision > delivered) {
        const committedAt = Number.isFinite(occurredAt) ? occurredAt : null;
        passes = passes.then(() =>
          catchUpScope({
            workspaceId,
            worktreeId,
            reason: 'missed',
            committedAt,
          }),
        );
      }
    },
    lost: (): void => {
      resumeFrom ??= completeUntil;
    },
  };
}

const listener = createDaemonChatCommitListener();

export const daemonChatCommitFeed: DaemonChatCommitFeed = listener;

export function registerDaemonChatCommitStep(
  step: DaemonChatCommitStep,
): () => void {
  return listener.register(step);
}
