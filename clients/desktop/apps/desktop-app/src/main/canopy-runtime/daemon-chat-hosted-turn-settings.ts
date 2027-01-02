import { runAgentHostRead } from '@canopy/core-client';
import {
  isCanopyAnswer,
  isCanopyInvalidResult,
} from '@canopy/core-client/outcome';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { fromPortableApprovalRule } from '@canopy/core-runtime/node/agent/approvals';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  isFileDiffContext,
  type PersistedChatMessage,
  type ClaudeForkToolResult,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_COPILOT_SECRETS_REVISION,
  CORE_CHAT_COPILOT_TURN_REVISION,
  CORE_CHAT_COWORK_CLAUDE_FOLDER_REVISION,
  CORE_CHAT_COWORK_OWED_HISTORY_REVISION,
  CORE_CHAT_COWORK_STARTER_REVISION,
  CORE_CHAT_COWORK_TURN_HOST_REVISION,
  CORE_CHAT_FORK_TOOL_RESULTS_REVISION,
  CORE_CHAT_PERSONAL_TURN_REVISION,
  CORE_CHAT_HOSTED_TURN_ARCHIVED_REVISION,
  CORE_CHAT_HOSTED_TURN_BILLING_REVISION,
  CORE_CHAT_HOSTED_TURN_MESSAGES_REVISION,
  CORE_CHAT_TERMINAL_DELIVERIES_REVISION,
  type CanopyErrorKind,
  type CoreChatCopilotTurn,
  type CoreChatCoworkStarter,
  type CoreChatCoworkTurnHost,
  type CoreChatHostedTurnSettingField,
  type CoreChatHostedTurnSettings,
  type CoreChatHostedTurnSettingsGetResult,
} from '@canopy/protocol/canopy-core';
import { isRemoteControlChatAgentProviderType } from '@canopy/protocol/remote-control/shell';
import { isDisconnectedChatRead } from '../agent-runs/background-service-refusal';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isPersistedChatMessage } from '../lib/persisted-chat-message-validation';
import { daemonSession } from './daemon-chat-route';
import {
  daemonOnly,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  isServiceBusy,
  readRepeatingWhileBusy,
} from './service-overload-repeat';

const OPERATION = 'core.chat.hostedTurnSettings.get';

export const DAEMON_HOSTED_TURN_SETTINGS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

interface HostedTurnTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly fileTab?: true;
}

export type ShownFile = Pick<
  PersistedChatTab,
  'filePath' | 'fileViewMode' | 'fileDiffContext'
>;

export type HostedTurnField = CoreChatHostedTurnSettingField;

export type HostedTurnSettings =
  | {
      readonly status: 'read';
      readonly archived?: true;
      readonly personalTurn?: boolean;
      readonly terminalPlanDeliveries?: PersistedChatTab['terminalPlanDeliveries'];
      readonly stored: Pick<PersistedChatTab, HostedTurnField>;
      readonly answered: readonly HostedTurnField[];
      readonly unreadable: readonly HostedTurnField[];
      readonly model?: string | null;
      readonly legacyForkProjection?: true;
      readonly claudeForkResumeAt?: string;
      readonly claudeForkToolResults?: ClaudeForkToolResult[];
      readonly file?: ShownFile;
      readonly switchBackSettlesHistory?: boolean;
      readonly bringsOwedHistory?: true;
      readonly coworkTurnHost?: CoreChatCoworkTurnHost;
      readonly copilotTurn?: CoreChatCopilotTurn;
      readonly bringsCopilotHistory?: true;
      readonly hidesCopilotSecrets?: true;
      readonly readsCreditsPeriod?: true;
    }
  | {
      readonly status: 'missing';
      readonly archiveSearched?: true;
      readonly coworkTurnHost?: CoreChatCoworkTurnHost;
      readonly copilotTurn?: CoreChatCopilotTurn;
      readonly hidesCopilotSecrets?: true;
      readonly readsCreditsPeriod?: true;
    }
  | {
      readonly status: 'unread';
      readonly kind?: CanopyErrorKind;
      readonly disconnected?: true;
      readonly busy?: true;
    };

