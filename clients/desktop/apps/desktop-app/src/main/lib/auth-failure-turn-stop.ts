import type { BrowserWindow } from 'electron';
import type {
  AuthDependencyFailure,
  CanopyAuthFailureEventData,
} from '@canopy/protocol/auth-recovery';
import type { UsageInitiationSource } from '@canopy/execution-engine/types/observability';
import {
  isAutoResumeSafeToolName,
  isBackgroundInitiationSource,
  isForegroundInitiationSource,
  selectRecoverableAuthFailures,
} from '@canopy/desktop-shared/lib/auth-failure-turn-policy';
import { cancelChatTurn, tearDownMainHostedTurn } from './chat-turn-cancel';
import { showOsNotification } from '../ipc/os-notifications';
import { isSpaceNotificationDeliverable } from './space-notification-gate';
import { resolveSpaceNotificationScope } from './space-notification-scope';
import { getRuntimeAppName } from './app-identity';

export interface AuthFailureChatTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface PendingAuthResume {
  target: AuthFailureChatTarget;
  dependencyIds: string[];
  failures: AuthDependencyFailure[];
  autoResumeSafe: boolean;
  foreground: boolean;
  toolName?: string;
  satisfiedDependencyIds: string[];
  stopGroupId?: string;
  modelAccount?: string;
  recordedAt: number;
}

export const PENDING_AUTH_RESUME_TTL_MS = 15 * 60_000;

const MAX_PENDING_AUTH_RESUMES = 128;

const pendingByChat = new Map<string, PendingAuthResume>();
const claimedByChat = new Map<string, PendingAuthResume>();

function chatKey(target: AuthFailureChatTarget): string {
  return `${target.projectId}:${target.worktreeId}:${target.chatId}`;
}

function prune(now: number): void {
  for (const [key, entry] of Array.from(pendingByChat.entries())) {
    if (now - entry.recordedAt > PENDING_AUTH_RESUME_TTL_MS) {
      pendingByChat.delete(key);
    }
  }
  for (const [key, entry] of Array.from(claimedByChat.entries())) {
    if (now - entry.recordedAt > PENDING_AUTH_RESUME_TTL_MS)
      claimedByChat.delete(key);
  }
  while (pendingByChat.size > MAX_PENDING_AUTH_RESUMES) {
    const oldest = pendingByChat.keys().next();
    if (oldest.done) break;
    pendingByChat.delete(oldest.value);
  }
}

export interface StopTurnForAuthFailureInput {
  target: AuthFailureChatTarget;
  event: CanopyAuthFailureEventData;
  toolName?: string;
  batchHasUnresolvedToolCalls?: boolean;
  stopGroupId?: string;
  initiationSource?: UsageInitiationSource;
  modelAccount?: string;
  modelAccountUnknown?: true;
  stopMainHosted?: () => Promise<unknown>;
  getWindow: () => BrowserWindow | null;
  now?: number;
}

export interface StopTurnForAuthFailureResult {
  stopped: boolean;
  autoResumeSafe: boolean;
  notified: boolean;
}

function buildNotificationBody(
  failures: readonly AuthDependencyFailure[],
): string {
  const names = failures.map((failure) => failure.displayName);
  const appName = getRuntimeAppName();
  if (names.length === 1) {
    return `${names[0]} needs to be reconnected before this run can continue. Open ${appName} to reconnect it.`;
  }
  return `${names.join(', ')} need to be reconnected before this run can continue. Open ${appName} to reconnect them.`;
}

export async function notifyAuthFailure(
  target: AuthFailureChatTarget,
  failures: readonly AuthDependencyFailure[],
  getWindow: () => BrowserWindow | null,
): Promise<boolean> {
  const scope = await resolveSpaceNotificationScope(target);
  if (scope !== null && !isSpaceNotificationDeliverable(scope, 'attention'))
    return false;
  return showOsNotification(
    {
      id: `auth-recovery:${chatKey(target)}`,
      title: 'A connection needs attention',
      body: buildNotificationBody(failures),
    },
    getWindow,
  ).shown;
}

