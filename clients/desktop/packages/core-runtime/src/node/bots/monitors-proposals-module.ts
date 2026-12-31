import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import {
  BOT_GRANTS,
  BOT_INSTRUCTION_DEFINITIONS,
  BOT_QUERY_DEFINITIONS,
  BotCreateParamsSchema,
  BotIdSchema,
  BotSetPinsParamsSchema,
  BotUpdateParamsSchema,
  type BotHeldTasksListResult,
  type BotMonitorNotifyParams,
  CORE_BOTS_PROPOSALS_SCHEMA_REVISION,
  CoreChatMessageSendHostSendSchema,
  botProposalSetUpRegistryKey,
  type BotMonitorNotifyResult,
  type BotMonitorStartParams,
  type BotMonitorStartResult,
  type BotMonitorStopParams,
  type BotMonitorStopResult,
  type BotMonitorsListResult,
  type BotProposalAnswerParams,
  type BotProposalAnswerResult,
  type BotProposalCreateParams,
  type BotProposalCreateResult,
  type BotProposalGetParams,
  type BotProposalGetResult,
  type BotProposalView,
  type BotRecord,
  type BotRoutineUndo,
  type BotRoutineUndoEntry,
  type BotRoutineUndoView,
  type BotBrowserProfileSetting,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  botIdForProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  assertBotBrowserProfileSavable,
  type BotBrowserProfileHost,
} from './browser-profile-setting';
import {
  BotDefinitionVersionError,
  BotHomeUnavailableError,
  BotSettingsUnreadableError,
  toCoreBotOperationError,
} from './bot-home';
import { createCoworkProjectMatcher } from './cowork-migration-map';
import type { BotInstructionsIo } from './instructions-change';
import type { CoreBotsModuleResult } from './module';
import {
  BotMonitorError,
  createBotMonitorStore,
  toMonitorStartError,
  type BotMonitorStore,
} from './monitor-store';
import {
  botMonitorBatchMessage,
  botMonitorHiddenContextText,
  createBotMonitorService,
  type BotMonitorDestination,
  type BotMonitorService,
  type BotMonitorTimer,
} from './monitors';
import {
  createBotProposalNoticeDelivery,
  type BotProposalBriefPort,
  type BotProposalNoticeDelivery,
  type BotProposalNoticeDeliveryOutcome,
  type BotProposalNoticeMessage,
} from './proposal-notices';
import {
  BotProposalAdmissionError,
  BotProposalError,
  createBotProposalStore,
  toProposalOperationError,
  type BotProposalRecord,
  type BotProposalStore,
  type BotProposer,
} from './proposal-store';
import { buildBotProposalView } from './proposal-view';
import {
  createBotProposalService,
  runBotProposalAnswer,
  newBotProposalId,
  type BotProposalRuntime,
  type BotProposalService,
  type BotProposalServiceDependencies,
} from './proposals';
import {
  botArchiveLifecycle,
  BotRegistryError,
  botRegistryReceiptScope,
  isBotProvisionable,
  LOCAL_DESKTOP_RECEIPT_PRINCIPAL,
  withBotRegistryFileLock,
  writeBotFileAtomically,
  type BotCreateInput,
  type BotRegistryReceipt,
} from './registry-store';
import {
  createBotTaskResultDelivery,
  type AppendOutcome,
  type BotTaskResultDelivery,
  type ChatStorage,
  type TaskChatRef,
  type TurnRead,
} from './task-result-delivery';
import type {
  BotWakeCheckChange,
  BotWakeCheckIo,
  BotWakeCheckRoutine,
  BotWakeCheckWriteOutcome,
} from './wake-check';

export const CORE_BOTS_B2_QUERY_DEFINITIONS = {
  'core.bots.monitors.list': BOT_QUERY_DEFINITIONS['core.bots.monitors.list'],
  'core.bots.heldTasks.list': BOT_QUERY_DEFINITIONS['core.bots.heldTasks.list'],
  'core.bots.proposals.get': BOT_QUERY_DEFINITIONS['core.bots.proposals.get'],
} as const;

export const CORE_BOTS_B2_INSTRUCTION_DEFINITIONS = {
  'core.bots.monitors.start':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.monitors.start'],
  'core.bots.monitors.stop':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.monitors.stop'],
  'core.bots.monitors.notify':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.monitors.notify'],
  'core.bots.proposals.create':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.proposals.create'],
  'core.bots.proposals.answer':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.proposals.answer'],
} as const;

