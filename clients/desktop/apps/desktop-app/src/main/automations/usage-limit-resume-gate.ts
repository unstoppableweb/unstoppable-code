import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isUsageResumeCheck } from '@canopy/protocol/automations';
import type {
  AutomationAction,
  PersistedChatTab,
  ProviderUsageSummary,
  UsageLimitedChatEntry,
  UsageLimitedChatTarget,
  UsageLimitResumeInterruption,
} from '@canopy/desktop-shared/types';
import {
  classifyUsageLimitResume,
  nextUsageLimitResumeCheckAt,
  normalizeUsageResumeAccount,
  USAGE_RESUME_EXPIRED,
  USAGE_RESUME_EXPIRY_MS,
  USAGE_RESUME_FRESHNESS_MS,
  USAGE_RESUME_UNCHECKABLE,
} from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import {
  getProviderUsageLock,
  getProviderUsageLockState,
  type ProviderUsageLock,
} from '../agents/provider-usage-lock';

export const USAGE_RESUME_INELIGIBLE =
  'This scheduled resume no longer matches an eligible interruption.';
export { USAGE_RESUME_EXPIRED };
const BATCH_TIMEOUT_MS = 15_000;

type Provider = UsageLimitResumeInterruption['provider'];
type SessionPrompt = Extract<
  AutomationAction,
  { type: 'worktree_session_prompt' }
>;
export type UsageResumeAction = SessionPrompt & {
  resumeWhen: 'provider_usage_clear';
};

export function isUsageResumeAction(
  action: AutomationAction,
): action is UsageResumeAction {
  return isUsageResumeCheck(action);
}

export function usageResumeTarget(
  action: SessionPrompt,
): UsageLimitedChatTarget {
  return {
    projectId: action.workspaceId,
    worktreeId: action.worktreeId,
    chatId: action.chatId,
  };
}

export function findUsageResumeEntry(
  entries: UsageLimitedChatEntry[],
  target: UsageLimitedChatTarget,
): UsageLimitedChatEntry | undefined {
  const worktreeId = worktreeIdForSavedReference(
    target.projectId,
    target.worktreeId,
  );
  return entries.find(
    (entry) =>
      entry.projectId === target.projectId &&
      entry.chatId === target.chatId &&
      (entry.worktreeId === target.worktreeId ||
        worktreeIdForSavedReference(entry.projectId, entry.worktreeId) ===
          worktreeId),
  );
}

export function usageResumeBinding(
  entry: UsageLimitedChatEntry | undefined,
): UsageLimitResumeInterruption | undefined {
  if (
    !entry ||
    entry.accountProxyConnectionId ||
    (entry.resumeReason && entry.resumeReason !== 'usage_limit') ||
    (entry.provider !== 'claude' && entry.provider !== 'codex') ||
    !entry.interruptedUserMessageId ||
    !Number.isFinite(entry.detectedAt) ||
    entry.detectedAt <= 0
  )
    return undefined;
  const accountEmail = normalizeUsageResumeAccount(
    entry.usageResumeAccountEmail,
  );
  if (!accountEmail) return undefined;
  return {
    provider: entry.provider,
    detectedAt: entry.detectedAt,
    userMessageId: entry.interruptedUserMessageId,
    accountEmail,
  };
}

export function matchesUsageResumeBinding(
  expected: UsageLimitResumeInterruption | undefined,
  actual: UsageLimitResumeInterruption | undefined,
): boolean {
  return (
    !!expected &&
    !!actual &&
    expected.provider === actual.provider &&
    expected.detectedAt === actual.detectedAt &&
    expected.userMessageId === actual.userMessageId &&
    typeof expected.accountEmail === 'string' &&
    normalizeUsageResumeAccount(expected.accountEmail) === actual.accountEmail
  );
}

export interface RestartResumeInterruption {
  provider: string;
  detectedAt: number;
  userMessageId: string;
}

export function restartResumeCurrent(
  restart: RestartResumeInterruption,
  tab:
    | Pick<
        PersistedChatTab,
        'providerType' | 'interruptedTurns' | 'lastAcceptedUserMessageId'
      >
    | undefined,
): boolean {
  const turn = tab?.interruptedTurns?.[restart.userMessageId];
  return (
    tab?.lastAcceptedUserMessageId === restart.userMessageId &&
    !turn?.resumedBy &&
    !turn?.abandoned &&
    tab.providerType === restart.provider
  );
}

export function restartRegistryCurrent(
  restart: RestartResumeInterruption,
  entry:
    | Pick<
        UsageLimitedChatEntry,
        'resumeReason' | 'interruptedUserMessageId' | 'detectedAt'
      >
    | undefined,
): boolean {
  return (
    entry?.resumeReason === 'app_shutdown' &&
    entry.interruptedUserMessageId === restart.userMessageId &&
    entry.detectedAt === restart.detectedAt
  );
}

