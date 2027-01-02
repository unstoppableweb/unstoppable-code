import { randomUUID } from 'node:crypto';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { CommitBotFirstTask } from './bots-first-task';
import {
  botAnswersWithoutApp,
  type AnswerBotWithoutApp,
  type BotLocalServices,
} from './bots-no-app';
import {
  assertDerivedChatStorageConfined,
  DerivedChatStorageConfinementTransientError,
} from './chat-host-reads';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createLabsChoicesBotsGate,
  type LabsChoicesBotsGate,
} from '@canopy/core-runtime/node/bots/labs-gate';
import { createSavedLocalProjectExists } from '@canopy/core-runtime/node/bots/saved-projects';
import type { BotBrowserProfileHost } from '@canopy/core-runtime/node/bots/browser-profile-setting';
import { createDaemonBotBrowserProfileHost } from './bots-browser-profiles';
import {
  BotRegistryError,
  type BotPinScopeSource,
} from '@canopy/core-runtime/node/bots/registry-store';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { readWorkspaceConfigDetailedFromDataRoot } from './telemetry-sync/data-root-readers';
import {
  createCoreBotsLegacyMigrationModule,
  LegacyTaskMigrationHostUnavailableError,
  type CoreBotsLegacyMigrationHost,
} from '@canopy/core-runtime/node/bots/legacy-task-migration';
import {
  createCoreBotsModule,
  type BotModeReader,
  type CoreBotsModuleResult,
} from '@canopy/core-runtime/node/bots/module';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type BotRecord,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';

const BOT_PROVISION_PRIMARY_SCOPE = 'core:bots';
const BOT_PROVISION_PRIMARY_DEADLINE_MS = 30_000;
const BOT_LEGACY_MIGRATION_ARCHIVE_DEADLINE_MS = 300_000;

export interface DaemonBotsModuleOptions {
  readonly readMode?: BotModeReader;
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly brandInternalName?: string;
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly noApp?: BotLocalServices;
  readonly provisionPrimaryDeadlineMs?: number;
  readonly getChatRepository?: () => ChatStateV2Repository | undefined;
  readonly admitChatScopeWrite?: <T>(
    scope: { readonly projectId: string; readonly worktreeId: string },
    run: () => Promise<T>,
  ) => Promise<T>;
  readonly commitFirstTask?: CommitBotFirstTask;
}

type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];

function homeChatError(
  kind: 'unavailable' | 'failed_precondition',
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      code: 'core.bots.storageFailed',
      message:
        kind === 'unavailable'
          ? "This Bot's chat isn't available right now. Try again in a moment."
          : "This Bot's chat couldn't be opened.",
      details: { reason: 'storage_failed' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function daemonBotChatUnavailable(): CanopyOperationError {
  return homeChatError('unavailable');
}

const HOST_WIDE_FAULTS: ReadonlySet<unknown> = new Set([
  'EDQUOT',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
  'ENOSPC',
  'EROFS',
]);

const ONE_BOT_FAULTS: ReadonlySet<unknown> = new Set([
  'EACCES',
  'EIO',
  'EPERM',
]);

function homeChatFailureKind(
  error: unknown,
): 'unavailable' | 'failed_precondition' {
  let passing = false;
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 8 && typeof current === 'object' && current !== null;
    depth += 1
  ) {
    const code: unknown = Reflect.get(current, 'code');
    if (HOST_WIDE_FAULTS.has(code)) return 'unavailable';
    if (ONE_BOT_FAULTS.has(code)) return 'failed_precondition';
    if (
      current instanceof CanopyOperationError &&
      current.payload.kind === 'unavailable'
    )
      return 'unavailable';
    if (current instanceof DerivedChatStorageConfinementTransientError) {
      passing = true;
      current = current.fsCause;
    } else current = Reflect.get(current, 'cause');
  }
  return passing ? 'unavailable' : 'failed_precondition';
}

async function writeForOneBot(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (error instanceof BotRegistryError) throw error;
    throw homeChatError(homeChatFailureKind(error), error);
  }
}

async function writePrimaryTab(
  options: DaemonBotsModuleOptions,
  botId: BotId,
  tabId: string,
  assertCurrent: () => void,
): Promise<void> {
  const repository = options.getChatRepository?.();
  if (!repository) throw daemonBotChatUnavailable();
  const scope = {
    projectId: projectIdForBotId(botId),
    worktreeId: BOT_PRIMARY_SCOPE_ID,
  };
  const write = (): Promise<void> =>
    reconcilePrimaryTab(options.dataRoot, repository, scope, {
      tabId,
      assertCurrent,
    });
  await writeForOneBot(async () => {
    await (options.admitChatScopeWrite
      ? options.admitChatScopeWrite(scope, write)
      : write());
  });
}