export const CORE_BOTS_B2_PEER_CALLER_GRANTS = [
  BOT_GRANTS.monitorsWrite,
] as const;

export const CORE_BOTS_B2_OWNER_GRANTS = [BOT_GRANTS.monitorsWrite] as const;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

const BOT_MONITOR_HIDDEN_CONTEXT_MAX =
  CoreChatMessageSendHostSendSchema.shape.hiddenContext.unwrap().shape.text
    .maxLength;

export interface CoreBotsWakeCheckHost {
  read(automationId: string, botId: BotId): Promise<BotWakeCheckRoutine | null>;
  readCard(
    automationId: string,
  ): Promise<{ name: string; ifCommand: string | null } | null>;
  write(
    change: Pick<
      BotWakeCheckChange,
      'automationId' | 'botId' | 'ifCommand' | 'base'
    >,
  ): Promise<{
    outcome:
      | BotWakeCheckWriteOutcome
      | 'experiment_off'
      | 'unknown_bot'
      | 'storage_failed';
    botRevision: number | null;
  }>;
}

export interface CoreBotsTaskResultHost {
  readTurn(
    source: ChatStorage,
    userMessageId: string,
  ): Promise<TurnRead | null>;
  readReplyText(source: ChatStorage, replyId: string): Promise<string>;
  appendPayload(input: {
    readonly task: TaskChatRef;
    readonly source: ChatStorage;
    readonly destination: ChatStorage;
    readonly messageId: string;
    readonly text: string;
    readonly timestamp: number;
  }): Promise<AppendOutcome>;
  keepsUndelivered?(): boolean;
  readonly readBotsEnabled?: () => Promise<boolean>;
}

export interface CoreBotsRoutineUndoHost {
  canResume(
    botId: BotId,
    routineId: string,
  ): Promise<'available' | 'open' | null>;
  restore(
    entry: Omit<BotRoutineUndoEntry, 'undo'> & {
      readonly undo: BotRoutineUndo;
    },
  ): Promise<'done' | 'undo_changed' | 'undo_gone' | 'try_again'>;
}