export function usageResumeExpired(createdAt: number, now: number): boolean {
  return now >= createdAt + USAGE_RESUME_EXPIRY_MS;
}

interface UsageRead {
  summary: ProviderUsageSummary | undefined;
  freshnessMs: number;
  currentAccountEmail: string | undefined;
  signedInAccountEmail?: string;
  refreshFailed?: boolean;
}

const ACCOUNT_SWITCH_RECHECK_MS = 60_000;

export function usageResumeAccountFor(
  binding: UsageLimitResumeInterruption,
  signedInAccountEmail: string | undefined,
): { interruption: UsageLimitResumeInterruption; rebound: boolean } {
  const signedIn = normalizeUsageResumeAccount(signedInAccountEmail);
  return signedIn &&
    signedIn !== normalizeUsageResumeAccount(binding.accountEmail)
    ? { interruption: { ...binding, accountEmail: signedIn }, rebound: true }
    : { interruption: binding, rebound: false };
}

function readSpeaksForAnotherAccount(
  read: UsageRead,
  interruption: UsageLimitResumeInterruption,
): boolean {
  return (
    normalizeUsageResumeAccount(read.summary?.accountEmail) !==
    interruption.accountEmail
  );
}

interface GateDependencies {
  now: () => number;
  readRegistry: () => Promise<UsageLimitedChatEntry[]>;
  refresh: (provider: Provider) => Promise<UsageRead>;
  wakeBy?: (provider: Provider) => number | undefined;
  lockHeld?: (provider: Provider) => boolean;
  peek?: (provider: Provider) => Promise<UsageRead>;
}

export interface UsageResumeCheck {
  action: UsageResumeAction;
  createdAt: number;
}

export type UsageResumeDecision =
  | { kind: 'stop'; reason: string }
  | { kind: 'defer'; runAt: string }
  | { kind: 'dispatch' };

export interface UsageResumeQualification {
  check: UsageResumeCheck;
  entry: UsageLimitedChatEntry | undefined;
  checkedRegistry: boolean;
  decision: UsageResumeDecision;
}

export function readResumeUsageThroughLock(
  provider: Provider,
  lock: Pick<ProviderUsageLock, 'readThroughLock'> = getProviderUsageLock(),
): Promise<void> {
  return lock.readThroughLock(provider, {
    maxAgeMs: USAGE_RESUME_FRESHNESS_MS,
  });
}

async function readNativeUsage(
  provider: Provider,
  refresh: boolean,
): Promise<UsageRead> {
  const { getObservabilityService } = await import('../observability');
  const {
    peekProviderAccountIdentity,
    peekProviderNativeAuthAvailability,
    peekUsageResumeAuthProbeFailed,
  } = await import('../auth/provider-auth-state');
  const service = getObservabilityService();
  if (refresh) await readResumeUsageThroughLock(provider);
  const summary = service.nativeUsageForResume(provider);
  const nativeAvailability = peekProviderNativeAuthAvailability()[provider];
  return {
    summary:
      nativeAvailability === false
        ? { ...summary, authState: 'unauthenticated' }
        : summary,
    freshnessMs: USAGE_RESUME_FRESHNESS_MS,
    currentAccountEmail:
      peekProviderAccountIdentity(provider)?.accountEmail ??
      (provider === 'codex' && nativeAvailability === undefined
        ? summary.accountEmail
        : undefined),
    signedInAccountEmail: peekProviderAccountIdentity(provider)?.accountEmail,
    refreshFailed:
      peekUsageResumeAuthProbeFailed(provider) ||
      service.nativeUsageResumeAuthDisagrees(provider),
  };
}

export const desktopUsageResumeGate: GateDependencies = {
  now: () => Date.now(),
  readRegistry: async () =>
    (await import('../lib/usage-limited-chats-registry')).readUsageLimitedChats(
      true,
    ),
  refresh: (provider) => readNativeUsage(provider, true),
  wakeBy: (provider) => getProviderUsageLockState(provider).wakeBy,
  lockHeld: (provider) => getProviderUsageLockState(provider).locked,
  peek: (provider) => readNativeUsage(provider, false),
};

export async function usageStillClear(
  interruption: UsageLimitResumeInterruption,
  dependencies: Pick<
    GateDependencies,
    'lockHeld' | 'peek'
  > = desktopUsageResumeGate,
  followAccount?: boolean,
): Promise<boolean> {
  if (dependencies.lockHeld?.(interruption.provider)) return false;
  const peek =
    dependencies.peek ??
    ((provider: Provider): Promise<UsageRead> =>
      readNativeUsage(provider, false));
  const read = await peek(interruption.provider);
  const classified = followAccount
    ? usageResumeAccountFor(interruption, read.signedInAccountEmail)
    : { interruption, rebound: false };
  if (
    classified.rebound &&
    readSpeaksForAnotherAccount(read, classified.interruption)
  )
    return false;
  return (
    classifyUsageLimitResume({
      ...read,
      interruption: classified.interruption,
      now: Date.now(),
    }).kind === 'clear'
  );
}

