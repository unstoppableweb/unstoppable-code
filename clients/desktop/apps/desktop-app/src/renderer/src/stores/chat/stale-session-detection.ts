import {
  isRefusedBeforeStartEventData,
  NO_BILLING_SOURCE_ERROR_CODE,
  type AgentProviderType,
  type StaleSessionInfo,
} from '@canopy/desktop-shared/types';
import { STALE_SESSION_DETECTION_THRESHOLD_MS } from './constants';
import type { ChatTab } from './types';

/**
 * Providers whose runtime reopens or rebuilds a lost session itself, so a
 * fast, empty failure is an ordinary error (a startup fault, a refused
 * attachment) rather than a session the renderer must retire. Marking such a
 * chat stale would make it read-only and drop its saved session ID, blocking
 * a next send that would have worked.
 *
 * - Cursor: a failed load starts a fresh session.
 * - Antigravity (Google): main rebuilds a missing native session from the
 *   chat's saved messages, and keeps the saved session ID on every other
 *   failure (including attachment refusals before the resume), so the next
 *   send resumes the same conversation.
 *
 * The text-based explicit expiry check does not apply to these providers
 * either; main never reports their sessions as expired that way.
 */
const PROVIDERS_THAT_RECOVER_LOST_SESSIONS: ReadonlySet<AgentProviderType> =
  new Set<AgentProviderType>(['cursor', 'antigravity']);

export function providerRecoversLostSessions(
  provider: AgentProviderType | undefined,
): boolean {
  return (
    provider !== undefined && PROVIDERS_THAT_RECOVER_LOST_SESSIONS.has(provider)
  );
}

/**
 * Error codes main emits when it refuses a turn before the provider starts
 * (CAN-10865). The saved session was never touched, so such a refusal says
 * nothing about whether it can be resumed. An allow-list: a refusal without
 * one of these codes, or the session's refused-before-start stamp
 * (CAN-10866), still reads as a possible expiry.
 */
const REFUSED_BEFORE_START_ERROR_CODES: ReadonlySet<string> = new Set([
  NO_BILLING_SOURCE_ERROR_CODE,
]);

/** Whether a terminal event is a refusal issued before the provider started. */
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

/**
 * The tab change for a session judged expired. An ordinary chat is retired:
 * read-only, with "Start new session". A Primary chat is persistent and is
 * never retired (CAN-10866): it drops the saved resume ID and stays writable,
 * so its next send starts a fresh provider session in the same chat, with the
 * transcript kept. The caller also clears the ID in main's canonical tab.
 */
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
  /** Main's canonical empty-completion verdict, which owns this state when set. */
  hasEmptyCompletionRecovery: boolean;
  cancelRequestedByUser: boolean | undefined;
  /** Read only when every cheaper check passes; this walks the transcript. */
  hasAssistantMessageAfterLastUser: () => boolean;
  suppressImplicitDetection: boolean;
  hasExplicitExpirySignal: boolean;
  /** Read only when every cheaper check passes; this walks the transcript. */
  lastTurnDurationMs: () => number | null | undefined;
  /** The terminal is a refusal before the provider started. */
  refusedBeforeStart: boolean;
}

/**
 * Whether a finished turn looks like a resume of an expired session: it
 * resumed, ended almost instantly and produced no assistant output.
 */
export function shouldDetectStaleSessionResume(
  signal: StaleSessionResumeSignal,
): boolean {
  return (
    signal.isTerminal &&
    !signal.isCancellationTerminal &&
    // Refused before any work started: the session is as resumable as before.
    !signal.refusedBeforeStart &&
    // Codex reports a missing rollout explicitly on its own send path.
    signal.provider !== 'codex' &&
    !providerRecoversLostSessions(signal.provider) &&
    signal.lastTurnWasResumeAttempt === true &&
    // Main's canonical empty-completion verdict owns this state. Replacing
    // it with the legacy stale-session transition would make the tab
    // read-only before its Resume / Try again / Report this notice can render.
    !signal.hasEmptyCompletionRecovery &&
    signal.cancelRequestedByUser !== true &&
    !signal.hasAssistantMessageAfterLastUser() &&
    (!signal.suppressImplicitDetection || signal.hasExplicitExpirySignal) &&
    (signal.lastTurnDurationMs() ?? Infinity) <
      STALE_SESSION_DETECTION_THRESHOLD_MS
  );
}
