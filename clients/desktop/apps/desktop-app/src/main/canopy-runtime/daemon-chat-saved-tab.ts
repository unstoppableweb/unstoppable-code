import {
  EXTERNAL_PROJECT_PROVIDERS,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { isCodexContextWindowSetting } from '@canopy/protocol/agent-model-config';
import { isCodexSpeed, withCodexSpeed } from '@canopy/protocol/codex-speed';
import {
  CoreTerminalClaudeTurnStateSchema,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import {
  isRemoteControlChatAgentProviderType,
  readClaudeConnectorAvailability,
} from '@canopy/protocol/remote-control/shell';
import { isChatThinkingLevel } from '@canopy/protocol/thinking';

type SnapshotTab =
  CanopyQueryResult<'core.chat.snapshot.get'>['tabs']['items'][number];

type SavedTabField =
  | 'pinned'
  | 'retainedCodexSpeed'
  | 'importedFrom'
  | 'interruptedTurns'
  | 'turnEnds'
  | 'autoRoutedModels'
  | 'agentUsage'
  | 'sharedRun'
  | 'lastAcceptedUserMessageId'
  | 'unacceptedTurnEnds'
  | 'forkedFrom'
  | 'memoryByMessageId'
  | 'claudeConnectorAvailability'
  | 'role'
  | 'unreadMarkedManually'
  | 'attentionDismissedAt'
  | 'markerRevision'
  | 'autoArchive'
  | 'automaticTitleState'
  | 'proposalMode'
  | 'thinkingLevelExplicit'
  | 'executionHarnessExplicitlyChosen'
  | 'claudeTerminal'
  | 'filePath'
  | 'fileViewMode'
  | 'modelExplicitlyChosen'
  | 'billingExplicitlyChosen'
  | 'defaultStampModel';

const FILE_VIEW_MODES = ['raw', 'preview', 'table', 'diff'] as const;

function storedMap<Row, Value>(
  rows: readonly Row[] | undefined,
  entry: (row: Row) => [string, Value],
): Record<string, Value> | undefined {
  return rows && Object.fromEntries(rows.map(entry));
}

export function savedModelConfig({
  settings,
  saved,
}: SnapshotTab): PersistedChatTab['modelConfig'] {
  const contextWindow = saved?.codexContextWindow;
  const thinkingLevel = settings?.thinkingLevel;
  const config = {
    ...(isChatThinkingLevel(thinkingLevel) && { thinkingLevel }),
    ...(isCodexContextWindowSetting(contextWindow) && { contextWindow }),
  };
  if (isCodexSpeed(settings?.speed))
    return withCodexSpeed(config, settings.speed);
  return Object.keys(config).length > 0 ? config : undefined;
}

function forkOrigin(
  saved: NonNullable<SnapshotTab['saved']>['forkedFrom'],
): PersistedChatTab['forkedFrom'] {
  if (saved === undefined) return undefined;
  const { continuedFromProvider, ...origin } = saved;
  return isRemoteControlChatAgentProviderType(continuedFromProvider)
    ? { ...origin, continuedFromProvider }
    : origin;
}

function savedTerminal(
  saved: NonNullable<SnapshotTab['saved']>['claudeTerminal'],
): PersistedChatTab['claudeTerminal'] {
  if (saved === undefined) return undefined;
  const turnState = CoreTerminalClaudeTurnStateSchema.safeParse(
    saved.turnState,
  );
  return {
    ...saved,
    turnState: turnState.success ? turnState.data : 'uninitialized',
  };
}

export function savedTabFields({
  facts,
  saved,
}: SnapshotTab): Pick<PersistedChatTab, SavedTabField> {
  const chosen = {
    modelExplicitlyChosen: facts?.modelExplicitlyChosen,
    billingExplicitlyChosen: facts?.billingExplicitlyChosen,
    defaultStampModel: facts?.defaultStampModel,
  };
  if (saved === undefined) return chosen;
  const { retainedCodexSpeed } = saved;
  return {
    ...chosen,
    pinned: saved.pinned,
    retainedCodexSpeed: isCodexSpeed(retainedCodexSpeed)
      ? retainedCodexSpeed
      : undefined,
    importedFrom: EXTERNAL_PROJECT_PROVIDERS.find(
      (provider) => provider === saved.importedFrom,
    ),
    interruptedTurns: storedMap(
      saved.interruptedTurns,
      ({ userMessageId, ...turn }) => [userMessageId, turn],
    ),
    turnEnds: storedMap(saved.turnEnds, ({ userMessageId, ...end }) => [
      userMessageId,
      end,
    ]),
    autoRoutedModels: storedMap(
      saved.autoRoutedModels,
      ({ userMessageId, model }) => [userMessageId, model],
    ),
    agentUsage: storedMap(saved.agentUsage, ({ toolUseId, ...usage }) => [
      toolUseId,
      usage,
    ]),
    sharedRun: saved.sharedRun,
    lastAcceptedUserMessageId: saved.lastAcceptedUserMessageId,
    unacceptedTurnEnds: storedMap(
      saved.unacceptedTurnEnds,
      ({ userMessageId, outcome }) => [userMessageId, outcome],
    ),
    forkedFrom: forkOrigin(saved.forkedFrom),
    memoryByMessageId: storedMap(
      saved.memoryByMessageId,
      ({ userMessageId, ...memory }) => [userMessageId, memory],
    ),
    claudeConnectorAvailability: readClaudeConnectorAvailability(
      saved.claudeConnectorAvailability,
    ),
    role: saved.role,
    unreadMarkedManually: saved.unreadMarkedManually,
    attentionDismissedAt: saved.attentionDismissedAt,
    markerRevision: saved.markerRevision,
    autoArchive: saved.autoArchive,
    automaticTitleState: saved.automaticTitleState,
    proposalMode: saved.proposalMode,
    thinkingLevelExplicit: saved.thinkingLevelExplicit,
    executionHarnessExplicitlyChosen: saved.executionHarnessExplicitlyChosen,
    claudeTerminal: savedTerminal(saved.claudeTerminal),
    filePath: saved.file?.empty === true ? '' : undefined,
    fileViewMode: FILE_VIEW_MODES.find((mode) => mode === saved.file?.viewMode),
  };
}
