import { stat } from 'node:fs/promises';
import {
  CanopyClientError,
  createCanopyEventSubscription,
} from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CORE_CHAT_TURN_EVENT_FAMILY } from '@canopy/core-runtime/node/chat/host/turn-frames';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  CORE_CHAT_SCOPE_GRANTS,
  CORE_CHAT_TURN_RUN_AUDIT_GRANTS,
  CORE_CHAT_TURN_RUN_AUDIT_LIST_OLLAMA_REVISION,
  CORE_CHAT_TURN_RUN_AUDIT_LIST_PAYER_REVISION,
  CORE_CHAT_TURN_RUN_AUDIT_MAX_RUNS,
  CORE_CHAT_TURN_RUN_CHANGED_EVENT,
  CoreChatTurnRunChangedPayloadSchema,
  type CoreChatTurnRunAuditFrame,
  type CoreChatTurnRunAuditFramesResult,
} from '@canopy/protocol/canopy-core';
import {
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isErrnoException } from '../lib/type-guards';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  endedDaemonRun,
  type DaemonChatTurnImport,
  type EndedDaemonRun,
} from '../observability/daemon-chat-turn';
import type { ObservabilityService } from '../observability/service';
import {
  DAEMON_CHAT_READS_CLIENT,
  openDaemonChatSession,
  resolveDaemonChatRoute,
} from './daemon-chat-session';
import type { ElectronDaemonClient } from './electron-daemon-host';
import type {
  DaemonChatTurnAuditCalls,
  DaemonChatTurnAuditImport,
  DaemonChatTurnAuditImportOptions,
} from './turn-audit-types';

export const DAEMON_CHAT_TURN_AUDIT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const FOLLOW_RETRY_MS = 5_000;
const SYNC_RETRY_MS = 60_000;
const RATE_LIMIT_MAX_AGE_MS = 10 * 60_000;

export type {
  DaemonChatTurnAuditCalls,
  DaemonChatTurnAuditImport,
  DaemonChatTurnAuditImportOptions,
} from './turn-audit-types';

const chatOf = ({ scope }: EndedDaemonRun): string =>
  JSON.stringify([scope.workspaceId, scope.worktreeId, scope.chatId]);

export function createDaemonChatTurnAuditImport(
  options: DaemonChatTurnAuditImportOptions,
): DaemonChatTurnAuditImport {
  const { calls } = options;
  const now = options.now ?? Date.now;

  const framesOf = async (
    run: EndedDaemonRun,
  ): Promise<CoreChatTurnRunAuditFrame[]> => {
    const frames: CoreChatTurnRunAuditFrame[] = [];
    let after: number | null = 0;
    while (after !== null) {
      const page: CoreChatTurnRunAuditFramesResult = await calls.frames(
        run.turnRunId,
        after,
      );
      frames.push(...page.frames);
      if (page.next !== null && page.next <= after)
        throw new Error('The daemon sent the same page of a turn again.');
      after = page.next;
    }
    const oldest = now() - RATE_LIMIT_MAX_AGE_MS;
    return frames.filter(
      ({ atMs, payload }) =>
        atMs >= oldest ||
        typeof payload !== 'object' ||
        payload === null ||
        Reflect.get(payload, 'type') !== 'rate_limit_event',
    );
  };

  const take = async (run: EndedDaemonRun): Promise<void> => {
    const frames = await framesOf(run);
    const exists = await options.worktreeExists(run);
    const written = await options.observability().recordDaemonChatTurn({
      run,
      frames,
      start: exists
        ? await options.chatFacts(run)
        : { originalUserText: '', isStandalone: false },
      usageOnly: !exists,
    });
    if (!written) throw new Error('The audit entry is not on disk yet.');
    const { acknowledged } = await calls.ack(run.turnRunId);
    if (!acknowledged.includes(run.turnRunId))
      throw new Error('The daemon kept the record of a turn.');
  };

  const pass = async (): Promise<boolean> => {
    let complete = true;
    const held = new Set<string>();
    for (;;) {
      const { runs } = await calls.list();
      let confirmed = 0;
      for (const each of runs) {
        const run = endedDaemonRun(each);
        if (!run || held.has(chatOf(run))) continue;
        try {
          await take(run);
          confirmed += 1;
        } catch (error) {
          complete = false;
          held.add(chatOf(run));
          options.onError?.(error);
        }
      }
      if (runs.length < CORE_CHAT_TURN_RUN_AUDIT_MAX_RUNS || confirmed === 0)
        return complete;
    }
  };

  let running: Promise<boolean> | undefined;
  let again = false;
  const sync = (): Promise<boolean> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async (): Promise<boolean> => {
      try {
        let complete = false;
        do {
          again = false;
          complete = await pass();
        } while (again);
        return complete;
      } catch (error) {
        options.onError?.(error);
        return false;
      } finally {
        running = undefined;
      }
    })();
    return running;
  };
  return { sync };
}