function storedSettings({
  providerType,
  forkedFrom,
  sessionApprovalRules,
  ...settings
}: CoreChatHostedTurnSettings): Pick<PersistedChatTab, HostedTurnField> {
  return {
    ...settings,
    providerType: isRemoteControlChatAgentProviderType(providerType)
      ? providerType
      : undefined,
    sessionApprovalRules: sessionApprovalRules?.map(fromPortableApprovalRule),
    providerSwitchSeedPending: settings.providerSwitchSeedPending === true,
    forkedFrom: forkedFrom && {
      ...forkedFrom,
      continuedFromProvider: isRemoteControlChatAgentProviderType(
        forkedFrom.continuedFromProvider,
      )
        ? forkedFrom.continuedFromProvider
        : undefined,
    },
  };
}

export interface HostedTurnSettingsOptions {
  readonly includeBillingChoice?: true;
  readonly coworkTurn?: {
    readonly agent: string | null;
    readonly startedBy?: CoreChatCoworkStarter;
    readonly unattended?: true;
  };
  readonly checkCopilotTurn?: true;
  readonly includeArchived?: true;
  readonly timeoutMs?: number;
  readonly askOnce?: true;
  readonly route?: () => AgentHostRoute;
  readonly session?: () => Promise<
    Pick<ElectronDaemonClient, 'query'> &
      Partial<Pick<ElectronDaemonClient, 'manifest'>>
  >;
}

function coworkTurnRevision({
  startedBy,
  unattended,
}: NonNullable<HostedTurnSettingsOptions['coworkTurn']>): number {
  return startedBy || unattended
    ? CORE_CHAT_COWORK_STARTER_REVISION
    : CORE_CHAT_COWORK_TURN_HOST_REVISION;
}

async function claudeFolderNamed(
  projectId: string,
): Promise<{ readonly claudeFolder?: string | null }> {
  const { claudeFolderOf } = await import('./electron-daemon-owner');
  const place = await claudeFolderOf(projectId);
  if (!place) return { claudeFolder: null };
  return place.followed && place.path !== undefined
    ? { claudeFolder: place.path }
    : {};
}

async function readOnDaemon(
  target: HostedTurnTarget,
  {
    route,
    session = daemonSession,
    timeoutMs,
    askOnce,
    includeBillingChoice,
    coworkTurn,
    checkCopilotTurn,
    includeArchived,
  }: HostedTurnSettingsOptions,
  includeMessages?: 'copied' | 'full',
): Promise<
  CoreChatHostedTurnSettingsGetResult & {
    readonly bringsOwedHistory: boolean;
    readonly servesCopilotSecrets: boolean;
    readonly archiveSearched: boolean;
    legacyForkProjection?: true;
  }
