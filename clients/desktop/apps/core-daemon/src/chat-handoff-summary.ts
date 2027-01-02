import {
  canopyCancelledError,
  canopyCapabilityUnavailableError,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { StructuredHelperService } from '@canopy/core-runtime/node/agent/helpers';
import {
  buildHandoffSummaryInputFromTranscript,
  createCoreChatHandoffSummaryModule,
  type CoreChatHandoffSummaryHost,
  type HandoffSummaryPreferencesSnapshot,
} from '@canopy/core-runtime/node/chat/handoff-summary';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CORE_CHAT_HANDOFF_SUMMARY_GRANTS,
  type CoreChatHandoffSummaryModelConfig,
  type CoreChatHandoffSummaryThinkingLevel,
  type CoreChatHandoffSummaryUnavailableReason,
} from '@canopy/protocol/canopy-core';
import {
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
} from '@canopy/protocol/codex-speed';
import {
  guardDaemonChatBotEntry,
  resolveDaemonChatStorageDirectory,
} from './chat-host-ports';
import { translateChatReadError } from './chat-host-reads';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';

export const CORE_CHAT_HANDOFF_SUMMARY_CALLER_GRANTS = [
  CORE_CHAT_HANDOFF_SUMMARY_GRANTS.generate,
] as const;

export interface DaemonChatHandoffSummaryOptions {
  readonly dataRoot: string;
  readonly readPreferences: () => Promise<
    HandoffSummaryPreferencesSnapshot | undefined
  >;
  readonly helperService: () => StructuredHelperService | undefined;
  readonly getChatRepository?: () => DaemonHandoffTranscriptSource | undefined;
  readonly onError?: (message: string, error: unknown) => void;
  readonly readTranscriptForHandoff?: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    signal: AbortSignal,
  ) => Promise<string>;
  readonly admitScope?: (
    projectId: string,
    worktreeId: string,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly findModelProblem?: (
    model: string,
  ) => CoreChatHandoffSummaryUnavailableReason | undefined;
  readonly timeoutMs?: number;
}

const daemonModelFacts = createDaemonPreferenceModelFacts({
  platform: process.platform,
});

function defaultFindHandoffModelProblem(
  model: string,
): CoreChatHandoffSummaryUnavailableReason | undefined {
  if (!daemonModelFacts.modelSource(model)) {
    return daemonModelFacts.isOllamaModel(model)
      ? 'local-unavailable'
      : 'unavailable';
  }
  const harness = daemonModelFacts.executionHarness(model);
  return harness === 'claude' || harness === 'codex'
    ? undefined
    : 'unsupported';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseContextWindow(
  value: unknown,
): CoreChatHandoffSummaryModelConfig['contextWindow'] {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (
    value === 'maximum' ||
    value === 'model-default' ||
    value === 'standard-pricing'
  ) {
    return value;
  }
  return undefined;
}

function resolveDaemonCodexModelConfig(
  thinkingLevel: CoreChatHandoffSummaryThinkingLevel,
  providerDefaults: Readonly<Record<string, unknown>> | undefined,
): CoreChatHandoffSummaryModelConfig {
  const codexDefault =
    providerDefaults && isRecord(providerDefaults.codex)
      ? providerDefaults.codex
      : undefined;
  const speed = readCodexSpeedRecord(codexDefault) ?? DEFAULT_CODEX_SPEED;
  const contextWindow = codexDefault
    ? parseContextWindow(codexDefault.contextWindow)
    : undefined;
  return {
    thinkingLevel,
    speed,
    ...(contextWindow !== undefined && { contextWindow }),
  };
}

const CHAT_PORTS_MISSING = 'Daemon chat host ports are not installed';

function isChatPortsMissing(error: unknown): boolean {
  return error instanceof Error && error.message === CHAT_PORTS_MISSING;
}

export async function admitDaemonHandoffSummaryScope(
  projectId: string,
  worktreeId: string,
  signal?: AbortSignal,
): Promise<string> {
  let storageDir: string;
  try {
    storageDir = resolveDaemonChatStorageDirectory(projectId, worktreeId);
    await guardDaemonChatBotEntry(projectId, [storageDir]);
  } catch (error) {
    if (isChatPortsMissing(error))
      throw canopyCapabilityUnavailableError(
        'This background service cannot check chat scopes, so it cannot summarize chats.',
      );
    translateChatReadError(error, 'snapshot');
  }
  if (signal?.aborted) throw canopyCancelledError();
  return storageDir;
}

export type DaemonHandoffTranscriptSource = Pick<
  ChatStateV2Repository,
  'consumeTranscript'
>;

async function defaultReadTranscriptForHandoff(
  projectId: string,
  worktreeId: string,
  chatId: string,
  signal: AbortSignal,
  getChatRepository:
    | (() => DaemonHandoffTranscriptSource | undefined)
    | undefined,
): Promise<string> {
  if (signal.aborted) throw canopyCancelledError();
  const repository = getChatRepository?.();
  if (!repository)
    throw canopyCapabilityUnavailableError(
      "This background service doesn't hold these chats yet, so it cannot read their transcript.",
    );
  const text = await repository.consumeTranscript(
    { projectId, worktreeId },
    chatId,
    false,
    buildHandoffSummaryInputFromTranscript,
  );
  if (signal.aborted) throw canopyCancelledError();
  return text;
}

export function createDaemonChatHandoffSummaryModule(
  options: DaemonChatHandoffSummaryOptions,
): RuntimeModule {
  const host: CoreChatHandoffSummaryHost = {
    dataRoot: options.dataRoot,
    readPreferences: options.readPreferences,
    findModelProblem:
      options.findModelProblem ?? defaultFindHandoffModelProblem,
    isOllamaModel: (model) => daemonModelFacts.isOllamaModel(model),
    resolveCodexModelConfig: resolveDaemonCodexModelConfig,
    admitScope:
      options.admitScope ??
      (async (projectId, worktreeId, signal): Promise<void> => {
        await admitDaemonHandoffSummaryScope(projectId, worktreeId, signal);
      }),
    readTranscriptForHandoff:
      options.readTranscriptForHandoff ??
      ((projectId, worktreeId, chatId, signal): Promise<string> =>
        defaultReadTranscriptForHandoff(
          projectId,
          worktreeId,
          chatId,
          signal,
          options.getChatRepository,
        )),
    helperService: options.helperService,
    ...(options.onError && { onError: options.onError }),
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
  };

  return createCoreChatHandoffSummaryModule(host);
}