const auditSession = (): Promise<ElectronDaemonClient> =>
  openDaemonChatSession('electron-main:chat-turn-audit', [
    CORE_CHAT_TURN_RUN_AUDIT_GRANTS.host,
  ]);

export function daemonChatTurnAuditCalls(
  session: () => Promise<
    Pick<ElectronDaemonClient, 'manifest' | 'query' | 'instruction'>
  > = auditSession,
): DaemonChatTurnAuditCalls {
  return {
    list: async () => {
      const operation = 'core.chat.turn.run.audit.list';
      const client = await session();
      const served = client.manifest.schemaRevisions?.get(operation) ?? 1;
      const revision = (
        [
          CORE_CHAT_TURN_RUN_AUDIT_LIST_PAYER_REVISION,
          CORE_CHAT_TURN_RUN_AUDIT_LIST_OLLAMA_REVISION,
        ] as const
      ).find((known) => served >= known);
      return client.query(
        operation,
        revision === undefined ? {} : { revision },
      );
    },
    frames: async (turnRunId, after) =>
      (await session()).query('core.chat.turn.run.audit.frames', {
        turnRunId,
        after,
      }),
    ack: async (turnRunId) =>
      (await session()).instruction('core.chat.turn.run.audit.ack', {
        turnRunIds: [turnRunId],
      }),
  };
}

async function folderExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (
      isErrnoException(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return false;
    throw error;
  }
}

const isWorkflowChatScope = (
  workspaceId: string,
  worktreeId: string,
): boolean =>
  workspaceId === PIPELINE_EDITOR_PROJECT_ID &&
  isWorkflowAssistantScopeId(worktreeId);

export type WorkflowScopeExists = (scopeId: string) => Promise<boolean>;

export async function daemonTurnWorktreeExists(
  run: Pick<EndedDaemonRun, 'scope'>,
  workflowExists?: WorkflowScopeExists,
): Promise<boolean> {
  const { workspaceId, worktreeId } = run.scope;
  if (worktreeId === COWORK_HOME_WORKTREE_ID && isCoworkWorkspace(workspaceId))
    return true;
  if (isWorkflowChatScope(workspaceId, worktreeId)) {
    if (!workflowExists)
      throw new Error('Whether the workflow still exists is not known.');
    return workflowExists(worktreeId);
  }
  const { terminalWorktreeExists } = await import('../terminal/persistence');
  const exists = await terminalWorktreeExists(
    workspaceId,
    worktreeIdForSavedReference(workspaceId, worktreeId),
  );
  if (exists !== true && isBotProjectId(workspaceId)) {
    const { resolveWorktreeCwd } = await import('../lib/resolve-worktree');
    return folderExists(resolveWorktreeCwd(workspaceId, worktreeId));
  }
  if (exists === null)
    throw new Error('Whether the worktree still exists is not known.');
  return exists;
}