> {
  if (
    resolveDaemonChatRoute(DAEMON_HOSTED_TURN_SETTINGS_PLATFORMS, {
      ...(route && { route }),
    })() !== 'daemon'
  )
    throw daemonOnly(OPERATION);
  const scope = canonicalDaemonRoutedChatScope({
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
  });
  return runAgentHostRead({
    operation: OPERATION,
    daemon: async (attempt) => {
      const client = await session();
      attempt.markReached();
      const revision = client.manifest?.schemaRevisions?.get(OPERATION) ?? 0;
      if (includeMessages && revision < CORE_CHAT_HOSTED_TURN_MESSAGES_REVISION)
        throw canopyCapabilityUnavailableError();
      const bringsOwedHistory =
        revision >= CORE_CHAT_COWORK_OWED_HISTORY_REVISION;
      const archiveSearched =
        includeArchived === true &&
        !includeMessages &&
        !target.fileTab &&
        revision >= CORE_CHAT_HOSTED_TURN_ARCHIVED_REVISION;
      const params = {
        scope,
        chatId: target.chatId,
        ...(target.fileTab && { fileTab: true as const }),
        ...(includeMessages && { includeMessages }),
        ...(includeBillingChoice &&
          !includeMessages &&
          !target.fileTab &&
          revision >= CORE_CHAT_HOSTED_TURN_BILLING_REVISION && {
            includeBillingChoice: true as const,
          }),
        ...(!includeMessages &&
          revision >= CORE_CHAT_TERMINAL_DELIVERIES_REVISION && {
            includeTerminalPlanDeliveries: true as const,
          }),
        ...(coworkTurn &&
          !target.fileTab &&
          revision >= coworkTurnRevision(coworkTurn) && {
            coworkTurn: {
              ...coworkTurn,
              ...(bringsOwedHistory && { leavesOwedHistory: true as const }),
              ...(revision >= CORE_CHAT_COWORK_CLAUDE_FOLDER_REVISION &&
                (await claudeFolderNamed(target.projectId))),
            },
          }),
        ...(checkCopilotTurn &&
          !includeMessages &&
          !target.fileTab &&
          revision >= CORE_CHAT_COPILOT_TURN_REVISION && {
            checkCopilotTurn: true as const,
          }),
        ...(!includeMessages &&
          !target.fileTab &&
          revision >= CORE_CHAT_FORK_TOOL_RESULTS_REVISION && {
            includeForkToolResults: true as const,
          }),
        ...(!includeMessages &&
          !target.fileTab &&
          revision >= CORE_CHAT_PERSONAL_TURN_REVISION && {
            checkPersonalTurn: true as const,
          }),
        ...(archiveSearched && { includeArchived: true as const }),
      };
      const deadlineAt =
        timeoutMs === undefined
          ? undefined
          : new Date(Date.now() + timeoutMs).toISOString();
      const read = (): Promise<CoreChatHostedTurnSettingsGetResult> =>
        deadlineAt === undefined
          ? client.query('core.chat.hostedTurnSettings.get', params)
          : client.query('core.chat.hostedTurnSettings.get', params, {
              metadata: { deadlineAt },
            });
      const result = await (askOnce
        ? read()
        : readRepeatingWhileBusy(read, deadlineAt));
      return {
        ...result,
        bringsOwedHistory,
        servesCopilotSecrets: revision >= CORE_CHAT_COPILOT_SECRETS_REVISION,
        archiveSearched,
        ...(revision < CORE_CHAT_FORK_TOOL_RESULTS_REVISION &&
          result.chat?.settings.forkedFrom?.modelContext === 'fresh' && {
            legacyForkProjection: true as const,
          }),
      };
    },
  });
}

const COPILOT_TURN_UNANSWERED: CoreChatCopilotTurn = {
  kind: 'unavailable',
  reasons: ['runner_not_ready'],
};