async function reconcilePrimaryTab(
  dataRoot: string,
  repository: ChatStateV2Repository,
  scope: { readonly projectId: string; readonly worktreeId: string },
  {
    tabId,
    assertCurrent,
  }: { readonly tabId: string; readonly assertCurrent: () => void },
): Promise<void> {
  await assertDerivedChatStorageConfined(dataRoot, {
    workspaceId: scope.projectId,
    worktreeId: scope.worktreeId,
  });
  await repository.transactWith(
    scope,
    ({ tabsFile }): ChatMutation[] => {
      assertCurrent();
      const existing = tabsFile.tabs.find((tab) => tab.id === tabId);
      if (existing?.kind === 'file')
        throw new Error('A Primary chat tab cannot use a file tab id.');
      const mutations: ChatMutation[] = [];
      for (const tab of tabsFile.tabs) {
        const primary = tab.id === tabId;
        if (primary === (tab.role === 'primary')) continue;
        const role: 'primary' | null = primary ? 'primary' : null;
        const patch = { title: tab.title, role };
        mutations.push({ type: 'tab.metadata_patched', tabId: tab.id, patch });
      }
      if (!existing) {
        mutations.push({
          type: 'tab.created',
          tab: {
            id: tabId,
            title: 'New chat',
            createdAt: new Date().toISOString(),
            messages: [],
            role: 'primary',
          },
        });
        if (!tabsFile.activeTabId)
          mutations.push({ type: 'tab.active_changed', activeTabId: tabId });
      }
      return mutations;
    },
    {
      source: 'migration',
      mutationId: randomUUID(),
      checkpoint: true,
      chatIds: [tabId],
      trustedPrimaryRoleChange: true,
      beforePublish: assertCurrent,
    },
  );
}

export interface DaemonBotsCoreBundle {
  readonly core: CoreBotsModuleResult;
  readonly answerWithoutApp?: AnswerBotWithoutApp;
  readonly gate: LabsChoicesBotsGate;
  readonly browserProfiles?: BotBrowserProfileHost;
  readonly provisionPrimary?: (
    bot: BotRecord,
    signal: AbortSignal,
  ) => Promise<void>;
}

export function createDaemonBotsCore(
  options: DaemonBotsModuleOptions,
): DaemonBotsCoreBundle {
  const deadlineMs =
    options.provisionPrimaryDeadlineMs ?? BOT_PROVISION_PRIMARY_DEADLINE_MS;
  const gate = createLabsChoicesBotsGate(options.dataRoot);
  const askOwner = options.owner
    ? async (bot: BotRecord, signal: AbortSignal): Promise<void> => {
        const owner = options.owner;
        if (
          !owner ||
          !owner.ownerSubscribed() ||
          !owner.broker.servesOwner(
            'owner.bots.provisionPrimary',
            WORKER_PIPELINE_OWNER_SERVED_REVISIONS[
              'owner.bots.provisionPrimary'
            ],
          )
        ) {
          return;
        }
        let settlement: Awaited<
          ReturnType<PipelineOwnerChannel['broker']['raiseOwner']>
        >;
        try {
          settlement = await owner.broker.raiseOwner(
            {
              requestId: randomUUID(),
              executionId: BOT_PROVISION_PRIMARY_SCOPE,
              jobId: '_run',
              stepId: '_run',
              childExecutionId: null,
              attempt: 0,
              iteration: 0,
              owner: null,
              deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
              request: {
                action: 'owner.bots.provisionPrimary',
                botId: bot.botId,
              },
            },
            AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]),
          );
        } catch (error) {
          if (error instanceof PipelineHostUnavailableError) {
            throw new Error(
              'Desktop owner is unavailable to provision the Bot primary chat.',
            );
          }
          throw error;
        }
        if (settlement.result.status !== 'owner') {
          const message =
            settlement.result.status === 'failure' && settlement.result.message
              ? settlement.result.message
              : 'Desktop owner failed to provision the Bot primary chat.';
          throw new Error(message);
        }
      }
    : undefined;
  const provisionPrimary = options.commitFirstTask
    ? async (bot: BotRecord, signal: AbortSignal): Promise<void> => {
        await core.completePrimary(bot.botId);
        await askOwner?.(bot, signal);
      }
    : askOwner;

  const browserProfiles = options.owner
    ? createDaemonBotBrowserProfileHost(options.owner)
    : undefined;
  const { commitFirstTask } = options;
  const core = createCoreBotsModule({
    dataRoot: options.dataRoot,
    isEnabled: gate.isEnabled,
    refreshEnabled: gate.refresh,
    projectExists: createSavedLocalProjectExists(options.dataRoot),
    pinScope: savedProjectOwnerSource(options.dataRoot),
    ...(options.readMode && { readMode: options.readMode }),
    platform: options.os,
    ...(options.brandInternalName === undefined
      ? {}
      : { brandInternalName: options.brandInternalName }),
    syncDirectory: async (directoryPath) => {
      await flushDirectory(directoryPath, { os: options.os });
    },
    ...(options.getChatRepository && {
      writePrimaryTab: (botId, tabId, assertCurrent): Promise<void> =>
        writePrimaryTab(options, botId, tabId, assertCurrent),
    }),
    ...(commitFirstTask && {
      commitFirstTask: (botId, assertCurrent): Promise<void> =>
        writeForOneBot(() => commitFirstTask(botId, assertCurrent)),
    }),
    ...(provisionPrimary ? { provisionPrimary } : {}),
    ...(browserProfiles ? { browserProfiles } : {}),
  });

  const answerWithoutApp = botAnswersWithoutApp(options, core, gate);
  return {
    core,
    gate,
    ...(options.noApp && { answerWithoutApp }),
    ...(browserProfiles ? { browserProfiles } : {}),
    ...(provisionPrimary ? { provisionPrimary } : {}),
  };
}

