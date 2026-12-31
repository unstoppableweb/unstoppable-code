import { randomUUID } from 'node:crypto';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCoreBotsMonitorsProposalsModule,
  type CoreBotsRoutineUndoHost,
} from '@canopy/core-runtime/node/bots/monitors-proposals-module';
import { BotInstructionsConflictError } from '@canopy/core-runtime/node/bots/bot-home';
import type { BotInstructionsIo } from '@canopy/core-runtime/node/bots/instructions-change';
import {
  BotMonitorHostUnavailableError,
  type BotMonitorDestination,
  type BotMonitorTimer,
} from '@canopy/core-runtime/node/bots/monitors';
import type {
  BotProposalBriefPort,
  BotProposalNoticeDeliveryOutcome,
  BotProposalNoticeMessage,
} from '@canopy/core-runtime/node/bots/proposal-notices';
import {
  BotProposalAdmissionError,
  BotProposalError,
  type BotProposer,
} from '@canopy/core-runtime/node/bots/proposal-store';
import { BotRegistryError } from '@canopy/core-runtime/node/bots/registry-store';
import {
  BotTaskResultHostUnavailableError,
  type AppendOutcome,
  type ChatStorage,
  type TaskChatRef,
  type TurnRead,
} from '@canopy/core-runtime/node/bots/task-result-delivery';
import type {
  BotWakeCheckChange,
  BotWakeCheckRoutine,
  BotWakeCheckWriteOutcome,
} from '@canopy/core-runtime/node/bots/wake-check';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import { UnsupportedInstructionLayoutError } from '@canopy/core-runtime/node/workspace/instruction-files';
import {
  canopyJsonObjectSchemaWithin,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type BotHeldTasksListResult,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { isBotId, type BotId } from '@canopy/protocol/chat-targets';
import type { DaemonBotsCoreBundle } from './bots';

const BOT_OWNER_SCOPE = 'core:bots';
const BOT_OWNER_REQUEST_DEADLINE_MS = 30_000;
/**
 * CAN-9953: nothing is saved under a hold on the routines older than this,
 * so it ends before main lets go by itself (`PLAIN_ROUTINES_HOLD_MS`).
 */
const PLAIN_ROUTINES_USABLE_MS = 10_000;

export interface DaemonBotsMonitorsProposalsModuleOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly botsBundle: DaemonBotsCoreBundle;
  readonly brand: {
    readonly displayName: string;
    readonly toolNamespace: string;
  };
  readonly owner?: Pick<
    PipelineOwnerChannel,
    'broker' | 'ownerSubscribed' | 'onOwnerChange'
  >;
  readonly ownerRequestDeadlineMs?: number;
  readonly scheduleMonitorBatch?: (
    run: () => void,
    ms: number,
  ) => BotMonitorTimer;
  readonly taskResultReadDelaysMs?: readonly number[];
  readonly taskResultBusyRetryMs?: number;
}

export { raiseOwner as raiseBotOwnerRequest };