export interface CoreBotsMonitorsProposalsModuleOptions {
  readonly dataRoot: string;
  readonly isEnabled: () => boolean;
  readonly refreshEnabled?: () => Promise<boolean>;
  readonly botsCore: Pick<
    CoreBotsModuleResult,
    'store' | 'visibility' | 'home' | 'emitEvent' | 'settings'
  >;
  readonly provisionPrimary?: (
    bot: BotRecord,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly brand: {
    readonly displayName: string;
    readonly toolNamespace: string;
  };
  readonly readPrimary: (botId: BotId) => Promise<BotMonitorDestination | null>;
  readonly deliverWatcherMessage: (
    message: BotProposalNoticeMessage,
  ) => Promise<BotProposalNoticeDeliveryOutcome>;
  readonly briefs?: BotProposalBriefPort;
  readonly proposerProjects: (
    proposer: BotProposer,
  ) => Promise<
    readonly { readonly projectId: string; readonly displayName: string }[]
  >;
  readonly readChatArchived: (proposer: BotProposer) => Promise<boolean | null>;
  readonly defaultBotInstructions?: BotInstructionsIo;
  readonly checkProposalAdmission?: (admissionToken: string) => Promise<void>;
  readonly isUnattendedTurn?: (proposer: BotProposer) => Promise<boolean>;
  readonly botRunsElevatedRoutine?: (botId: BotId) => Promise<boolean>;
  readonly whileNoElevatedRoutine?: BotProposalServiceDependencies['whileNoElevatedRoutine'];
  readonly onInstructionsChanged?: (botId: BotId) => Promise<void>;
  readonly wakeChecks?: CoreBotsWakeCheckHost;
  readonly browserProfiles?: BotBrowserProfileHost;
  readonly taskResultHost?: CoreBotsTaskResultHost;
  readonly readHeldTasks?: () => Promise<BotHeldTasksListResult['tasks']>;
  readonly routineUndo?: CoreBotsRoutineUndoHost;
  readonly now?: () => Date;
  readonly log?: (message: string, error?: unknown) => void;
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
  readonly scheduleMonitorBatch?: (
    run: () => void,
    ms: number,
  ) => BotMonitorTimer;
  readonly taskResultReadDelaysMs?: readonly number[];
  readonly taskResultBusyRetryMs?: number;
}

export interface CoreBotsMonitorsProposalsModuleResult {
  readonly module: RuntimeModule;
  readonly monitorStore: BotMonitorStore;
  readonly monitors: BotMonitorService;
  readonly proposalStore: BotProposalStore;
  readonly proposals: BotProposalService;
  readonly notices: BotProposalNoticeDelivery;
  readonly taskResults: BotTaskResultDelivery;
}

function createInProcessBotsProposalRuntime(
  botsCore: Pick<CoreBotsModuleResult, 'store' | 'visibility' | 'home'>,
  provisionPrimary?: (bot: BotRecord, signal: AbortSignal) => Promise<void>,
): BotProposalRuntime {
  const receipt = (
    callerPrincipalId: string,
    idempotencyKey: string | undefined,
    params: { readonly _meta: unknown },
  ): BotRegistryReceipt | undefined => {
    if (idempotencyKey === undefined) return undefined;
    const { _meta: metadata, ...rest } = params;
    void metadata;
    return {
      scope: sha256(`${callerPrincipalId}\0${idempotencyKey}`),
      fingerprint: sha256(stableStringify(rest) ?? 'null'),
    };
  };

  return {
    async query(_method, params) {
      try {
        return { bot: await botsCore.visibility.readVisibleBot(params.botId) };
      } catch (error) {
        throw toCoreBotOperationError(error);
      }
    },
    async instruction(method, params, options) {
      try {
        const key = options.metadata?.idempotencyKey;
        if (method === 'core.bots.create') {
          const parsed = BotCreateParamsSchema.parse(params);
          const input: BotCreateInput = { name: parsed.name };
          if (parsed.description !== undefined)
            input.description = parsed.description;
          if (parsed.glyph !== undefined) input.glyph = parsed.glyph;
          if (parsed.pins !== undefined) input.pins = parsed.pins;
          if (parsed.showInSidebar !== undefined)
            input.showInSidebar = parsed.showInSidebar;
          if (parsed.pinnedToTop !== undefined)
            input.pinnedToTop = parsed.pinnedToTop;
          const record = await botsCore.store.create(
            input,
            receipt(options.caller.principalId, key, parsed),
          );
          try {
            if (isBotProvisionable(botsCore.store, record.botId)) {
              await botsCore.home.scaffoldNewCustomBotHome(record.botId);
              if (provisionPrimary) {
                await provisionPrimary(record, new AbortController().signal);
              }
            }
          } catch (error) {
            const mapped = toCoreBotOperationError(error);
            throw new CanopyOperationError(
              { ...mapped.payload, retry: { kind: 'same_idempotency_key' } },
              error,
            );
          }
          return { bot: await botsCore.visibility.projectVisible(record) };
        }
        if (method === 'core.bots.update') {
          const parsed = BotUpdateParamsSchema.parse(params);
          const record = await botsCore.store.update(
            parsed.botId,
            parsed.expectedRevision,
            parsed.patch,
            receipt(options.caller.principalId, key, parsed),
          );
          return { bot: await botsCore.visibility.projectVisible(record) };
        }
        const parsed = BotSetPinsParamsSchema.parse(params);
        const record = await botsCore.store.setPins(
          parsed.botId,
          parsed.expectedRevision,
          parsed.projectIds,
          receipt(options.caller.principalId, key, parsed),
        );
        return { bot: await botsCore.visibility.projectVisible(record) };
      } catch (error) {
        throw toCoreBotOperationError(error);
      }
    },
  };
}

export function createCoreBotsMonitorsProposalsModule(
  options: CoreBotsMonitorsProposalsModuleOptions,
): CoreBotsMonitorsProposalsModuleResult {
  let stopped = false;
  const now = options.now ?? ((): Date => new Date());
  const log =
    options.log ??
    ((message: string, error?: unknown): void => {
      const detail =
        error instanceof Error
          ? error.message
          : typeof error === 'string'
            ? error
            : '';
      process.stderr.write(
        `${JSON.stringify({ level: 'warn', message, error: detail })}\n`,
      );
    });

  const coworkMatcher = createCoworkProjectMatcher(options.dataRoot);

  const monitorStore = createBotMonitorStore({
    filePath: join(options.dataRoot, 'bot-monitors.json'),
    now,
    isEnabled: options.isEnabled,
    log: (message, error) => log(`[bots] ${message}`, error),
    ...(options.syncDirectory && { syncDirectory: options.syncDirectory }),
    onWritten: () => {
      options.botsCore.emitEvent({ kind: 'monitors_changed' });
    },
  });

  const readLivePrimary = async (
    botId: BotId,
  ): Promise<BotMonitorDestination | null> => {
    await options.botsCore.store.load();
    const record = options.botsCore.store
      .snapshot()
      .find((candidate) => candidate.botId === botId);
    if (record === undefined || botArchiveLifecycle(record) !== 'active')
      return null;
    return options.readPrimary(botId);
  };

  const monitors = createBotMonitorService({
    store: monitorStore,
    isEnabled: options.isEnabled,
    readLivePrimary,
    sameProject: (left, right) => coworkMatcher.sameProject(left, right),
    deliver: async (batch, deliveryId) => {
      await options.deliverWatcherMessage(
        botMonitorBatchMessage(
          batch,
          options.brand,
          `bot-monitor-${deliveryId}`,
        ),
      );
    },
    now: () => now().getTime(),
    messageSize: (updates) =>
      botMonitorHiddenContextText(updates, options.brand).length,
    ...(BOT_MONITOR_HIDDEN_CONTEXT_MAX !== null && {
      maxMessageSize: BOT_MONITOR_HIDDEN_CONTEXT_MAX,
    }),
    schedule:
      options.scheduleMonitorBatch ??
      ((run: () => void, ms: number): { cancel(): void } => {
        const timer = setTimeout(run, ms);
        timer.unref?.();
        return {
          cancel: (): void => {
            clearTimeout(timer);
          },
        };
      }),
    log: (message, error) => log(`[bots] ${message}`, error),
  });

  const proposalStore = createBotProposalStore({
    filePath: join(options.dataRoot, 'bot-proposals.json'),
    now,
    isEnabled: options.isEnabled,
    log: (message, error) => log(`[bots] ${message}`, error),
    ...(options.syncDirectory && { syncDirectory: options.syncDirectory }),
  });

  const proposalRuntime = createInProcessBotsProposalRuntime(
    options.botsCore,
    options.provisionPrimary,
  );

  const wakeChecksPort = options.wakeChecks;
  const browserProfilesPort = options.browserProfiles;
  const wakeChecksIo: BotWakeCheckIo | undefined = wakeChecksPort
    ? {
        read: (automationId, botId) =>
          wakeChecksPort.read(automationId, BotIdSchema.parse(botId)),
        write: async (change, admit) => {
          await admit();
          const result = await wakeChecksPort.write(change);
          if (
            result.outcome === 'experiment_off' ||
            result.outcome === 'unknown_bot' ||
            result.outcome === 'storage_failed'
          ) {
            throw new BotProposalError(result.outcome);
          }
          return result.outcome;
        },
      }
    : undefined;

  const proposals = createBotProposalService({
    store: proposalStore,
    isEnabled: options.isEnabled,
    newProposalId: newBotProposalId,
    readVisibleBots: () => options.botsCore.visibility.readVisibleBots(),
    proposerProjectIds: async (proposer) =>
      new Set(
        (await options.proposerProjects(proposer)).map(
          (project) => project.projectId,
        ),
      ),
    readChatArchived: options.readChatArchived,
    runtime: () => proposalRuntime,
    botCreatedForSetUp: (proposalId) =>
      options.botsCore.store.createdUnder(
        botRegistryReceiptScope(
          LOCAL_DESKTOP_RECEIPT_PRINCIPAL,
          botProposalSetUpRegistryKey(proposalId),
        ),
      ),
    instructions: {
      read: (botId) => {
        if (botId === APP_ADVISOR_BOT_ID) {
          if (!options.defaultBotInstructions) {
            return Promise.reject(new BotProposalError('storage_failed'));
          }
          return options.defaultBotInstructions.read(botId);
        }
        return options.botsCore.home.readCustomBotInstructions(botId);
      },
      save: async (botId, request): Promise<string> => {
        if (botId === APP_ADVISOR_BOT_ID) {
          if (!options.defaultBotInstructions) {
            throw new BotProposalError('storage_failed');
          }
          return options.defaultBotInstructions.save(botId, request);
        }
        return options.botsCore.home.saveCustomBotInstructions(botId, request);
      },
    },
    onInstructionsChanged: async (botId): Promise<void> => {
      options.botsCore.emitEvent({ kind: 'settings_changed', botId });
      await options.onInstructionsChanged?.(botId);
    },
    ...(options.isUnattendedTurn
      ? { isUnattendedTurn: options.isUnattendedTurn }
      : {}),
    ...(options.botRunsElevatedRoutine
      ? { botRunsElevatedRoutine: options.botRunsElevatedRoutine }
      : {}),
    ...(options.whileNoElevatedRoutine
      ? { whileNoElevatedRoutine: options.whileNoElevatedRoutine }
      : {}),
    ...(wakeChecksIo ? { wakeChecks: wakeChecksIo } : {}),
    ...(browserProfilesPort
      ? {
          browserProfiles: {
            host: browserProfilesPort,
            save: async (botId, setting): Promise<BotBrowserProfileSetting> => {
              await assertBotBrowserProfileSavable(
                browserProfilesPort,
                setting,
              );
              try {
                const saved = await options.botsCore.settings.update(
                  botId,
                  { browserProfile: setting },
                  { durable: true },
                );
                return saved.browserProfile;
              } catch (error) {
                if (
                  error instanceof BotSettingsUnreadableError ||
                  error instanceof BotDefinitionVersionError
                )
                  throw new BotProposalError('storage_failed');
                throw error;
              }
            },
          },
        }
      : {}),
  });

  const unavailableBriefs: BotProposalBriefPort = {
    send: () =>
      Promise.reject(new Error('Bot proposal brief host is unavailable.')),
    held: () =>
      Promise.reject(new Error('Bot proposal brief host is unavailable.')),
  };

  const notices = createBotProposalNoticeDelivery({
    store: proposalStore,
    deliver: options.deliverWatcherMessage,
    briefs: options.briefs ?? unavailableBriefs,
    brand: options.brand,
    log: (message, error) => log(`[bots] ${message}`, error),
  });

  const taskResultsFilePath = join(options.dataRoot, 'bot-task-results.json');
  const taskResults = createBotTaskResultDelivery({
    readTurn: async (source, userMessageId) => {
      if (!options.taskResultHost) return null;
      return options.taskResultHost.readTurn(source, userMessageId);
    },
    readReplyText: async (source, reply) => {
      const inlineText = reply.blocks
        .map((block) =>
          block.type === 'text' && typeof block.text === 'string'
            ? block.text
            : '',
        )
        .filter((value) => value.length > 0)
        .join('\n\n')
        .trim();
      if (!options.taskResultHost || reply.hasStoredText !== true) {
        return inlineText;
      }
      const restored = await options.taskResultHost.readReplyText(
        source,
        reply.id,
      );
      return restored.length > 0 ? restored : inlineText;
    },
    botAvailable: async (botProjectId) => {
      const readBotsEnabled = options.taskResultHost?.readBotsEnabled;
      if (readBotsEnabled) {
        if (!(await readBotsEnabled())) return false;
      } else {
        await options.refreshEnabled?.();
        if (!options.isEnabled()) return false;
      }
      if (botProjectId === APP_ADVISOR_PROJECT_ID) return true;
      const botId = botIdForProjectId(botProjectId);
      if (!botId) return false;
      try {
        await options.botsCore.home.assertCustomBotHomeAvailable(botId);
        return true;
      } catch (error) {
        if (
          readBotsEnabled &&
          error instanceof BotHomeUnavailableError &&
          error.reason === 'experiment_off'
        )
          throw error;
        if (error instanceof BotHomeUnavailableError) return false;
        throw error;
      }
    },
    appendPayload: async (input) => {
      if (!options.taskResultHost) return 'missing';
      return options.taskResultHost.appendPayload(input);
    },
    keepsUndelivered: () =>
      options.taskResultHost?.keepsUndelivered?.() === true,
    loadLedger: async () => {
      try {
        return await readFile(taskResultsFilePath, 'utf8');
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return null;
        throw error;
      }
    },
    saveLedger: async (contents) => {
      await writeBotFileAtomically(taskResultsFilePath, contents, {
        mode: 0o600,
        durable: true,
        syncDirectory: options.syncDirectory,
      });
    },
    withLedgerLock: (work) =>
      withBotRegistryFileLock(taskResultsFilePath, work),
    now: () => now().getTime(),
    setTimer: (callback, ms) => {
      const timer = setTimeout(callback, ms);
      timer.unref?.();
      return {
        cancel: (): void => {
          clearTimeout(timer);
        },
      };
    },
    log: (message, error) => log(`[bots] ${message}`, error),
    ...(options.taskResultReadDelaysMs && {
      readDelaysMs: options.taskResultReadDelaysMs,
    }),
    ...(options.taskResultBusyRetryMs !== undefined && {
      busyRetryMs: options.taskResultBusyRetryMs,
    }),
  });

  const requireNotStopped = async (): Promise<void> => {
    if (stopped) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        code: 'core.bots.unavailable',
        message: 'This service is stopping and no longer serves Bots.',
        retry: { kind: 'never' },
      });
    }
    if (options.refreshEnabled) {
      await options.refreshEnabled();
    }
  };

  async function readProposalForChat(
    chatId: string,
    proposalId: string,
  ): Promise<BotProposalRecord | undefined> {
    if (!options.isEnabled()) return undefined;
    let record: BotProposalRecord | undefined;
    try {
      record = await proposals.get(proposalId);
    } catch {
      return undefined;
    }
    return record?.proposer.chatId === chatId ? record : undefined;
  }

  async function viewOfProposal(
    chatId: string,
    proposalId: string,
  ): Promise<BotProposalView | null> {
    const record = await readProposalForChat(chatId, proposalId);
    if (record === undefined) return null;
    return buildBotProposalView(record, {
      readVisibleBots: () => options.botsCore.visibility.readVisibleBots(),
      projectNames: async (proposer) =>
        new Map(
          (await options.proposerProjects(proposer)).map((project) => [
            project.projectId,
            project.displayName,
          ]),
        ),
      ...(wakeChecksPort
        ? {
            wakeCheckRoutine: (automationId: string) =>
              wakeChecksPort.readCard(automationId),
          }
        : {}),
      ...(browserProfilesPort
        ? {
            browserProfileName: async (profileId: string) =>
              (await browserProfilesPort.readNamed(profileId))?.displayName ??
              null,
          }
        : {}),
      undoState: (id) => proposals.undoState(id),
      offersAlwaysAllow: (id) => proposals.offersAlwaysAllow(id),
    });
  }

  const withMonitorErrors = async <Value>(
    operation: () => Promise<Value>,
  ): Promise<Value> => {
    try {
      await requireNotStopped();
      if (!options.isEnabled()) throw new BotRegistryError('experiment_off');
      try {
        return await operation();
      } catch (error) {
        if (error instanceof BotMonitorError) {
          throw new BotRegistryError(
            error.reason === 'experiment_off'
              ? 'experiment_off'
              : 'storage_failed',
          );
        }
        throw error;
      }
    } catch (error) {
      throw toCoreBotOperationError(error);
    }
  };

  const module = defineRuntimeModule({
    name: 'core.bots.monitorsProposals',
    plane: 'core',
    services: [
      {
        name: 'core.bots.monitorsProposals',
        plane: 'core',
        stop: {
          3: async (): Promise<void> => {
            stopped = true;
            notices.dispose();
            let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                Promise.all([
                  monitors.flushAll().catch((error) => {
                    log(
                      '[bots] Could not flush Bot monitors during shutdown',
                      error,
                    );
                  }),
                  taskResults.handoffDispose().catch((error) => {
                    log(
                      '[bots] Could not persist pending Bot task results during shutdown',
                      error,
                    );
                  }),
                ]),
                new Promise<void>((resolve) => {
                  timeoutHandle = setTimeout(resolve, 1500);
                  timeoutHandle.unref?.();
                }),
              ]);
            } finally {
              if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
            }
            monitors.dispose();
            taskResults.dispose();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_BOTS_B2_QUERY_DEFINITIONS,
      instructions: CORE_BOTS_B2_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.bots.monitors.list': async (): Promise<BotMonitorsListResult> =>
          withMonitorErrors(async () => {
            const bots = (
              await options.botsCore.visibility.readVisibleBots()
            ).filter(isBotLive);
            const list: BotMonitorsListResult['monitors'] = [];
            for (const bot of bots) {
              for (const record of await monitors.list(bot.botId)) {
                list.push({
                  botId: record.botId,
                  projectId: record.projectId,
                  taskId: record.taskId,
                  title: record.title,
                  startedBy: record.startedBy,
                  startedAt: record.startedAt,
                });
              }
            }
            return { monitors: list };
          }),
        'core.bots.heldTasks.list': async (): Promise<BotHeldTasksListResult> =>
          withMonitorErrors(async () => {
            if (!options.readHeldTasks) {
              throw new BotRegistryError('storage_failed');
            }
            return { tasks: await options.readHeldTasks() };
          }),
        'core.bots.proposals.get': async (
          params: BotProposalGetParams,
        ): Promise<BotProposalGetResult> => {
          try {
            await requireNotStopped();
            if (params.kind === 'always_allow')
              return {
                kind: 'always_allow',
                enabled: await proposals.alwaysAllowBotChanges(),
              };
            if (params.kind === 'routine_undo') {
              if (!options.isEnabled()) {
                return {
                  kind: 'routine_undo',
                  view: { state: null, error: null },
                };
              }
              const { entry } = await proposalStore.run((tx) => {
                const found = tx.routineUndoEntries.find(
                  (candidate) =>
                    candidate.undoId === params.undoId &&
                    candidate.chatId === params.chatId,
                );
                return Promise.resolve({ entry: found });
              });
              if (entry === undefined) {
                return {
                  kind: 'routine_undo',
                  view: { state: null, error: null },
                };
              }
              if (entry.undo === null) {
                return {
                  kind: 'routine_undo',
                  view: { state: 'undone', error: null },
                };
              }
              if (entry.undo.kind !== 'pause') {
                return {
                  kind: 'routine_undo',
                  view: { state: 'available', error: null },
                };
              }
              const state = options.routineUndo
                ? await options.routineUndo.canResume(
                    entry.botId,
                    entry.routineId,
                  )
                : null;
              return {
                kind: 'routine_undo',
                view: { state, error: null },
              };
            }
            const view = await viewOfProposal(params.chatId, params.proposalId);
            return { kind: 'view', view };
          } catch (error) {
            throw toProposalOperationError(error);
          }
        },
      },
      instructions: {
        'core.bots.monitors.start': async (
          params: BotMonitorStartParams,
        ): Promise<BotMonitorStartResult> => {
          try {
            await requireNotStopped();
            return await monitors.start(params);
          } catch (error) {
            throw toMonitorStartError(error);
          }
        },
        'core.bots.monitors.stop': async (
          params: BotMonitorStopParams,
        ): Promise<BotMonitorStopResult> =>
          withMonitorErrors(async () => {
            const bot = await options.botsCore.visibility.readVisibleBot(
              params.botId,
            );
            if (!isBotLive(bot)) throw new BotRegistryError('unknown_bot');
            return monitors.stop({
              botId: bot.botId,
              projectId: params.projectId,
              taskId: params.taskId,
            });
          }),
        'core.bots.monitors.notify': async (
          params: BotMonitorNotifyParams,
        ): Promise<BotMonitorNotifyResult> => {
          try {
            await requireNotStopped();
            switch (params.kind) {
              case 'chat_terminal':
                await monitors.noteChatTerminal(params.event);
                if (
                  !options.isEnabled() ||
                  !(await taskResults.oweTerminal(params.event))
                )
                  taskResults.noteTerminal(params.event);
                return { accepted: true };
              case 'scope_ended':
                await coworkMatcher.refresh();
                await monitors.noteScopeEnded(
                  params.scopeProjectId,
                  params.worktreeId,
                );
                return { accepted: true };
              case 'project_ended':
                await coworkMatcher.refresh();
                await monitors.noteProjectEnded(params.scopeProjectId);
                return { accepted: true };
              case 'bot_ended':
                await monitors.endForBot(params.botId);
                return { accepted: true };
              case 'flush_notices':
                void notices.flush();
                return { accepted: true };
            }
          } catch (error) {
            throw toCoreBotOperationError(error);
          }
        },
        'core.bots.proposals.create': async (
          params: BotProposalCreateParams,
        ): Promise<BotProposalCreateResult> => {
          try {
            await requireNotStopped();
            const admissionToken = params.admissionToken;
            const assertCurrent =
              admissionToken === undefined
                ? undefined
                : async (): Promise<true> => {
                    if (!options.checkProposalAdmission) {
                      throw new BotProposalAdmissionError(
                        'advisor_access_disabled',
                        'Bot access could not be checked.',
                      );
                    }
                    await options.checkProposalAdmission(admissionToken);
                    return true;
                  };
            const result = await proposals.propose({
              proposer: params.proposer,
              change: params.change,
              ...(params.requestKey !== undefined
                ? { requestKey: params.requestKey }
                : {}),
              ...(assertCurrent !== undefined ? { assertCurrent } : {}),
            });
            return result;
          } catch (error) {
            throw toProposalOperationError(error);
          }
        },
        'core.bots.proposals.answer': async (
          params: BotProposalAnswerParams,
        ): Promise<BotProposalAnswerResult> => {
          try {
            await requireNotStopped();
            if (params.answer === 'set_always_allow') {
              await proposals.setAlwaysAllowBotChanges(params.enabled);
              return { view: null, error: null };
            }
            if (params.answer === 'undo_routine') {
              const reply = (
                routineUndo: BotRoutineUndoView,
              ): BotProposalAnswerResult => ({
                view: null,
                error: routineUndo.error,
                routineUndo,
              });
              if (!options.isEnabled()) {
                return reply({ state: null, error: 'unavailable' });
              }
              try {
                const { entry, newer, readable } = await proposalStore.run(
                  (tx) => {
                    const entries = tx.routineUndoEntries;
                    const at = entries.findIndex(
                      (candidate) =>
                        candidate.undoId === params.undoId &&
                        candidate.chatId === params.chatId,
                    );
                    const found = entries[at];
                    return Promise.resolve({
                      entry: found,
                      newer:
                        found !== undefined &&
                        entries
                          .slice(at + 1)
                          .some(
                            (other) =>
                              other.routineId === found.routineId &&
                              other.undo !== null,
                          ),
                      readable: tx.undoReadable,
                    });
                  },
                );
                if (entry === undefined) {
                  return reply({
                    state: null,
                    error: readable ? 'undo_gone' : 'try_again',
                  });
                }
                if (entry.undo === null) {
                  return reply({ state: 'undone', error: null });
                }
                const outcome = newer
                  ? 'undo_changed'
                  : options.routineUndo
                    ? await options.routineUndo.restore({
                        ...entry,
                        undo: entry.undo,
                      })
                    : 'try_again';
                if (outcome !== 'done') {
                  return reply({ state: 'available', error: outcome });
                }
                await proposalStore.run((tx) =>
                  tx.writeRoutineUndoEntries(
                    tx.routineUndoEntries.map((candidate) =>
                      candidate.undoId === params.undoId
                        ? { ...candidate, undo: null }
                        : candidate,
                    ),
                  ),
                );
                return reply({ state: 'undone', error: null });
              } catch (undoError) {
                log('[bots] Could not undo a routine change', undoError);
                return reply({ state: 'available', error: 'try_again' });
              }
            }
            const { chatId, proposalId } = params;
            const before = await readProposalForChat(chatId, proposalId);
            if (before === undefined) {
              return { view: null, error: 'unavailable' };
            }
            const answerError = await runBotProposalAnswer(proposals, params);
            const flushed = notices.flush();
            if (
              params.answer === 'accept' &&
              answerError === null &&
              before.change.kind === 'create' &&
              before.change.draft.brief !== undefined
            ) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  flushed,
                  new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, 10_000);
                  }),
                ]);
              } finally {
                clearTimeout(timer);
              }
            }
            let view: BotProposalView | null = null;
            try {
              view = await viewOfProposal(chatId, proposalId);
            } catch (viewError) {
              log(
                '[bots] Proposal answer committed but view enrichment failed',
                viewError,
              );
            }
            return {
              view,
              error: answerError,
            };
          } catch (error) {
            throw toProposalOperationError(error);
          }
        },
      },
      streams: {},
    },
    schemaRevisions: {
      'core.bots.proposals.get': CORE_BOTS_PROPOSALS_SCHEMA_REVISION,
    },
  });

  return {
    module,
    monitorStore,
    monitors,
    proposalStore,
    proposals,
    notices,
    taskResults,
  };
}
