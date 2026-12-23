import { randomUUID } from 'node:crypto';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  createLabsChoicesBotsGate,
  type LabsChoicesBotsGate,
} from '@canopy/core-runtime/node/bots/labs-gate';
import { createSavedLocalProjectExists } from '@canopy/core-runtime/node/bots/saved-projects';
import type { BotPinScopeSource } from '@canopy/core-runtime/node/bots/registry-store';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { readWorkspaceConfigDetailedFromDataRoot } from './telemetry-sync/data-root-readers';
import {
  createCoreBotsLegacyMigrationModule,
  LegacyTaskMigrationHostUnavailableError,
  type CoreBotsLegacyMigrationHost,
} from '@canopy/core-runtime/node/bots/legacy-task-migration';
import {
  createCoreBotsModule,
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
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly brandInternalName?: string;
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly provisionPrimaryDeadlineMs?: number;
  /** Absent only while main owns chats. A missing host must fail the write. */
  readonly getChatRepository?: () => ChatStateV2Repository | undefined;
}

type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];

/** Read and reconcile every live role in one trusted chat transaction. */
async function writePrimaryTab(
  options: DaemonBotsModuleOptions,
  botId: BotId,
  tabId: string,
  assertCurrent: () => void,
): Promise<void> {
  const repository = options.getChatRepository?.();
  if (!repository) throw new Error('The daemon chat state host is not ready.');
  const projectId = projectIdForBotId(botId);
  const scope = { projectId, worktreeId: BOT_PRIMARY_SCOPE_ID };
  await assertDerivedChatStorageConfined(options.dataRoot, {
    workspaceId: projectId,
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
  readonly gate: LabsChoicesBotsGate;
  readonly provisionPrimary?: (
    bot: BotRecord,
    signal: AbortSignal,
  ) => Promise<void>;
}

/**
 * Composes B1's core Bots registry/home/settings module and exposes its
 * handles so `bots-monitors-proposals.ts` shares the single registry store,
 * visibility projection, home service, Labs gate, and event stream.
 */
export function createDaemonBotsCore(
  options: DaemonBotsModuleOptions,
): DaemonBotsCoreBundle {
  const deadlineMs =
    options.provisionPrimaryDeadlineMs ?? BOT_PROVISION_PRIMARY_DEADLINE_MS;
  const gate = createLabsChoicesBotsGate(options.dataRoot);
  const provisionPrimary = options.owner
    ? async (bot: BotRecord, signal: AbortSignal): Promise<void> => {
        const owner = options.owner;
        // Headless/CLI/standalone callers without a connected desktop owner
        // (or an owner that does not advertise `owner.bots.provisionPrimary`)
        // skip eager primary provisioning here; Electron main's lazy
        // `ensureBotPrimaryReady` repairs the primary chat when opened.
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

  const core = createCoreBotsModule({
    dataRoot: options.dataRoot,
    isEnabled: gate.isEnabled,
    refreshEnabled: gate.refresh,
    projectExists: createSavedLocalProjectExists(options.dataRoot),
    pinScope: savedProjectOwnerSource(options.dataRoot),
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
    ...(provisionPrimary ? { provisionPrimary } : {}),
  });

  return {
    core,
    gate,
    ...(provisionPrimary ? { provisionPrimary } : {}),
  };
}

/**
 * CAN-10694: a pinned project's owner from its saved workspace.json, as
 * main reads it; unreadable or malformed is unknown, so the pin stays. The
 * daemon has no membership list (`memberships` unknown).
 */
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

/**
 * Core-daemon Bots registry, placement, settings, and change-stream module
 * (CAN-9910, Slice B1). Reads the Labs choice file directly under `dataRoot`
 * and delegates post-create primary chat provisioning back to Electron main
 * through the owner host-request channel when an owner is connected.
 */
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

/**
 * Core-daemon legacy Orchestrator task migration module (CAN-9910, Slice B3a).
 * Shares B1's Bot registry, home, visibility, and Labs gate while bridging
 * work-entry/archive/primary checks through the proven desktop owner channel.
 */
export function createDaemonBotsLegacyMigrationModule(
  options: DaemonBotsLegacyMigrationModuleOptions,
): RuntimeModule {
  const deadlineMs =
    options.ownerRequestDeadlineMs ?? BOT_PROVISION_PRIMARY_DEADLINE_MS;
  const archiveDeadlineMs =
    options.archiveDeadlineMs ?? BOT_LEGACY_MIGRATION_ARCHIVE_DEADLINE_MS;
  const owner = options.owner;

  const host: CoreBotsLegacyMigrationHost | undefined = owner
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
        ensurePrimary: async (botId) => {
          const answer = await raiseLegacyMigrationOwner(
            owner,
            { action: 'owner.bots.legacyMigration.ensurePrimary', botId },
            deadlineMs,
          );
          if (answer.kind !== 'bots.legacyMigration.ensurePrimary') {
            throw new Error(
              'Unexpected owner response for owner.bots.legacyMigration.ensurePrimary.',
            );
          }
        },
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