export async function stopTurnForAuthFailure(
  input: StopTurnForAuthFailureInput,
): Promise<StopTurnForAuthFailureResult> {
  const failures = selectRecoverableAuthFailures(input.event);
  if (failures.length === 0) {
    return { stopped: false, autoResumeSafe: false, notified: false };
  }

  const now = input.now ?? Date.now();
  const foreground = isForegroundInitiationSource(input.initiationSource);
  const autoResumeSafe =
    foreground &&
    isAutoResumeSafeToolName(input.toolName) &&
    input.batchHasUnresolvedToolCalls !== true &&
    input.modelAccountUnknown !== true;

  prune(now);
  const key = chatKey(input.target);
  claimedByChat.delete(key);
  const existing = pendingByChat.get(key);
  const merging =
    existing !== undefined &&
    input.stopGroupId !== undefined &&
    existing.stopGroupId === input.stopGroupId;

  if (merging && existing !== undefined) {
    for (const failure of failures) {
      if (existing.dependencyIds.includes(failure.dependencyId)) continue;
      existing.dependencyIds.push(failure.dependencyId);
      existing.failures.push(failure);
    }
    existing.autoResumeSafe = existing.autoResumeSafe && autoResumeSafe;
  } else {
    pendingByChat.set(key, {
      target: input.target,
      dependencyIds: failures.map((failure) => failure.dependencyId),
      failures: [...failures],
      autoResumeSafe,
      foreground,
      satisfiedDependencyIds: [],
      ...(input.stopGroupId !== undefined
        ? { stopGroupId: input.stopGroupId }
        : {}),
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      ...(input.modelAccount !== undefined
        ? { modelAccount: input.modelAccount }
        : {}),
      recordedAt: now,
    });
  }

  if (!merging) {
    if (input.stopMainHosted)
      await tearDownMainHostedTurn(input.target, input.stopMainHosted);
    else await cancelChatTurn(input.target, { preserveAuthRecovery: true });
  }

  const notified =
    !merging && isBackgroundInitiationSource(input.initiationSource)
      ? await notifyAuthFailure(input.target, failures, input.getWindow)
      : false;

  return { stopped: true, autoResumeSafe, notified };
}

if (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__) {
  Object.defineProperty(globalThis, '__CANOPY_E2E_STOP_AUTH_FAILURE__', {
    configurable: true,
    value: stopTurnForAuthFailure,
  });
}

export function clearPendingAuthResume(target: AuthFailureChatTarget): void {
  pendingByChat.delete(chatKey(target));
  claimedByChat.delete(chatKey(target));
}

export function isAuthResumeClaimCurrent(pending: PendingAuthResume): boolean {
  return (
    claimedByChat.get(chatKey(pending.target)) === pending &&
    Date.now() - pending.recordedAt <= PENDING_AUTH_RESUME_TTL_MS
  );
}

export function finishAuthResumeClaim(pending: PendingAuthResume): void {
  if (claimedByChat.get(chatKey(pending.target)) === pending)
    claimedByChat.delete(chatKey(pending.target));
}

export function returnAuthResumeClaim(pending: PendingAuthResume): void {
  const key = chatKey(pending.target);
  const waits = isAuthResumeClaimCurrent(pending) && !pendingByChat.has(key);
  finishAuthResumeClaim(pending);
  if (waits) pendingByChat.set(key, pending);
}

export function takePendingAuthResumesForMcpServer(
  serverId: string,
  configId: string,
  now: number = Date.now(),
): PendingAuthResume[] {
  return takeSatisfiedAuthResumes(
    (failure) =>
      failure.recovery.kind === 'mcp_oauth' &&
      failure.recovery.serverId === serverId &&
      failure.recovery.configId === configId,
    now,
  );
}

export function takePendingAuthResumesForGitHub(
  now: number = Date.now(),
): PendingAuthResume[] {
  return takeSatisfiedAuthResumes(
    (failure) =>
      failure.recovery.kind === 'github_login' &&
      failure.dependencyClass === 'integration' &&
      failure.dependencyId === 'integration:github',
    now,
  );
}

function takeSatisfiedAuthResumes(
  matches: (failure: AuthDependencyFailure) => boolean,
  now: number,
): PendingAuthResume[] {
  prune(now);
  const claimed: PendingAuthResume[] = [];
  for (const [key, entry] of Array.from(pendingByChat.entries())) {
    const satisfiedNow = entry.failures.filter(matches);
    if (satisfiedNow.length === 0) continue;
    for (const failure of satisfiedNow) {
      if (entry.satisfiedDependencyIds.includes(failure.dependencyId)) continue;
      entry.satisfiedDependencyIds.push(failure.dependencyId);
    }

    const outstanding = entry.failures.some(
      (failure) => !entry.satisfiedDependencyIds.includes(failure.dependencyId),
    );
    if (outstanding) continue;

    pendingByChat.delete(key);
    claimedByChat.set(key, entry);
    claimed.push(entry);
  }
  return claimed;
}
