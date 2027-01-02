import { randomUUID } from 'node:crypto';
import {
  constants,
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../storage';
import { damagedCopyPath, pruneDamagedCopies } from '../damaged-copies';
import {
  worktreeIdForSavedReference,
  worktreeSavedReferences,
} from '../w5/worktree-storage-keys';

export interface UsageLimitTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export type UsageLimitProvider =
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'cursor'
  | 'opencode'
  | 'copilot'
  | 'antigravity';
export type UsageLimitResumeReason =
  | 'usage_limit'
  | 'provider_sign_in'
  | 'app_shutdown'
  | 'authentication';

export interface UsageLimitEntry extends UsageLimitTarget {
  provider: UsageLimitProvider;
  interruptedUserMessageId?: string;
  detectedAt: number;
  usageResumeAccountEmail?: string;
  resetsAt?: number;
  resumeReason?: UsageLimitResumeReason;
  accountProxyAutoResumeSuppressed?: true;
  usageResumeAutoArmedAt?: number;
  accountProxyConnectionId?: string;
  authenticationAttemptId?: string;
  workspaceName: string;
  chatTitle: string;
  workspaceType?: 'single-repo' | 'multi-repo' | 'cowork';
}

export type InterruptedUsageLimitEntry = UsageLimitEntry & {
  turnStartedAt?: number;
};

export interface UsageLimitInterruption {
  detectedAt: number;
  userMessageId: string;
}

export interface ClearUsageLimitOptions {
  readonly onlyIfDetectedBefore?: number;
  readonly onlyIfDetectedAt?: number;
  readonly onlyShutdownMessage?: string;
  readonly notInterrupting?: string;
}

export interface RecordUsageLimitOptions {
  readonly repairDamagedList?: boolean;
}

export const USAGE_LIMITED_CHATS_FILE = 'usage-limited-chats.json';
const GRANTS_SUFFIX = '.authentication-grants.json';
const CLAIMS_SUFFIX = '.authentication-resume-claims.json';
const MAX_CODEX_AUTHENTICATION_GRANTS = 32;
const MAX_CODEX_AUTHENTICATION_RESUME_CLAIMS = 128;

export interface UsageLimitedChatsStoreOptions {
  readonly dataRoot: string;
  readonly platform: StorageHostPlatform;
  readonly rows?: readonly StorageOwnershipRow[];
}

export interface UsageLimitedChatsStore {
  list(strict: boolean): Promise<UsageLimitEntry[]>;
  record(
    entry: UsageLimitEntry,
    options?: RecordUsageLimitOptions,
  ): Promise<void>;
  recordInterrupted(
    entries: readonly InterruptedUsageLimitEntry[],
    options?: RecordUsageLimitOptions,
  ): Promise<void>;
  claimAutoArm(
    target: UsageLimitTarget,
    interruption: UsageLimitInterruption,
    armedAt: number,
  ): Promise<boolean>;
  releaseAutoArm(
    target: UsageLimitTarget,
    interruption: UsageLimitInterruption,
  ): Promise<void>;
  suppressAccountProxyRecovery(
    interruptions: readonly {
      target: UsageLimitTarget;
      interruptionId: string;
    }[],
  ): Promise<void>;
  clear(
    target: UsageLimitTarget,
    options?: ClearUsageLimitOptions,
  ): Promise<{ preservedNewerRecord: boolean }>;
  clearAuthentication(
    target: UsageLimitTarget,
    attemptId: string,
  ): Promise<void>;
  recordCodexAuthenticationGrant(
    attemptId: string,
    authFingerprint: string,
  ): Promise<void>;
  revokeCodexAuthenticationGrant(attemptId: string): Promise<void>;
  hasCodexAuthenticationGrant(
    attemptId: string,
    authFingerprint: string,
  ): Promise<boolean>;
  claimCodexAuthenticationResume(
    key: string,
    equivalentKeys: readonly string[],
  ): Promise<boolean>;
  clearCodexAuthenticationResumeClaim(keys: readonly string[]): Promise<void>;
}

const NON_WORKTREE_CHAT_PROJECT_IDS = new Set<string>([
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function isDamaged(error: unknown): boolean {
  return isRecord(error) && error.name === 'SyntaxError';
}

function hasWorktreeChatIdentity(target: UsageLimitTarget): boolean {
  return (
    !NON_WORKTREE_CHAT_PROJECT_IDS.has(target.projectId) &&
    target.worktreeId !== COWORK_HOME_WORKTREE_ID
  );
}

function currentWorktreeId(target: UsageLimitTarget): string {
  return !hasWorktreeChatIdentity(target)
    ? target.worktreeId
    : worktreeIdForSavedReference(target.projectId, target.worktreeId);
}

function targetReferences(target: UsageLimitTarget): UsageLimitTarget[] {
  if (!hasWorktreeChatIdentity(target)) return [target];
  return worktreeSavedReferences(
    target.projectId,
    currentWorktreeId(target),
  ).map((savedWorktreeId) => ({ ...target, worktreeId: savedWorktreeId }));
}

function sameTarget(a: UsageLimitTarget, b: UsageLimitTarget): boolean {
  return (
    a.projectId === b.projectId &&
    currentWorktreeId(a) === currentWorktreeId(b) &&
    a.chatId === b.chatId
  );
}

function targetKey(target: UsageLimitTarget): string {
  return `${target.projectId}/${target.worktreeId}/${target.chatId}`;
}

function sameInterruption(
  entry: UsageLimitEntry,
  target: UsageLimitTarget,
  interruption: { detectedAt: number; userMessageId?: string },
): boolean {
  return (
    sameTarget(entry, target) &&
    entry.detectedAt === interruption.detectedAt &&
    entry.interruptedUserMessageId === interruption.userMessageId
  );
}

export function normalizeUsageLimitEntry(
  value: unknown,
): UsageLimitEntry | null {
  if (!isRecord(value)) return null;
  const { projectId, worktreeId, chatId, provider } = value;
  if (
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof chatId !== 'string' ||
    (provider !== 'claude' &&
      provider !== 'codex' &&
      provider !== 'ollama' &&
      provider !== 'cursor')
  ) {
    return null;
  }
  const workspaceType =
    value.workspaceType === 'single-repo' ||
    value.workspaceType === 'multi-repo' ||
    value.workspaceType === 'cowork'
      ? value.workspaceType
      : undefined;
  const resumeReason: UsageLimitResumeReason =
    value.resumeReason === 'provider_sign_in'
      ? 'provider_sign_in'
      : value.resumeReason === 'app_shutdown'
        ? 'app_shutdown'
        : value.resumeReason === 'authentication'
          ? 'authentication'
          : 'usage_limit';
  return {
    projectId,
    worktreeId,
    chatId,
    provider,
    ...(typeof value.interruptedUserMessageId === 'string' &&
    value.interruptedUserMessageId
      ? { interruptedUserMessageId: value.interruptedUserMessageId }
      : {}),
    detectedAt:
      typeof value.detectedAt === 'number' && Number.isFinite(value.detectedAt)
        ? value.detectedAt
        : 0,
    ...(typeof value.usageResumeAccountEmail === 'string'
      ? { usageResumeAccountEmail: value.usageResumeAccountEmail }
      : {}),
    ...(typeof value.resetsAt === 'number' && Number.isFinite(value.resetsAt)
      ? { resetsAt: value.resetsAt }
      : {}),
    resumeReason,
    ...(value.accountProxyAutoResumeSuppressed === true
      ? { accountProxyAutoResumeSuppressed: true }
      : {}),
    ...(typeof value.usageResumeAutoArmedAt === 'number' &&
    Number.isFinite(value.usageResumeAutoArmedAt)
      ? { usageResumeAutoArmedAt: value.usageResumeAutoArmedAt }
      : {}),
    ...(typeof value.accountProxyConnectionId === 'string' &&
    value.accountProxyConnectionId
      ? { accountProxyConnectionId: value.accountProxyConnectionId }
      : {}),
    ...(typeof value.authenticationAttemptId === 'string'
      ? { authenticationAttemptId: value.authenticationAttemptId }
      : {}),
    workspaceName:
      typeof value.workspaceName === 'string' ? value.workspaceName : '',
    chatTitle: typeof value.chatTitle === 'string' ? value.chatTitle : '',
    ...(workspaceType ? { workspaceType } : {}),
  };
}

function laterShutdownTurn(
  existing: UsageLimitEntry,
  incoming: InterruptedUsageLimitEntry[],
): InterruptedUsageLimitEntry | undefined {
  if (existing.resumeReason !== 'app_shutdown') return undefined;
  return incoming.find(
    (entry) =>
      entry.resumeReason === 'app_shutdown' &&
      entry.interruptedUserMessageId &&
      entry.interruptedUserMessageId !== existing.interruptedUserMessageId &&
      sameTarget(existing, entry),
  );
}

function startedAfter(
  record: InterruptedUsageLimitEntry,
  detectedAt: number,
): boolean {
  return (
    record.turnStartedAt !== undefined && record.turnStartedAt > detectedAt
  );
}

function storedEntry(record: InterruptedUsageLimitEntry): UsageLimitEntry {
  const entry = { ...record };
  delete entry.turnStartedAt;
  return entry;
}

function authenticationResumeClaimReferences(key: string): string[] {
  const references = new Set([key]);
  let value: unknown;
  try {
    value = JSON.parse(key);
  } catch {
    return Array.from(references);
  }
  if (!Array.isArray(value) || value.length !== 2)
    return Array.from(references);
  const attemptId: unknown = value[0];
  const savedTarget: unknown = value[1];
  if (!isRecord(savedTarget)) return Array.from(references);
  const { projectId, worktreeId, chatId } = savedTarget;
  if (
    typeof attemptId !== 'string' ||
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof chatId !== 'string' ||
    !hasWorktreeChatIdentity({ projectId, worktreeId, chatId })
  )
    return Array.from(references);
  const live = worktreeIdForSavedReference(projectId, worktreeId);
  for (const reference of worktreeSavedReferences(projectId, live)) {
    references.add(
      JSON.stringify([attemptId, { ...savedTarget, worktreeId: reference }]),
    );
  }
  return Array.from(references);
}

interface CodexAuthenticationGrant {
  attemptId: string;
  authFingerprint: string;
  verifiedAt: number;
}

interface CodexAuthenticationResumeClaim {
  key: string;
  claimedAt: number;
}

function lane(): <T>(operation: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(operation: () => Promise<T>): Promise<T> => {
    const pending = tail.then(operation, operation);
    tail = pending.catch(() => undefined);
    return pending;
  };
}

export function createUsageLimitedChatsStore(
  options: UsageLimitedChatsStoreOptions,
): UsageLimitedChatsStore {
  const registryPath = join(options.dataRoot, USAGE_LIMITED_CHATS_FILE);
  const grantsPath = `${registryPath}${GRANTS_SUFFIX}`;
  const claimsPath = `${registryPath}${CLAIMS_SUFFIX}`;
  const rows = options.rows ?? STORAGE_OWNERSHIP;
  const registryLane = lane();
  const grantsLane = lane();
  const claimsLane = lane();

  async function install(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temp = join(
      dirname(path),
      `.usage-limited-chats.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(temp, JSON.stringify(value, null, 2), {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      for (let attempt = 0; ; attempt += 1) {
        try {
          await rename(temp, path);
          break;
        } catch (error) {
          const code = isRecord(error) ? error.code : undefined;
          if (
            options.platform !== 'win32' ||
            attempt >= 5 ||
            (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')
          )
            throw error;
          await new Promise((resolve) =>
            setTimeout(resolve, 20 * 2 ** attempt),
          );
        }
      }
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async function installAuthorization(
    path: string,
    value: unknown,
  ): Promise<void> {
    assertStorageWriteAllowed(
      'usage_limit_resume_authorizations',
      'daemon',
      rows,
      options.platform,
    );
    await install(path, value);
  }

  async function readStored(strict: boolean): Promise<UsageLimitEntry[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(registryPath, 'utf8'));
      if (
        isRecord(parsed) &&
        typeof parsed.version === 'number' &&
        parsed.version > 1
      )
        throw new Error('The saved list needs a newer app version.');
      if (!isRecord(parsed) || !Array.isArray(parsed.entries))
        throw new SyntaxError('The saved list has no entries.');
      return parsed.entries
        .map(normalizeUsageLimitEntry)
        .filter((entry): entry is UsageLimitEntry => entry !== null);
    } catch (error) {
      if (strict && !isMissing(error)) throw error;
      return [];
    }
  }

  function mutate(
    change: (entries: UsageLimitEntry[]) => UsageLimitEntry[],
    recordOptions?: RecordUsageLimitOptions,
  ): Promise<void> {
    return registryLane(async () => {
      let damaged = false;
      let current: UsageLimitEntry[] = [];
      try {
        current = await readStored(true);
      } catch (error) {
        if (!recordOptions?.repairDamagedList || !isDamaged(error)) throw error;
        damaged = true;
      }
      assertStorageWriteAllowed(
        'usage_limited_chats',
        'daemon',
        rows,
        options.platform,
      );
      if (damaged) {
        await copyFile(
          registryPath,
          damagedCopyPath(registryPath),
          constants.COPYFILE_EXCL,
        );
      }
      await install(registryPath, {
        version: 1,
        entries: change(current),
      });
      if (damaged) await pruneDamagedCopies(registryPath);
    });
  }

  async function readGrants(): Promise<CodexAuthenticationGrant[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(grantsPath, 'utf8'));
      if (!isRecord(parsed) || !Array.isArray(parsed.grants)) return [];
      return parsed.grants.filter(
        (grant): grant is CodexAuthenticationGrant =>
          isRecord(grant) &&
          typeof grant.attemptId === 'string' &&
          typeof grant.authFingerprint === 'string' &&
          typeof grant.verifiedAt === 'number',
      );
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  async function readClaims(): Promise<CodexAuthenticationResumeClaim[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(claimsPath, 'utf8'));
      if (!isRecord(parsed) || !Array.isArray(parsed.claims)) return [];
      return parsed.claims.filter(
        (claim): claim is CodexAuthenticationResumeClaim =>
          isRecord(claim) &&
          typeof claim.key === 'string' &&
          typeof claim.claimedAt === 'number',
      );
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  return {
    async list(strict) {
      const entries = await registryLane(() => readStored(strict));
      return entries.map((entry) => ({
        ...entry,
        worktreeId: currentWorktreeId(entry),
      }));
    },

    async record(entry, recordOptions) {
      const current = { ...entry, worktreeId: currentWorktreeId(entry) };
      await mutate((entries) => {
        const claim = entries.find((stored) =>
          sameInterruption(stored, current, {
            detectedAt: current.detectedAt,
            userMessageId: current.interruptedUserMessageId,
          }),
        )?.usageResumeAutoArmedAt;
        return [
          ...entries.filter((stored) => !sameTarget(stored, current)),
          claim === undefined
            ? current
            : { ...current, usageResumeAutoArmedAt: claim },
        ];
      }, recordOptions);
    },

    async recordInterrupted(entries, recordOptions) {
      const currentEntries = entries.map((entry) => ({
        ...entry,
        worktreeId: currentWorktreeId(entry),
      }));
      const unique = Array.from(
        new Map(
          currentEntries.map((entry) => [targetKey(entry), entry]),
        ).values(),
      );
      await mutate((current) => {
        const kept: UsageLimitEntry[] = [];
        const superseded = new Set<UsageLimitEntry>();
        for (const existing of current) {
          if (
            unique.some(
              (entry) =>
                entry.resumeReason === 'provider_sign_in' &&
                sameTarget(existing, entry),
            )
          )
            continue;
          const turn = laterShutdownTurn(existing, unique);
          if (!turn) kept.push(existing);
          else if (startedAfter(turn, existing.detectedAt))
            superseded.add(existing);
          else if (existing.interruptedUserMessageId) kept.push(existing);
          else
            kept.push({
              ...existing,
              ...(turn.interruptedUserMessageId
                ? { interruptedUserMessageId: turn.interruptedUserMessageId }
                : {}),
            });
        }
        return [
          ...kept,
          ...unique
            .filter(
              (entry) =>
                entry.resumeReason === 'provider_sign_in' ||
                !current.some(
                  (existing) =>
                    !superseded.has(existing) && sameTarget(existing, entry),
                ),
            )
            .map(storedEntry),
        ];
      }, recordOptions);
    },

    async claimAutoArm(target, interruption, armedAt) {
      let claimed = false;
      await mutate((entries) =>
        entries.map((entry) => {
          if (
            !sameInterruption(entry, target, interruption) ||
            entry.usageResumeAutoArmedAt !== undefined
          )
            return entry;
          claimed = true;
          return { ...entry, usageResumeAutoArmedAt: armedAt };
        }),
      );
      return claimed;
    },

    async releaseAutoArm(target, interruption) {
      await mutate((entries) =>
        entries.map((entry) => {
          if (
            !sameInterruption(entry, target, interruption) ||
            entry.usageResumeAutoArmedAt === undefined
          )
            return entry;
          const released = { ...entry };
          delete released.usageResumeAutoArmedAt;
          return released;
        }),
      );
    },

    async suppressAccountProxyRecovery(interruptions) {
      const dismissed = new Set<string>();
      for (const { target, interruptionId } of interruptions)
        for (const reference of targetReferences(target))
          dismissed.add(`${targetKey(reference)}:${interruptionId}`);
      if (!dismissed.size) return;
      await mutate((entries) =>
        entries.map((entry) =>
          targetReferences(entry)
            .map(targetKey)
            .some((key) => dismissed.has(`${key}:${entry.detectedAt}`))
            ? { ...entry, accountProxyAutoResumeSuppressed: true }
            : entry,
        ),
      );
    },

    async clear(target, clearOptions) {
      const cutoff = clearOptions?.onlyIfDetectedBefore;
      const exact = clearOptions?.onlyIfDetectedAt;
      let preservedNewerRecord = false;
      await mutate((entries) =>
        entries.filter((entry) => {
          if (!sameTarget(entry, target)) return true;
          if (
            clearOptions?.onlyShutdownMessage !== undefined &&
            (entry.resumeReason !== 'app_shutdown' ||
              entry.interruptedUserMessageId !==
                clearOptions.onlyShutdownMessage)
          )
            return true;
          if (
            clearOptions?.notInterrupting !== undefined &&
            entry.interruptedUserMessageId === clearOptions.notInterrupting
          )
            return true;
          if (exact !== undefined) {
            const keep = entry.detectedAt !== exact;
            if (keep) preservedNewerRecord = true;
            return keep;
          }
          const keep = cutoff !== undefined && entry.detectedAt >= cutoff;
          if (keep) preservedNewerRecord = true;
          return keep;
        }),
      );
      return { preservedNewerRecord };
    },

    async clearAuthentication(target, attemptId) {
      await mutate((entries) =>
        entries.filter(
          (entry) =>
            !sameTarget(entry, target) ||
            entry.authenticationAttemptId !== attemptId,
        ),
      );
    },

    recordCodexAuthenticationGrant(attemptId, authFingerprint) {
      return grantsLane(async () => {
        const current = await readGrants();
        const grants = [
          ...current.filter((grant) => grant.attemptId !== attemptId),
          { attemptId, authFingerprint, verifiedAt: Date.now() },
        ].slice(-MAX_CODEX_AUTHENTICATION_GRANTS);
        await installAuthorization(grantsPath, {
          version: 1,
          grants,
        });
      });
    },

    revokeCodexAuthenticationGrant(attemptId) {
      return grantsLane(async () => {
        const current = await readGrants();
        const grants = current.filter((grant) => grant.attemptId !== attemptId);
        if (grants.length === current.length) return;
        await installAuthorization(grantsPath, {
          version: 1,
          grants,
        });
      });
    },

    hasCodexAuthenticationGrant(attemptId, authFingerprint) {
      return grantsLane(async () =>
        (await readGrants()).some(
          (grant) =>
            grant.attemptId === attemptId &&
            grant.authFingerprint === authFingerprint,
        ),
      );
    },

    claimCodexAuthenticationResume(key, equivalentKeys) {
      const equivalent = new Set(
        [key, ...equivalentKeys].flatMap(authenticationResumeClaimReferences),
      );
      return claimsLane(async () => {
        const current = await readClaims();
        if (current.some((claim) => equivalent.has(claim.key))) return false;
        const claims = [...current, { key, claimedAt: Date.now() }].slice(
          -MAX_CODEX_AUTHENTICATION_RESUME_CLAIMS,
        );
        await installAuthorization(claimsPath, {
          version: 1,
          claims,
        });
        return true;
      });
    },

    clearCodexAuthenticationResumeClaim(keys) {
      const cleared = new Set(
        keys.flatMap(authenticationResumeClaimReferences),
      );
      return claimsLane(async () => {
        const current = await readClaims();
        const claims = current.filter((claim) => !cleared.has(claim.key));
        if (claims.length === current.length) return;
        await installAuthorization(claimsPath, {
          version: 1,
          claims,
        });
      });
    },
  };
}

export {
  RESUME_QUEUE_FILE,
  ResumeQueueCorruptError,
  ResumeQueueFullError,
  createResumeQueueStore,
  type ResumeQueueEnqueueRequest,
  type ResumeQueueEnqueueResult,
  type ResumeQueueStore,
  type ResumeQueueStoreOptions,
  type StoredResumeQueueItem,
  type StoredResumeQueueSnapshot,
} from '../resume-queue/store';
