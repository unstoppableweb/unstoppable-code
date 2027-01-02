import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  GenerateHandoffSummaryRequest,
  GenerateHandoffSummaryResponse,
  HandoffSummaryKind,
} from '@canopy/desktop-shared/types';
import type {
  CoreChatHandoffSummaryDeferredProxyRoute,
  CoreChatHandoffSummaryGenerateParams,
  CoreChatHandoffSummaryModelConfig,
  WorkerAgentHelperUsage,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { generateChatHandoffSummaryInDaemon } from '../canopy-runtime/electron-daemon-chat-handoff-summary-access';
import { continuationSummaryRecorder } from '../canopy-runtime/remote-continuation-summaries';
import { canonicalDaemonChatScope } from './cowork-migration-map';
import { withDaemonCommitGuard } from './daemon-commit-guard';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

export const DAEMON_CHAT_HANDOFF_SUMMARY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonChatHandoffSummary(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_CHAT_HANDOFF_SUMMARY_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

export interface RouteChatHandoffSummaryOptions {
  readonly request: GenerateHandoffSummaryRequest;
  readonly model?: string;
  readonly kind?: HandoffSummaryKind;
  readonly workOwner?: WorkOwner | null;
  readonly stillPaired?: () => boolean;
  readonly signal?: AbortSignal;
  readonly onProxyFallback?: (
    deferred: CoreChatHandoffSummaryDeferredProxyRoute & {
      readonly conversationText: string;
    },
  ) => Promise<{
    readonly text: string;
    readonly usage?: WorkerAgentHelperUsage;
  }>;
}

export interface RouteChatHandoffSummaryOutcome {
  readonly response: GenerateHandoffSummaryResponse;
  readonly resolvedConversationText?: string;
  readonly model?: string;
  readonly modelConfig?: CoreChatHandoffSummaryModelConfig;
  readonly usage?: WorkerAgentHelperUsage;
}

function unavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'never' },
  });
}

function mapDaemonError(error: unknown): Error {
  if (error instanceof CanopyClientError) {
    return new Error(error.payload.message || error.message);
  }
  return error instanceof Error ? error : new Error(String(error));
}

export async function routeChatHandoffSummaryToDaemon(
  options: RouteChatHandoffSummaryOptions,
): Promise<RouteChatHandoffSummaryOutcome> {
  const remember = continuationSummaryRecorder(options.request, options.kind);
  const outcome = await requestChatHandoffSummary(options);
  const { summary } = outcome.response;
  if (
    summary &&
    outcome.resolvedConversationText !== undefined &&
    options.stillPaired?.() !== false
  )
    remember?.(outcome.resolvedConversationText, summary);
  return outcome;
}

async function requestChatHandoffSummary(
  options: RouteChatHandoffSummaryOptions,
): Promise<RouteChatHandoffSummaryOutcome> {
  if (!selectDaemonChatHandoffSummary()) {
    throw unavailableError();
  }
  if (options.stillPaired?.() === false) {
    throw new Error('This computer is no longer paired with that one.');
  }

  const hostBuilt =
    options.request.chatId !== undefined &&
    (options.kind === 'continue-on-other-harness' ||
      options.kind === 'oversized-chat');
  const scope = canonicalDaemonChatScope({
    projectId: options.request.projectId,
    worktreeId: options.request.worktreeId,
  });
  const params: CoreChatHandoffSummaryGenerateParams = {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    ...(options.request.chatId !== undefined && {
      chatId: options.request.chatId,
    }),
    ...(!hostBuilt && { conversationText: options.request.conversationText }),
    ...(options.model !== undefined && { model: options.model }),
    ...(options.request.useDefaultModel !== undefined && {
      useDefaultModel: options.request.useDefaultModel,
    }),
    ...(options.kind !== undefined && { kind: options.kind }),
    ...(options.workOwner !== undefined && { workOwner: options.workOwner }),
  };

  let result;
  try {
    result = await withDaemonCommitGuard(
      options.stillPaired,
      (signal) => generateChatHandoffSummaryInDaemon(params, signal),
      options.signal,
    );
  } catch (error) {
    if (options.stillPaired?.() === false)
      throw new Error('This computer is no longer paired with that one.');
    throw mapDaemonError(error);
  }

  if (options.stillPaired?.() === false) {
    throw new Error('This computer is no longer paired with that one.');
  }

  if (result.modelUnavailable) {
    return {
      response: { modelUnavailable: result.modelUnavailable },
      ...(result.resolvedConversationText !== undefined && {
        resolvedConversationText: result.resolvedConversationText,
      }),
    };
  }

  if (result.deferredToMainProxyRoute) {
    if (!options.onProxyFallback) {
      throw new Error(
        'Handoff summary requires a local proxy route that is unavailable.',
      );
    }
    const deferredText =
      result.deferredToMainProxyRoute.conversationText ??
      result.resolvedConversationText;
    const proxyText =
      deferredText ??
      (hostBuilt ? undefined : options.request.conversationText);
    if (proxyText === undefined)
      throw new Error('The background service returned no transcript text.');
    const proxyResult = await options.onProxyFallback({
      ...result.deferredToMainProxyRoute,
      conversationText: proxyText,
    });
    if (options.stillPaired?.() === false)
      throw new Error('This computer is no longer paired with that one.');
    return {
      response: { summary: proxyResult.text },
      ...(deferredText !== undefined && {
        resolvedConversationText: deferredText,
      }),
      ...(result.model !== undefined && { model: result.model }),
      ...(result.modelConfig !== undefined && {
        modelConfig: result.modelConfig,
      }),
      ...(proxyResult.usage !== undefined && { usage: proxyResult.usage }),
    };
  }

  if (!result.summary) {
    throw new Error('Summary generation returned no content.');
  }

  return {
    response: { summary: result.summary },
    ...(result.resolvedConversationText !== undefined && {
      resolvedConversationText: result.resolvedConversationText,
    }),
    ...(result.model !== undefined && { model: result.model }),
    ...(result.modelConfig !== undefined && {
      modelConfig: result.modelConfig,
    }),
    ...(result.usage !== undefined && { usage: result.usage }),
  };
}
