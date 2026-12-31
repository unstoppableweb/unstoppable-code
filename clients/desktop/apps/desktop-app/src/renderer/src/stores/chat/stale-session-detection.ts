import {
  isRefusedBeforeStartEventData,
  NO_BILLING_SOURCE_ERROR_CODE,
  type AgentProviderType,
  type StaleSessionInfo,
} from '@canopy/desktop-shared/types';
import { STALE_SESSION_DETECTION_THRESHOLD_MS } from './constants';
import type { ChatTab } from './types';

const PROVIDERS_THAT_RECOVER_LOST_SESSIONS: ReadonlySet<AgentProviderType> =
  new Set<AgentProviderType>(['cursor', 'antigravity']);

export function providerRecoversLostSessions(
  provider: AgentProviderType | undefined,
): boolean {
  return (
    provider !== undefined && PROVIDERS_THAT_RECOVER_LOST_SESSIONS.has(provider)
  );
}

const REFUSED_BEFORE_START_ERROR_CODES: ReadonlySet<string> = new Set([
  NO_BILLING_SOURCE_ERROR_CODE,
]);

export function isRefusedBeforeStartErrorData(
  data: Readonly<Record<string, unknown>>,
): boolean {
  return (
    isRefusedBeforeStartEventData(data) ||
    (data.type === 'error' &&
      typeof data.error_code === 'string' &&
      REFUSED_BEFORE_START_ERROR_CODES.has(data.error_code))
  );
}

export function staleSessionTabPatch(
  tab: Pick<ChatTab, 'role' | 'sdkSessionId'>,
  info: StaleSessionInfo,
): Partial<ChatTab> {
  const cleared = {
    sdkSessionId: undefined,
    claudeForkSessionOnNextSend: undefined,
    lastTurnWasResumeAttempt: undefined,
    cancelRequestedByUser: undefined,
  };
  if (tab.role === 'primary') return cleared;
  return {
    ...cleared,
    staleSessionDetected: info,
    staleSessionResumeId: tab.sdkSessionId,
    readOnly: true,
  };
}

export interface StaleSessionResumeSignal {
  isTerminal: boolean;
  isCancellationTerminal: boolean;
  provider: AgentProviderType | undefined;
  lastTurnWasResumeAttempt: boolean | undefined;
  hasEmptyCompletionRecovery: boolean;
  cancelRequestedByUser: boolean | undefined;
  hasAssistantMessageAfterLastUser: () => boolean;
  suppressImplicitDetection: boolean;
  hasExplicitExpirySignal: boolean;
  lastTurnDurationMs: () => number | null | undefined;
  refusedBeforeStart: boolean;
}

export function shouldDetectStaleSessionResume(
  signal: StaleSessionResumeSignal,
): boolean {
  return (
    signal.isTerminal &&
    !signal.isCancellationTerminal &&
    !signal.refusedBeforeStart &&
    signal.provider !== 'codex' &&
    !providerRecoversLostSessions(signal.provider) &&
    signal.lastTurnWasResumeAttempt === true &&
    !signal.hasEmptyCompletionRecovery &&
    signal.cancelRequestedByUser !== true &&
    !signal.hasAssistantMessageAfterLastUser() &&
    (!signal.suppressImplicitDetection || signal.hasExplicitExpirySignal) &&
    (signal.lastTurnDurationMs() ?? Infinity) <
      STALE_SESSION_DETECTION_THRESHOLD_MS
  );
}