export async function readHostedTurnSettings(
  target: HostedTurnTarget,
  options: HostedTurnSettingsOptions = {},
): Promise<HostedTurnSettings> {
  let answered = false;
  try {
    const {
      chat,
      fileTab,
      coworkTurnHost,
      copilotTurn,
      bringsOwedHistory,
      servesCopilotSecrets,
      archiveSearched,
      legacyForkProjection,
    } = await readOnDaemon(target, options);
    const host = {
      ...(coworkTurnHost && { coworkTurnHost }),
      ...(options.checkCopilotTurn && {
        copilotTurn: copilotTurn ?? COPILOT_TURN_UNANSWERED,
      }),
      ...(options.checkCopilotTurn &&
        servesCopilotSecrets && {
          hidesCopilotSecrets: true as const,
          readsCreditsPeriod: true as const,
        }),
    };
    answered = true;
    if (target.fileTab)
      return fileTab
        ? {
            status: 'read',
            stored: {},
            answered: [],
            unreadable: [],
            file: {
              filePath: fileTab.filePath,
              fileViewMode: fileTab.fileViewMode,
              fileDiffContext: isFileDiffContext(fileTab.fileDiffContext)
                ? fileTab.fileDiffContext
                : undefined,
            },
          }
        : { status: 'missing' };
    if (!chat)
      return {
        status: 'missing',
        ...host,
        ...(archiveSearched && { archiveSearched }),
      };
    if (chat.model === undefined) return { status: 'unread' };
    return {
      status: 'read',
      ...host,
      ...(chat.archived && { archived: chat.archived }),
      ...(options.checkCopilotTurn &&
        servesCopilotSecrets && {
          bringsCopilotHistory: true as const,
        }),
      stored: storedSettings(chat.settings),
      ...(legacyForkProjection && { legacyForkProjection }),
      personalTurn: chat.personalTurn === true,
      ...(chat.terminalPlanDeliveries && {
        terminalPlanDeliveries: chat.terminalPlanDeliveries,
      }),
      answered: chat.answered,
      unreadable: chat.unreadable,
      model: chat.model,
      ...(chat.claudeForkResumeAt === undefined
        ? {}
        : { claudeForkResumeAt: chat.claudeForkResumeAt }),
      ...(chat.claudeForkToolResults && {
        claudeForkToolResults: chat.claudeForkToolResults,
      }),
      ...(chat.switchBackSettlesHistory === true && {
        switchBackSettlesHistory: true,
      }),
      ...(bringsOwedHistory && { bringsOwedHistory }),
    };
  } catch (error) {
    const typed = typedChatDaemonError(error);
    const kind = answered
      ? 'internal'
      : typed instanceof CanopyOperationError
        ? typed.payload.kind
        : undefined;
    const known =
      answered ||
      kind !== 'internal' ||
      isCanopyAnswer(error) ||
      isCanopyInvalidResult(error);
    logMainProcessWarn(
      '[chat-turn] Could not read the stored settings of a chat for its turn',
      { kind: kind ?? 'other' },
    );
    const busy: { busy?: true } = isServiceBusy(typed) ? { busy: true } : {};
    return {
      status: 'unread',
      ...(kind !== undefined && known && { kind }),
      ...(!answered &&
        isDisconnectedChatRead(typed) && { disconnected: true as const }),
      ...busy,
    };
  }
}

const MESSAGES_UNREAD =
  "This chat's earlier messages could not be read, so the agent was not started. Your message was kept. Try again.";

function messagesUnread(error: unknown): Error {
  const typed = typedChatDaemonError(error);
  if (
    typed instanceof CanopyOperationError &&
    typed.payload.kind === 'capability_unavailable'
  )
    return typed;
  return typed instanceof CanopyOperationError
    ? new CanopyOperationError(
        { ...typed.payload, message: MESSAGES_UNREAD },
        typed,
      )
    : Object.defineProperty(new Error(MESSAGES_UNREAD), 'cause', {
        value: typed,
        configurable: true,
        writable: true,
      });
}

export async function readHostedTurnMessages(
  target: HostedTurnTarget,
  which: 'copied' | 'full',
  options: HostedTurnSettingsOptions = {},
): Promise<PersistedChatMessage[]> {
  let chat: CoreChatHostedTurnSettingsGetResult['chat'];
  try {
    ({ chat } = await readOnDaemon(
      target,
      { ...options, askOnce: true },
      which,
    ));
  } catch (error) {
    throw messagesUnread(error);
  }
  if (chat?.messages === null)
    throw new Error(
      'This conversation is too large to hand to the agent. Fork from an earlier message.',
    );
  const messages: unknown = chat?.messages;
  if (!Array.isArray(messages) || !messages.every(isPersistedChatMessage))
    throw new Error(MESSAGES_UNREAD);
  return messages;
}