function waitForCheckDeadline(signal: AbortSignal): Promise<undefined> {
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(BATCH_TIMEOUT_MS),
  ]);
  return new Promise((resolve) => {
    deadline.addEventListener('abort', () => resolve(undefined), {
      once: true,
    });
  });
}

export async function qualifyUsageResumeChecks(
  checks: UsageResumeCheck[],
  dependencies: GateDependencies = desktopUsageResumeGate,
): Promise<UsageResumeQualification[]> {
  const startedAt = dependencies.now();
  const deadline = startedAt + BATCH_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = waitForCheckDeadline(controller.signal);
  try {
    const entries = checks.every(({ createdAt }) =>
      usageResumeExpired(createdAt, startedAt),
    )
      ? undefined
      : await Promise.race([
          Promise.resolve()
            .then(dependencies.readRegistry)
            .catch(() => undefined),
          timeout,
        ]);
    const refreshes = new Map<Provider, Promise<UsageRead | undefined>>();
    return await Promise.all(
      checks.map(async (check): Promise<UsageResumeQualification> => {
        const { action, createdAt } = check;
        const entry =
          entries && findUsageResumeEntry(entries, usageResumeTarget(action));
        const binding = usageResumeBinding(entry);
        const basis = { check, entry, checkedRegistry: entries !== undefined };
        let rebound = false;
        const defer = (
          now: number,
          retryAt?: string,
          usageResetAt?: string,
        ): UsageResumeQualification => {
          const runAt = nextUsageLimitResumeCheckAt({
            now,
            createdAt,
            retryAt,
            usageResetAt,
            bannerResetAt: rebound ? undefined : entry?.resetsAt,
          });
          const wakeBy = binding && dependencies.wakeBy?.(binding.provider);
          return {
            ...basis,
            decision: {
              kind: 'defer',
              runAt:
                wakeBy !== undefined &&
                wakeBy > now &&
                wakeBy < Date.parse(runAt)
                  ? new Date(wakeBy).toISOString()
                  : runAt,
            },
          };
        };
        const expires = (): UsageResumeQualification => ({
          ...basis,
          decision: { kind: 'stop', reason: USAGE_RESUME_EXPIRED },
        });
        const nowBeforeRead = dependencies.now();
        if (usageResumeExpired(createdAt, nowBeforeRead)) return expires();
        if (!entries) return defer(nowBeforeRead);
        if (
          !entry ||
          (entry.resumeReason && entry.resumeReason !== 'usage_limit') ||
          action.usageResumeInterruption?.detectedAt !== entry.detectedAt ||
          action.usageResumeInterruption.userMessageId !==
            entry.interruptedUserMessageId ||
          action.usageResumeInterruption.provider !== entry.provider
        ) {
          return {
            ...basis,
            decision: { kind: 'stop', reason: USAGE_RESUME_INELIGIBLE },
          };
        }
        if (
          !binding ||
          !matchesUsageResumeBinding(action.usageResumeInterruption, binding)
        ) {
          return {
            ...basis,
            decision: { kind: 'stop', reason: USAGE_RESUME_UNCHECKABLE },
          };
        }
        if (nowBeforeRead >= deadline) return defer(nowBeforeRead);
        let refresh = refreshes.get(binding.provider);
        if (!refresh) {
          const provider = binding.provider;
          refresh = Promise.race([
            Promise.resolve()
              .then(() => dependencies.refresh(provider))
              .catch(() => undefined),
            timeout,
          ]);
          refreshes.set(provider, refresh);
        }
        const read = await refresh;
        const now = dependencies.now();
        if (usageResumeExpired(createdAt, now)) return expires();
        if (!read || now >= deadline) return defer(now);
        if (dependencies.lockHeld?.(binding.provider)) return defer(now);
        const classified = isBotProjectId(action.workspaceId)
          ? usageResumeAccountFor(binding, read.signedInAccountEmail)
          : { interruption: binding, rebound: false };
        rebound = classified.rebound;
        if (
          rebound &&
          readSpeaksForAnotherAccount(read, classified.interruption)
        )
          return defer(
            now,
            new Date(now + ACCOUNT_SWITCH_RECHECK_MS).toISOString(),
          );
        const outlook = classifyUsageLimitResume({
          ...read,
          interruption: classified.interruption,
          now,
        });
        switch (outlook.kind) {
          case 'uncheckable':
            return {
              ...basis,
              decision: { kind: 'stop', reason: USAGE_RESUME_UNCHECKABLE },
            };
          case 'recheck':
            return defer(now, outlook.retryAt);
          case 'reset':
            return defer(now, undefined, outlook.runAt);
          case 'clear':
            return { ...basis, decision: { kind: 'dispatch' } };
        }
      }),
    );
  } finally {
    controller.abort();
  }
}