async function promptOf({
  scope,
  userMessageId,
}: EndedDaemonRun): Promise<string> {
  if (userMessageId === null) return '';
  const client = await openDaemonChatSession(DAEMON_CHAT_READS_CLIENT, [
    'core.chat.read',
    ...(isWorkflowChatScope(scope.workspaceId, scope.worktreeId)
      ? [CORE_CHAT_SCOPE_GRANTS.host]
      : []),
  ]);
  try {
    const { messages } = await client.query('core.chat.transcript.page', {
      scope,
    });
    const blocks = messages.find(({ id }) => id === userMessageId)?.blocks;
    for (const block of blocks ?? []) {
      if (typeof block !== 'object' || block === null) continue;
      const text: unknown = Reflect.get(block, 'text');
      if (Reflect.get(block, 'type') === 'text' && typeof text === 'string')
        return text;
    }
    return '';
  } catch (error) {
    if (
      error instanceof CanopyClientError &&
      (error.payload.kind === 'not_found' ||
        error.payload.kind === 'failed_precondition')
    )
      return '';
    throw error;
  }
}

async function chatFactsOf(
  run: EndedDaemonRun,
): Promise<DaemonChatTurnImport['start']> {
  const originalUserText = await promptOf(run);
  const { workspaceId } = run.scope;
  if (isCoworkWorkspace(workspaceId))
    return {
      originalUserText,
      isStandalone: true,
      standaloneProjectId: workspaceId,
    };
  const { resolveUsageChatScope } = await import('../lib/worktree-chat-turn');
  return {
    originalUserText,
    isStandalone: false,
    ...(await resolveUsageChatScope({
      projectId: workspaceId,
      isCoworkChat: false,
    })),
  };
}

export function followDaemonChatTurnAudits(
  observability: () => Pick<
    ObservabilityService,
    'noteDaemonChatTurnStarted' | 'recordDaemonChatTurn'
  >,
  workflowExists: WorkflowScopeExists,
  route: () => AgentHostRoute = resolveDaemonChatRoute(
    DAEMON_CHAT_TURN_AUDIT_PLATFORMS,
  ),
): () => void {
  const stop = new AbortController();
  const audit = createDaemonChatTurnAuditImport({
    calls: daemonChatTurnAuditCalls(),
    observability,
    worktreeExists: (run) => daemonTurnWorktreeExists(run, workflowExists),
    chatFacts: chatFactsOf,
    onError: (error) => {
      logMainProcessWarn("Couldn't record a chat turn's usage yet.", {
        error: error instanceof Error ? error.name : 'unknown',
      });
    },
  });
  let retryAt: number | undefined;
  const sync = async (): Promise<void> => {
    if (stop.signal.aborted) return;
    retryAt = undefined;
    if (!(await audit.sync())) retryAt = Date.now() + SYNC_RETRY_MS;
  };
  const subscription = createCanopyEventSubscription({
    families: [`${CORE_CHAT_TURN_EVENT_FAMILY}.run`],
    signal: stop.signal,
    snapshot: () => {
      void sync();
      return Promise.resolve(null);
    },
    handle: (delivery) => {
      if (delivery.kind === 'gap') void sync();
      else if (delivery.event.name === CORE_CHAT_TURN_RUN_CHANGED_EVENT) {
        const changed = CoreChatTurnRunChangedPayloadSchema.safeParse(
          delivery.event.payload,
        );
        if (changed.success && changed.data.phase === 'accepted')
          observability().noteDaemonChatTurnStarted(changed.data.turnRunId);
        else void sync();
      }
      return Promise.resolve();
    },
  });
  let attached: ElectronDaemonClient | null = null;
  let attaching = false;
  const follow = async (): Promise<void> => {
    if (stop.signal.aborted || attaching || route() !== 'daemon') return;
    if (retryAt !== undefined && Date.now() >= retryAt) void sync();
    const authority = attached?.identity.authorityId;
    if (
      attached &&
      !attached.signal.aborted &&
      authority &&
      subscription.state(authority) === 'open'
    )
      return;
    attaching = true;
    try {
      const client = await openDaemonChatSession(
        'electron-main:chat-turn-audit-events',
        ['core.events.read'],
      );
      attached = client;
      await subscription.attach(client);
      void sync();
    } catch {
    } finally {
      attaching = false;
    }
  };
  const timer = setInterval(() => void follow(), FOLLOW_RETRY_MS);
  timer.unref?.();
  void follow();
  return () => {
    clearInterval(timer);
    stop.abort();
    void subscription.close();
  };
}