function savedProjectOwnerSource(dataRoot: string): BotPinScopeSource {
  return {
    projectOwner: async (projectId): Promise<WorkspaceContext | null> => {
      const detail = await readWorkspaceConfigDetailedFromDataRoot(
        dataRoot,
        projectId,
      );
      if (detail.authority !== 'ok' || detail.ownerMalformed) return null;
      return detail.owner === undefined
        ? { kind: 'personal' }
        : {
            kind: 'organization',
            organizationId: detail.owner.organizationId.toLowerCase(),
          };
    },
  };
}

export function createDaemonBotsModule(
  options: DaemonBotsModuleOptions,
): RuntimeModule {
  return createDaemonBotsCore(options).core.module;
}

export interface DaemonBotsLegacyMigrationModuleOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly botsBundle: DaemonBotsCoreBundle;
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly ownerRequestDeadlineMs?: number;
  readonly archiveDeadlineMs?: number;
}

async function raiseLegacyMigrationOwner(
  owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'> | undefined,
  request: Extract<
    WorkerPipelineOwnerRequest,
    {
      action:
        | 'owner.bots.legacyMigration.readTaskRowState'
        | 'owner.bots.legacyMigration.checkTaskRemovable'
        | 'owner.bots.legacyMigration.readArchivedTask'
        | 'owner.bots.legacyMigration.ensurePrimary'
        | 'owner.bots.legacyMigration.archiveWorkEntry';
    }
  >,
  deadlineMs: number,
): Promise<WorkerPipelineOwnerResult> {
  const revision = WORKER_PIPELINE_OWNER_SERVED_REVISIONS[request.action];
  if (
    !owner ||
    !owner.ownerSubscribed() ||
    !owner.broker.servesOwner(request.action, revision)
  ) {
    throw new LegacyTaskMigrationHostUnavailableError();
  }
  let settlement: Awaited<
    ReturnType<PipelineOwnerChannel['broker']['raiseOwner']>
  >;
  try {
    settlement = await owner.broker.raiseOwner(
      {
        requestId: randomUUID(),
        executionId: BOT_PROVISION_PRIMARY_SCOPE,
        jobId: '_run',
        stepId: '_run',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        request,
      },
      AbortSignal.timeout(deadlineMs),
    );
  } catch (error) {
    if (
      error instanceof PipelineHostUnavailableError ||
      !owner.ownerSubscribed()
    ) {
      throw new LegacyTaskMigrationHostUnavailableError();
    }
    throw error;
  }
  if (settlement.result.status !== 'owner') {
    const message =
      settlement.result.status === 'failure' && settlement.result.message
        ? settlement.result.message
        : `Desktop owner failed request ${request.action}.`;
    throw new Error(message);
  }
  return settlement.result.value;
}