async function raiseOwner(
  owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'> | undefined,
  request: WorkerPipelineOwnerRequest,
  deadlineMs: number,
): Promise<WorkerPipelineOwnerResult> {
  if (!owner || !owner.ownerSubscribed()) {
    throw new PipelineHostUnavailableError();
  }
  let settlement;
  try {
    settlement = await owner.broker.raiseOwner(
      {
        requestId: randomUUID(),
        executionId: BOT_OWNER_SCOPE,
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
    if (!owner.ownerSubscribed()) {
      throw new PipelineHostUnavailableError();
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
 * Core-daemon Bot monitors, proposals, and background task-result delivery
 * module (CAN-9910, Slice B2). Shares B1's Bots registry/home/visibility/events
 * bundle and routes cross-lane ports (watcher chat delivery, automations wake
 * checks, chat turns/archive checks, proposer project discovery, primary lookup)
 * to Electron main via `worker.pipeline.hostRequests` in scope `core:bots`.
 */
export function createDaemonBotsMonitorsProposalsModule(
  options: DaemonBotsMonitorsProposalsModuleOptions,
): RuntimeModule {
  const deadlineMs =
    options.ownerRequestDeadlineMs ?? BOT_OWNER_REQUEST_DEADLINE_MS;
  const owner = options.owner;

  const readPrimary = async (
    botId: BotId,
  ): Promise<BotMonitorDestination | null> => {
    try {
      const answer = await raiseOwner(
        owner,
        { action: 'owner.bots.readPrimary', botId },
        deadlineMs,
      );
      if (answer.kind !== 'bots.readPrimary') {
        throw new Error(
          'Unexpected owner response for owner.bots.readPrimary.',
        );
      }
      return answer.primary;
    } catch (error) {
      if (error instanceof PipelineHostUnavailableError) {
        throw new BotMonitorHostUnavailableError();
      }
      throw error;
    }
  };

  const deliverWatcherMessage = async (
    message: BotProposalNoticeMessage,
  ): Promise<BotProposalNoticeDeliveryOutcome> => {
    try {
      const answer = await raiseOwner(
        owner,
        { action: 'owner.bots.deliverWatcherMessage', message },
        deadlineMs,
      );
      if (answer.kind !== 'bots.deliverWatcherMessage') {
        throw new Error(
          'Unexpected owner response for owner.bots.deliverWatcherMessage.',
        );
      }
      return answer.outcome;
    } catch (error) {
      if (error instanceof PipelineHostUnavailableError) {
        throw new BotMonitorHostUnavailableError();
      }
      throw error;
    }
  };

  const proposerProjects = async (
    proposer: BotProposer,
  ): Promise<
    readonly { readonly projectId: string; readonly displayName: string }[]
  > => {
    const answer = await raiseOwner(
      owner,
      { action: 'owner.bots.proposerProjects', proposer },
      deadlineMs,
    );
    if (answer.kind !== 'bots.proposerProjects') {
      throw new Error(
        'Unexpected owner response for owner.bots.proposerProjects.',
      );
    }
    return answer.projects;
  };

  const readChatArchived = async (
    proposer: BotProposer,
  ): Promise<boolean | null> => {
    if (!owner || !owner.ownerSubscribed()) return null;
    try {
      const answer = await raiseOwner(
        owner,
        { action: 'owner.bots.readChatArchived', proposer },
        deadlineMs,
      );
      if (answer.kind !== 'bots.readChatArchived') {
        throw new Error(
          'Unexpected owner response for owner.bots.readChatArchived.',
        );
      }
      return answer.archived;
    } catch (error) {
      if (error instanceof PipelineHostUnavailableError) return null;
      throw error;
    }
  };

  const defaultBotInstructions: BotInstructionsIo | undefined = owner
    ? {
        read: async (botId) => {
          const answer = await raiseOwner(
            owner,
            { action: 'owner.bots.instructions.read', botId },
            deadlineMs,
          );
          if (answer.kind !== 'bots.instructions.read') {
            throw new Error(
              'Unexpected owner response for owner.bots.instructions.read.',
            );
          }
          if (answer.outcome.kind === 'loaded') {
            return {
              content: answer.outcome.content,
              revision: answer.outcome.revision,
            };
          }
          if (answer.outcome.kind === 'unsupported_layout') {
            throw new UnsupportedInstructionLayoutError(
              'Default Bot instructions have an unsupported layout.',
            );
          }
          throw new BotRegistryError('unknown_bot');
        },
        save: async (botId, request) => {
          const answer = await raiseOwner(
            owner,
            {
              action: 'owner.bots.instructions.save',
              botId,
              content: request.content,
              revision: request.revision,
            },
            deadlineMs,
          );
          if (answer.kind !== 'bots.instructions.save') {
            throw new Error(
              'Unexpected owner response for owner.bots.instructions.save.',
            );
          }
          if (answer.outcome.kind === 'saved') {
            return answer.outcome.revision;
          }
          if (answer.outcome.kind === 'conflict') {
            throw new BotInstructionsConflictError(
              'Default Bot instructions changed before save.',
            );
          }
          if (answer.outcome.kind === 'unsupported_layout') {
            throw new UnsupportedInstructionLayoutError(
              'Default Bot instructions have an unsupported layout.',
            );
          }
          throw new BotRegistryError('unknown_bot');
        },
      }
    : undefined;

  const wakeChecks = owner
    ? {
        read: async (
          automationId: string,
          botId: BotId,
        ): Promise<BotWakeCheckRoutine | null> => {
          const answer = await raiseOwner(
            owner,
            { action: 'owner.bots.wakeCheck.read', automationId, botId },
            deadlineMs,
          );
          if (answer.kind !== 'bots.wakeCheck.read') {
            throw new Error(
              'Unexpected owner response for owner.bots.wakeCheck.read.',
            );
          }
          return answer.routine;
        },
        readCard: async (
          automationId: string,
        ): Promise<{ name: string; ifCommand: string | null } | null> => {
          const answer = await raiseOwner(
            owner,
            { action: 'owner.bots.wakeCheck.read', automationId },
            deadlineMs,
          );
          if (answer.kind !== 'bots.wakeCheck.read') {
            throw new Error(
              'Unexpected owner response for owner.bots.wakeCheck.read.',
            );
          }
          return answer.cardRoutine;
        },
        write: async (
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
        }> => {
          if (!owner.ownerSubscribed()) {
            return { outcome: 'storage_failed', botRevision: null };
          }
          if (!isBotId(change.botId)) {
            return { outcome: 'unknown_bot', botRevision: null };
          }
          const answer = await raiseOwner(
            owner,
            {
              action: 'owner.bots.wakeCheck.write',
              change: {
                kind: 'wake_check',
                botId: change.botId,
                automationId: change.automationId,
                ifCommand: change.ifCommand,
                base: change.base,
              },
            },
            deadlineMs,
          );
          if (answer.kind !== 'bots.wakeCheck.write') {
            throw new Error(
              'Unexpected owner response for owner.bots.wakeCheck.write.',
            );
          }
          return {
            outcome: answer.outcome,
            botRevision: answer.botRevision,
          };
        },
      }
    : undefined;

  const checkProposalAdmission = owner
    ? async (admissionToken: string): Promise<void> => {
        let answer: WorkerPipelineOwnerResult;
        try {
          answer = await raiseOwner(
            owner,
            { action: 'owner.bots.proposal.checkAdmission', admissionToken },
            deadlineMs,
          );
        } catch (error) {
          if (error instanceof PipelineHostUnavailableError) {
            throw new BotProposalAdmissionError(
              'advisor_access_disabled',
              'Bot access could not be checked.',
            );
          }
          throw error;
        }
        if (answer.kind !== 'bots.proposal.checkAdmission') {
          throw new Error(
            'Unexpected owner response for owner.bots.proposal.checkAdmission.',
          );
        }
        if (!answer.admitted) {
          if (answer.errorCode === 'turn_stopped') {
            throw new BotProposalError('turn_stopped');
          }
          throw new BotProposalAdmissionError(
            answer.errorCode ?? 'advisor_access_disabled',
            answer.errorMessage ?? 'Bot access is no longer available.',
          );
        }
      }
    : undefined;

  const isUnattendedTurn = owner
    ? async (proposer: BotProposer): Promise<boolean> => {
        if (!owner.ownerSubscribed()) return true;
        try {
          const answer = await raiseOwner(
            owner,
            { action: 'owner.bots.proposal.isUnattendedTurn', proposer },
            deadlineMs,
          );
          if (answer.kind !== 'bots.proposal.isUnattendedTurn') {
            return true;
          }
          return answer.unattended;
        } catch (error) {
          if (error instanceof PipelineHostUnavailableError) return true;
          throw error;
        }
      }
    : undefined;

  const botRunsElevatedRoutine = owner
    ? async (botId: BotId): Promise<boolean> => {
        const answer = await raiseOwner(
          owner,
          { action: 'owner.bots.proposal.botRunsElevatedRoutine', botId },
          deadlineMs,
        );
        if (answer.kind !== 'bots.proposal.botRunsElevatedRoutine') {
          throw new Error(
            'Unexpected owner response for owner.bots.proposal.botRunsElevatedRoutine.',
          );
        }
        return answer.elevated;
      }
    : undefined;

  const whileNoElevatedRoutine = owner
    ? async <T>(
        botId: string,
        save: (stillHeld?: () => boolean) => Promise<T>,
      ): Promise<{ saved: true; value: T } | { saved: false }> => {
        if (!isBotId(botId)) return { saved: false };
        const request = {
          action: 'owner.bots.proposal.plainRoutines',
          botId,
          holdId: randomUUID(),
        } as const;
        const askedAt = Date.now();
        try {
          const answer = await raiseOwner(
            owner,
            { ...request, op: 'hold' },
            PLAIN_ROUTINES_USABLE_MS,
          );
          if (answer.kind !== 'bots.proposal.plainRoutines' || !answer.held)
            return { saved: false };
          return {
            saved: true,
            value: await save(
              () => Date.now() - askedAt < PLAIN_ROUTINES_USABLE_MS,
            ),
          };
        } finally {
          // Also after a hold whose answer was lost; main lets go anyway.
          void raiseOwner(
            owner,
            { ...request, op: 'release' },
            deadlineMs,
          ).catch(() => undefined);
        }
      }
    : undefined;

  const pendingInstructionsChanged = new Set<BotId>();

  const flushPendingInstructionsChanged = async (): Promise<void> => {
    if (
      !owner ||
      !owner.ownerSubscribed() ||
      pendingInstructionsChanged.size === 0
    ) {
      return;
    }
    for (const botId of [...pendingInstructionsChanged]) {
      try {
        const answer = await raiseOwner(
          owner,
          { action: 'owner.bots.instructions.markChanged', botId },
          deadlineMs,
        );
        if (answer.kind === 'bots.instructions.markChanged') {
          pendingInstructionsChanged.delete(botId);
        }
      } catch {
        // Retry on the next owner reconnect; never surface post-commit refresh failure.
        break;
      }
    }
  };

  const onInstructionsChanged = owner
    ? async (botId: BotId): Promise<void> => {
        try {
          const answer = await raiseOwner(
            owner,
            { action: 'owner.bots.instructions.markChanged', botId },
            deadlineMs,
          );
          if (answer.kind !== 'bots.instructions.markChanged') {
            pendingInstructionsChanged.add(botId);
            return;
          }
          pendingInstructionsChanged.delete(botId);
        } catch {
          // Instructions are already durably committed; queue for replay on
          // owner reconnect so a timeout or transient error never turns a
          // committed accept into a retryable error.
          pendingInstructionsChanged.add(botId);
        }
      }
    : undefined;

  const taskResultHost = owner
    ? {
        readTurn: async (
          source: ChatStorage,
          userMessageId: string,
        ): Promise<TurnRead | null> => {
          let answer: WorkerPipelineOwnerResult;
          try {
            answer = await raiseOwner(
              owner,
              {
                action: 'owner.bots.taskResult.readTurn',
                source,
                userMessageId,
              },
              deadlineMs,
            );
          } catch (error) {
            if (error instanceof PipelineHostUnavailableError) {
              throw new BotTaskResultHostUnavailableError();
            }
            throw error;
          }
          if (answer.kind !== 'bots.taskResult.readTurn') {
            throw new Error(
              'Unexpected owner response for owner.bots.taskResult.readTurn.',
            );
          }
          if (answer.turn === null) return null;
          const sender = answer.turn.openingBotSender;
          return {
            opening: {
              id: userMessageId,
              role: 'user',
              blocks: [],
              ...(sender !== null
                ? {
                    agentSent: {
                      sender: {
                        kind: 'bot' as const,
                        botId: sender.botId,
                        taskId: sender.taskId,
                        chatId: sender.chatId,
                      },
                      chatTitle: '',
                      projectLabel: '',
                    },
                  }
                : {}),
            },
            replies: answer.turn.replies.map((reply) => ({
              id: reply.id,
              role: reply.role,
              blocks: [{ type: 'text', text: reply.text }],
              ...(reply.parentToolUseId !== undefined
                ? { parentToolUseId: reply.parentToolUseId }
                : {}),
              ...(reply.parentBlockId !== undefined
                ? { parentBlockId: reply.parentBlockId }
                : {}),
              ...(reply.silent !== undefined ? { silent: reply.silent } : {}),
              hasStoredText: reply.hasStoredText,
            })),
          };
        },
        readReplyText: async (
          source: ChatStorage,
          replyId: string,
        ): Promise<string> => {
          let answer: WorkerPipelineOwnerResult;
          try {
            answer = await raiseOwner(
              owner,
              {
                action: 'owner.bots.taskResult.readReplyText',
                source,
                replyId,
              },
              deadlineMs,
            );
          } catch (error) {
            if (error instanceof PipelineHostUnavailableError) {
              throw new BotTaskResultHostUnavailableError();
            }
            throw error;
          }
          if (answer.kind !== 'bots.taskResult.readReplyText') {
            throw new Error(
              'Unexpected owner response for owner.bots.taskResult.readReplyText.',
            );
          }
          return answer.text;
        },
        appendPayload: async (input: {
          readonly task: TaskChatRef;
          readonly source: ChatStorage;
          readonly destination: ChatStorage;
          readonly messageId: string;
          readonly text: string;
          readonly timestamp: number;
        }): Promise<AppendOutcome> => {
          let answer: WorkerPipelineOwnerResult;
          try {
            answer = await raiseOwner(
              owner,
              {
                action: 'owner.bots.taskResult.append',
                task: input.task,
                source: input.source,
                destination: input.destination,
                messageId: input.messageId,
                text: input.text,
                timestamp: input.timestamp,
              },
              deadlineMs,
            );
          } catch (error) {
            if (error instanceof PipelineHostUnavailableError) {
              throw new BotTaskResultHostUnavailableError();
            }
            throw error;
          }
          if (answer.kind !== 'bots.taskResult.append') {
            throw new Error(
              'Unexpected owner response for owner.bots.taskResult.append.',
            );
          }
          return answer.outcome;
        },
      }
    : undefined;

  const briefs: BotProposalBriefPort | undefined = owner
    ? {
        send: async (brief) => {
          const answer = await raiseOwner(
            owner,
            { action: 'owner.bots.proposal.brief.send', brief },
            deadlineMs,
          );
          if (answer.kind !== 'bots.proposal.brief.send') {
            throw new Error(
              'Unexpected owner response for owner.bots.proposal.brief.send.',
            );
          }
          return answer.outcome;
        },
        held: async (brief) => {
          const answer = await raiseOwner(
            owner,
            { action: 'owner.bots.proposal.brief.held', brief },
            deadlineMs,
          );
          if (answer.kind !== 'bots.proposal.brief.held') {
            throw new Error(
              'Unexpected owner response for owner.bots.proposal.brief.held.',
            );
          }
          return answer.held;
        },
      }
    : undefined;

  const readHeldTasks:
    | (() => Promise<BotHeldTasksListResult['tasks']>)
    | undefined = owner
    ? async () => {
        if (
          !owner.ownerSubscribed() ||
          !owner.broker.servesOwner(
            'owner.bots.heldTasks.list',
            WORKER_PIPELINE_OWNER_SERVED_REVISIONS['owner.bots.heldTasks.list'],
          )
        ) {
          throw new BotRegistryError('storage_failed');
        }
        try {
          const answer = await raiseOwner(
            owner,
            { action: 'owner.bots.heldTasks.list' },
            deadlineMs,
          );
          if (answer.kind !== 'bots.heldTasks.list') {
            throw new Error(
              'Unexpected owner response for owner.bots.heldTasks.list.',
            );
          }
          return answer.tasks;
        } catch (error) {
          if (error instanceof PipelineHostUnavailableError) {
            throw new BotRegistryError('storage_failed');
          }
          throw error;
        }
      }
    : undefined;

  const routineUndo: CoreBotsRoutineUndoHost | undefined = owner
    ? {
        canResume: async (botId, routineId) => {
          if (
            !owner.ownerSubscribed() ||
            !owner.broker.servesOwner(
              'owner.bots.routineUndo.canResume',
              WORKER_PIPELINE_OWNER_SERVED_REVISIONS[
                'owner.bots.routineUndo.canResume'
              ],
            )
          ) {
            return null;
          }
          try {
            const answer = await raiseOwner(
              owner,
              { action: 'owner.bots.routineUndo.canResume', botId, routineId },
              deadlineMs,
            );
            if (answer.kind !== 'bots.routineUndo.canResume') {
              throw new Error(
                'Unexpected owner response for owner.bots.routineUndo.canResume.',
              );
            }
            return answer.state;
          } catch (error) {
            if (error instanceof PipelineHostUnavailableError) return null;
            throw error;
          }
        },
        restore: async (entry) => {
          if (
            !owner.ownerSubscribed() ||
            !owner.broker.servesOwner(
              'owner.bots.routineUndo.restore',
              WORKER_PIPELINE_OWNER_SERVED_REVISIONS[
                'owner.bots.routineUndo.restore'
              ],
            )
          ) {
            return 'try_again';
          }
          try {
            const scheduleSchema = canopyJsonObjectSchemaWithin(64 * 1024);
            const actionSchema = canopyJsonObjectSchemaWithin(256 * 1024);
            const wireUndo =
              entry.undo.kind === 'update'
                ? {
                    kind: 'update' as const,
                    definitionSha256: entry.undo.definitionSha256,
                    before: {
                      ...(entry.undo.before.name !== undefined
                        ? { name: entry.undo.before.name }
                        : {}),
                      ...(entry.undo.before.enabled !== undefined
                        ? { enabled: entry.undo.before.enabled }
                        : {}),
                      ...(entry.undo.before.schedule !== undefined
                        ? {
                            schedule: scheduleSchema.parse(
                              entry.undo.before.schedule,
                            ),
                          }
                        : {}),
                      ...(entry.undo.before.action !== undefined
                        ? {
                            action: actionSchema.parse(
                              entry.undo.before.action,
                            ),
                          }
                        : {}),
                    },
                  }
                : entry.undo;
            const answer = await raiseOwner(
              owner,
              {
                action: 'owner.bots.routineUndo.restore',
                entry: {
                  undoId: entry.undoId,
                  chatId: entry.chatId,
                  botId: entry.botId,
                  routineId: entry.routineId,
                  appliedAt: entry.appliedAt,
                  undo: wireUndo,
                },
              },
              deadlineMs,
            );
            if (answer.kind !== 'bots.routineUndo.restore') {
              throw new Error(
                'Unexpected owner response for owner.bots.routineUndo.restore.',
              );
            }
            return answer.outcome;
          } catch (error) {
            if (error instanceof PipelineHostUnavailableError) {
              return 'try_again';
            }
            throw error;
          }
        },
      }
    : undefined;

  const composed = createCoreBotsMonitorsProposalsModule({
    dataRoot: options.dataRoot,
    isEnabled: options.botsBundle.gate.isEnabled,
    refreshEnabled: options.botsBundle.gate.refresh,
    botsCore: options.botsBundle.core,
    ...(options.botsBundle.provisionPrimary
      ? { provisionPrimary: options.botsBundle.provisionPrimary }
      : {}),
    brand: options.brand,
    readPrimary,
    deliverWatcherMessage,
    ...(briefs ? { briefs } : {}),
    proposerProjects,
    readChatArchived,
    ...(defaultBotInstructions ? { defaultBotInstructions } : {}),
    ...(checkProposalAdmission ? { checkProposalAdmission } : {}),
    ...(isUnattendedTurn ? { isUnattendedTurn } : {}),
    ...(botRunsElevatedRoutine ? { botRunsElevatedRoutine } : {}),
    ...(whileNoElevatedRoutine ? { whileNoElevatedRoutine } : {}),
    ...(onInstructionsChanged ? { onInstructionsChanged } : {}),
    ...(wakeChecks ? { wakeChecks } : {}),
    ...(taskResultHost ? { taskResultHost } : {}),
    ...(readHeldTasks ? { readHeldTasks } : {}),
    ...(routineUndo ? { routineUndo } : {}),
    syncDirectory: async (directoryPath) => {
      await flushDirectory(directoryPath, { os: options.os });
    },
    ...(options.scheduleMonitorBatch
      ? { scheduleMonitorBatch: options.scheduleMonitorBatch }
      : {}),
    ...(options.taskResultReadDelaysMs
      ? { taskResultReadDelaysMs: options.taskResultReadDelaysMs }
      : {}),
    ...(options.taskResultBusyRetryMs !== undefined
      ? { taskResultBusyRetryMs: options.taskResultBusyRetryMs }
      : {}),
  });

  let stopped = false;
  let unsubscribeOwnerChange: (() => void) | null = null;
  if (owner) {
    const triggerBackgroundWork = (): void => {
      void options.botsBundle.gate
        .refresh()
        .catch(() => false)
        .then(() => {
          if (stopped) return;
          void flushPendingInstructionsChanged();
          void composed.monitors.flushAll();
          void composed.notices.flush();
          void composed.taskResults.resume();
        });
    };
    unsubscribeOwnerChange = owner.onOwnerChange((subscribed) => {
      if (subscribed && !stopped) triggerBackgroundWork();
    });
    if (owner.ownerSubscribed()) {
      triggerBackgroundWork();
    }
  }

  return {
    ...composed.module,
    services: [
      ...(composed.module.services ?? []),
      {
        name: 'core.bots.monitorsProposals.ownerSubscription',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
            unsubscribeOwnerChange?.();
            unsubscribeOwnerChange = null;
          },
        },
      },
    ],
  };
}
