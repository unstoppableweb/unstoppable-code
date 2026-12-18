import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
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
  return (
    action.type === 'worktree_session_prompt' &&
    action.resumeWhen === 'provider_usage_clear'
  );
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
  // Entries saved before UUID worktree IDs hold the worktree's storage key.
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

/** CAN-10059: a clean quit's record of a Bot chat's interrupted turn. */
export interface RestartResumeInterruption {
  provider: string;
  detectedAt: number;
  userMessageId: string;
}

/**
 * CAN-10059 C6, the one place the restart binding is accepted: current while
 * the chat's last accepted prompt is still the one the quit stopped (a newer
 * prompt, or the Continue itself, replaces it), no resume linked or abandoned
 * that turn, and the chat records the same provider.
 */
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

/**
 * CAN-10390 R4: a Bot task chat's restart is current only while its registry
 * entry is still this interruption's Home offer: the quit's `app_shutdown`
 * record of the same prompt at the same time. An older record the registry
 * kept, or none (the person resumed it), refuses.
 */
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
  /**
   * The provider's signed-in account as its confirmed auth identity reports
   * it, never the usage summary's (CAN-9878 R1). Undefined when unknown.
   */
  signedInAccountEmail?: string;
  refreshFailed?: boolean;
}

/** How soon to look again when the usage read spoke for another account. */
const ACCOUNT_SWITCH_RECHECK_MS = 60_000;

/**
 * CAN-9878 R1, the one place a waiting Bot or Orchestrator chat follows an
 * account switch: the interruption to classify, bound to the signed-in
 * account when that is known and differs from the bound one. Read time only:
 * the stored binding is never rewritten, so every identity check still
 * compares the interruption it was built from, and the resume prompt's id,
 * which has no account in it, stays the same.
 */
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

/**
 * CAN-9878 R2: a rebound read must speak for the signed-in account. A fresh
 * result from before the switch, or a second switch during the read, names
 * another account; that is a reason to look again soon, never to stop.
 */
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
  waitForTimeout?: (signal: AbortSignal) => Promise<undefined>;
  /**
   * While the provider's usage-limit lock is held, when to look again: just
   * after its next check settles (CAN-9814). A deferral never runs later.
   */
  wakeBy?: (provider: Provider) => number | undefined;
  /**
   * Whether the provider's usage-limit lock is held (CAN-9814 rule 2). While
   * it is, the lock answers and the usage summary is not read: only the
   * lock's own check releases it.
   */
  lockHeld?: (provider: Provider) => boolean;
  /** The current usage, without a new read, for the final dispatch guard. */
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

/**
 * The gate's usage read. Every waiting item shares the app-wide lock's one
 * check (CAN-9814): a fresh result answers without another read, else this
 * joins its check. Rule F: the gate owns freshness, so a result whose read
 * started longer ago than the window the summary is classified against
 * (`USAGE_RESUME_FRESHNESS_MS`) is read again through the lock.
 */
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
  /** A scheduled Bot resume follows an account switch (CAN-9878 R1). */
  followAccount?: boolean,
): Promise<boolean> {
  // Rule 2 (CAN-9814): a held lock is not clear, whatever the summary says.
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
  const timeout = (dependencies.waitForTimeout ?? waitForCheckDeadline)(
    controller.signal,
  ).catch(() => undefined);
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
        // CAN-9878 R2: once rebound, the banner's reset is the old account's.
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
          // Rule W (CAN-9814): never sleep past the lock's next check.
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
        // Rule 2 (CAN-9814): while the lock is held it answers, never the
        // summary, so a summary that predates the limit or speaks for another
        // window cannot dispatch; the deferral wakes just after its next check.
        if (dependencies.lockHeld?.(binding.provider)) return defer(now);
        // CAN-9878 R1: a waiting Bot or Orchestrator chat follows a switch.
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