export async function ensureMigrationPrimary(
  {
    owner,
    botsBundle,
  }: Pick<DaemonBotsLegacyMigrationModuleOptions, 'owner' | 'botsBundle'>,
  botId: BotId,
  deadlineMs: number,
): Promise<void> {
  const request = {
    action: 'owner.bots.legacyMigration.ensurePrimary',
    botId,
  } as const;
  try {
    const answer =
      !owner?.ownerSubscribed() && botsBundle.answerWithoutApp
        ? await botsBundle.answerWithoutApp(
            request,
            AbortSignal.timeout(deadlineMs),
          )
        : await raiseLegacyMigrationOwner(owner, request, deadlineMs);
    if (answer.kind !== 'bots.legacyMigration.ensurePrimary') {
      throw new Error(
        'Unexpected owner response for owner.bots.legacyMigration.ensurePrimary.',
      );
    }
  } catch (error) {
    if (error instanceof PipelineHostUnavailableError)
      throw new LegacyTaskMigrationHostUnavailableError();
    throw error;
  }
}

export function createDaemonBotsLegacyMigrationModule(
  options: DaemonBotsLegacyMigrationModuleOptions,
): RuntimeModule {
  const deadlineMs =
    options.ownerRequestDeadlineMs ?? BOT_PROVISION_PRIMARY_DEADLINE_MS;
  const archiveDeadlineMs =
    options.archiveDeadlineMs ?? BOT_LEGACY_MIGRATION_ARCHIVE_DEADLINE_MS;
  const owner = options.owner;

  const canMigrate = owner || options.botsBundle.answerWithoutApp;
  const host: CoreBotsLegacyMigrationHost | undefined = canMigrate
    ? {
        readTaskRowState: async (taskId) => {
          const answer = await raiseLegacyMigrationOwner(
            owner,
            { action: 'owner.bots.legacyMigration.readTaskRowState', taskId },
            deadlineMs,
          );
          if (answer.kind !== 'bots.legacyMigration.readTaskRowState') {
            throw new Error(
              'Unexpected owner response for owner.bots.legacyMigration.readTaskRowState.',
            );
          }
          if (answer.state === 'unreadable') {
            throw new Error('Orchestrator task registry is unreadable.');
          }
          return answer.state;
        },
        checkTaskRemovable: async (taskId) => {
          const answer = await raiseLegacyMigrationOwner(
            owner,
            { action: 'owner.bots.legacyMigration.checkTaskRemovable', taskId },
            deadlineMs,
          );
          if (answer.kind !== 'bots.legacyMigration.checkTaskRemovable') {
            throw new Error(
              'Unexpected owner response for owner.bots.legacyMigration.checkTaskRemovable.',
            );
          }
          return answer.removable;
        },
        readArchivedTask: async (taskId) => {
          const answer = await raiseLegacyMigrationOwner(
            owner,
            { action: 'owner.bots.legacyMigration.readArchivedTask', taskId },
            deadlineMs,
          );
          if (answer.kind !== 'bots.legacyMigration.readArchivedTask') {
            throw new Error(
              'Unexpected owner response for owner.bots.legacyMigration.readArchivedTask.',
            );
          }
          if (answer.outcome.kind === 'none') return null;
          if (answer.outcome.kind === 'unreadable') {
            throw new Error('Archived task container manifest is unreadable.');
          }
          return {
            archivedAt: answer.outcome.archivedAt,
            ...(answer.outcome.lockedAt === undefined
              ? {}
              : { lockedAt: answer.outcome.lockedAt }),
          };
        },
        ensurePrimary: (botId) =>
          ensureMigrationPrimary(options, botId, deadlineMs),
        archiveWorkEntry: async ({ taskId, botId }) => {
          const answer = await raiseLegacyMigrationOwner(
            owner,
            {
              action: 'owner.bots.legacyMigration.archiveWorkEntry',
              taskId,
              botId,
            },
            archiveDeadlineMs,
          );
          if (answer.kind !== 'bots.legacyMigration.archiveWorkEntry') {
            throw new Error(
              'Unexpected owner response for owner.bots.legacyMigration.archiveWorkEntry.',
            );
          }
          return answer.outcome;
        },
      }
    : undefined;

  return createCoreBotsLegacyMigrationModule({
    dataRoot: options.dataRoot,
    isEnabled: options.botsBundle.gate.isEnabled,
    refreshEnabled: options.botsBundle.gate.refresh,
    botsCore: options.botsBundle.core,
    ...(options.botsBundle.provisionPrimary
      ? { provisionPrimary: options.botsBundle.provisionPrimary }
      : {}),
    syncDirectory: async (directoryPath) => {
      await flushDirectory(directoryPath, { os: options.os });
    },
    ...(host ? { host } : {}),
  });
}
