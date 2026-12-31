import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  APPROVAL_DEFAULT_SURFACES,
  DEFAULT_APPROVAL_DEFAULTS,
  FAIL_CLOSED_APPROVAL_MODE,
  isApprovalMode,
  normalizeApprovalRules,
  type ApprovalDefaults,
  type ApprovalMode,
  type ApprovalRule,
  type ApprovalsFile,
} from '@canopy/protocol/approval-policy';
import {
  CORE_APPROVAL_HOST_PATH_REF_PREFIX,
  CoreApprovalHostPathRefSchema,
  CoreApprovalRelativePathSchema,
  type CoreApprovalStoredRule,
  type CoreApprovalStoredRuleTarget,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  ensureFolderChainDurable,
  folderIdentityOf,
  isStorageOutcomeUnknownError,
  StorageOutcomeUnknownError,
  type ConfirmedFolders,
} from '../../../storage';
import type { CanopyJsonSourcePort } from '../../script/canopy-json-port';
import {
  currentRenameRetryExhaustedSeq,
  waitForWindowsRenameRetry,
} from '../../rename-replacing';
import { isRecord } from '../../w5/commit-log/is-record';

export const EMPTY_APPROVALS_FILE: ApprovalsFile = { version: 1, rules: [] };
export const UNREADABLE_APPROVALS_FILE: ApprovalsFile = {
  version: 1,
  rules: [],
  defaultMode: 'ask',
};

export interface WorkspaceApprovalsReadResult {
  file: ApprovalsFile;
  status: 'ok' | 'missing' | 'unreadable';
}

export interface ApprovalsFileIo {
  readonly readText: (filePath: string) => Promise<string>;
  readonly ensureDirectoryDurably: (directoryPath: string) => Promise<void>;
  readonly writeFileAtomically: (
    filePath: string,
    content: string,
  ) => Promise<void>;
}

export interface WorkspaceApprovalsStoreOptions {
  readonly workspaceRootDir: (workspaceId: string) => string;
  readonly io: ApprovalsFileIo;
  readonly revisions: ApprovalRuleRevisions;
  readonly guardStorage?: (
    workspaceId: string,
    targets: readonly string[],
  ) => Promise<void>;
  readonly logError?: (message: string, error: unknown) => void;
}

export interface WorkspaceApprovalsStore {
  readonly getWorkspaceApprovalsFilePath: (workspaceId: string) => string;
  readonly readWorkspaceApprovalsResult: (
    workspaceId: string,
  ) => Promise<WorkspaceApprovalsReadResult>;
  readonly readWorkspaceApprovals: (
    workspaceId: string,
  ) => Promise<ApprovalsFile>;
  readonly writeWorkspaceApprovals: (
    workspaceId: string,
    file: unknown,
  ) => Promise<boolean>;
  readonly addWorkspaceApprovalRule: (
    workspaceId: string,
    rule: ApprovalRule,
  ) => Promise<ApprovalsFile>;
  readonly removeWorkspaceApprovalRule: (
    workspaceId: string,
    ruleId: string,
  ) => Promise<ApprovalsFile>;
  readonly recordUnconfirmedWorkspaceSave: (
    workspaceId: string,
    retainedDenies: readonly ApprovalRule[],
  ) => void;
  readonly clearUnconfirmedWorkspaceSave: (workspaceId: string) => void;
  readonly runWithWorkspaceWriteBarrier: <T>(
    workspaceId: string,
    task: (helpers: {
      readCurrentForSave: () => Promise<WorkspaceApprovalsReadResult>;
    }) => Promise<T>,
  ) => Promise<T>;
}

export function normalizeApprovalsFile(value: unknown): ApprovalsFile {
  if (!isRecord(value)) {
    return { version: 1, rules: [] };
  }
  const rules = normalizeApprovalRules(value.rules);
  const defaultMode = isApprovalMode(value.defaultMode)
    ? value.defaultMode
    : undefined;
  return {
    version: 1,
    rules,
    ...(defaultMode !== undefined ? { defaultMode } : {}),
  };
}

export function parseApprovalsFile(value: unknown): ApprovalsFile {
  if (!isRecord(value) || value.version !== 1) {
    throw new Error('Malformed approvals.json');
  }
  const persistedRules = value.rules;
  if (!Array.isArray(persistedRules)) {
    throw new Error('Malformed approvals.json');
  }
  const rules = normalizeApprovalRules(persistedRules);
  const everyRuleIsStrictlyValid =
    rules.length === persistedRules.length &&
    rules.every((rule, index) => {
      const persistedRule: unknown = persistedRules[index];
      return (
        isRecord(persistedRule) &&
        persistedRule.id === rule.id &&
        persistedRule.createdAt === rule.createdAt &&
        persistedRule.origin === rule.origin
      );
    });
  if (!everyRuleIsStrictlyValid) {
    throw new Error('Malformed approval rule in approvals.json');
  }
  if (
    Object.prototype.hasOwnProperty.call(value, 'defaultMode') &&
    !isApprovalMode(value.defaultMode)
  ) {
    throw new Error('Malformed defaultMode in approvals.json');
  }
  return {
    version: 1,
    rules,
    ...(isApprovalMode(value.defaultMode)
      ? { defaultMode: value.defaultMode }
      : {}),
  };
}

export function unionDenies(
  ...ruleSets: ReadonlyArray<readonly ApprovalRule[]>
): ApprovalRule[] {
  const denies = new Map<string, ApprovalRule>();
  for (const rule of ruleSets.flat()) {
    if (rule.behavior === 'deny') denies.set(JSON.stringify(rule), rule);
  }
  return Array.from(denies.values());
}

export function createNodeApprovalsFileIo(options: {
  readonly dataRoot: string;
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  readonly platform?: string | null;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}): ApprovalsFileIo {
  const root = resolve(options.dataRoot);
  const confirmed: ConfirmedFolders = new Map();
  const renameFn = options.rename ?? rename;
  const retryOptions = {
    platform: options.platform ?? null,
    ...(options.sleep ? { sleep: options.sleep } : {}),
  };

  async function verifyBeforeRename(
    targetPath: string,
    stagingPath: string,
    stagedIdentity: { readonly dev: bigint; readonly ino: bigint },
  ): Promise<void> {
    await assertLinkFreeUnderRoot(targetPath);
    const stagingStats = await lstat(stagingPath, { bigint: true });
    if (stagingStats.isSymbolicLink()) {
      throw new Error('Approval storage path contains a symbolic link');
    }
    if (
      !stagingStats.isFile() ||
      stagingStats.dev !== stagedIdentity.dev ||
      stagingStats.ino !== stagedIdentity.ino
    ) {
      throw new Error('Approval staging file identity changed before rename');
    }
  }

  function assertContained(targetPath: string): string {
    const resolved = resolve(targetPath);
    const rel = relative(root, resolved);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error('Approval storage path escapes the data root');
    }
    return resolved;
  }

  async function assertLinkFreeUnderRoot(targetPath: string): Promise<string> {
    const resolved = assertContained(targetPath);
    const rel = relative(root, resolved);
    if (rel === '') return resolved;
    let cursor = root;
    for (const segment of rel.split(sep)) {
      cursor = join(cursor, segment);
      try {
        const stats = await lstat(cursor);
        if (stats.isSymbolicLink()) {
          throw new Error('Approval storage path contains a symbolic link');
        }
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        ) {
          return resolved;
        }
        throw error;
      }
    }
    return resolved;
  }

  return {
    readText: async (filePath) =>
      readFile(await assertLinkFreeUnderRoot(filePath), 'utf8'),
    ensureDirectoryDurably: async (directoryPath) => {
      const target = await assertLinkFreeUnderRoot(directoryPath);
      await ensureFolderChainDurable(
        [target],
        {
          mkdir: (folder) => mkdir(folder, { recursive: true, mode: 0o700 }),
          identity: async (folder) =>
            folderIdentityOf(await stat(folder, { bigint: true })),
          dirname,
          flush: async (folder) => {
            const outcome = await options.syncDirectory(folder);
            if (outcome !== 'flushed') {
              throw new Error(`Directory flush unsupported for ${folder}`);
            }
          },
        },
        { dataRoot: root, confirmed },
      );
    },
    writeFileAtomically: async (filePath, content) => {
      const target = await assertLinkFreeUnderRoot(filePath);
      const parent = dirname(target);
      const temporaryPath = join(parent, `.${randomUUID()}.approvals.tmp`);
      let installed = false;
      try {
        let stagedIdentity: { readonly dev: bigint; readonly ino: bigint };
        const handle = await open(temporaryPath, 'wx', 0o600);
        try {
          await handle.writeFile(content, 'utf8');
          await handle.sync();
          const stats = await handle.stat({ bigint: true });
          stagedIdentity = { dev: stats.dev, ino: stats.ino };
        } finally {
          await handle.close();
        }
        for (let attempt = 1; ; attempt += 1) {
          await verifyBeforeRename(target, temporaryPath, stagedIdentity);
          const beforeSeq = currentRenameRetryExhaustedSeq();
          try {
            await renameFn(temporaryPath, target);
            installed = true;
            break;
          } catch (error) {
            if (
              !(await waitForWindowsRenameRetry(
                error,
                attempt,
                retryOptions,
                beforeSeq,
              ))
            ) {
              throw error;
            }
          }
        }
      } catch (error) {
        if (!installed) {
          try {
            await assertLinkFreeUnderRoot(parent);
            await rm(temporaryPath, { force: true });
          } catch {}
        }
        throw error;
      }
      try {
        const flushed = await options.syncDirectory(parent);
        if (flushed !== 'flushed') {
          throw new StorageOutcomeUnknownError(
            'directory_flush',
            new Error(`Directory flush unsupported after installing ${target}`),
            'approvals',
          );
        }
      } catch (error) {
        if (isStorageOutcomeUnknownError(error)) throw error;
        throw new StorageOutcomeUnknownError(
          'directory_flush',
          error,
          'approvals',
        );
      }
    },
  };
}

export function createWorkspaceApprovalsStore(
  options: WorkspaceApprovalsStoreOptions,
): WorkspaceApprovalsStore {
  const { workspaceRootDir, io, revisions, guardStorage, logError } = options;
  const workspaceMutationTails = new Map<string, Promise<void>>();
  const workspaceWritesInFlight = new Map<string, Set<Promise<unknown>>>();
  const unconfirmedWorkspaceDenies = new Map<string, readonly ApprovalRule[]>();

  async function serializeWorkspaceMutation<T>(
    workspaceId: string,
    mutate: () => Promise<T>,
  ): Promise<T> {
    const previous =
      workspaceMutationTails.get(workspaceId) ?? Promise.resolve();
    let release = (): void => undefined;
    const current = new Promise<void>((resolveCurrent) => {
      release = resolveCurrent;
    });
    workspaceMutationTails.set(workspaceId, current);
    await previous.catch(() => undefined);
    try {
      return await mutate();
    } finally {
      release();
      if (workspaceMutationTails.get(workspaceId) === current) {
        workspaceMutationTails.delete(workspaceId);
      }
    }
  }

  function getWorkspaceApprovalsFilePath(workspaceId: string): string {
    return join(workspaceRootDir(workspaceId), 'approvals.json');
  }

  async function readWorkspaceApprovalsFile(
    workspaceId: string,
  ): Promise<WorkspaceApprovalsReadResult> {
    const filePath = getWorkspaceApprovalsFilePath(workspaceId);
    try {
      const raw = await io.readText(filePath);
      const parsed: unknown = JSON.parse(raw);
      return { file: parseApprovalsFile(parsed), status: 'ok' };
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return { file: EMPTY_APPROVALS_FILE, status: 'missing' };
      }
      logError?.(
        `Ignoring unreadable approval configuration for project ${workspaceId}`,
        error,
      );
      return { file: UNREADABLE_APPROVALS_FILE, status: 'unreadable' };
    }
  }

  async function readWorkspaceApprovalsResult(
    workspaceId: string,
  ): Promise<WorkspaceApprovalsReadResult> {
    for (;;) {
      const inFlight = workspaceWritesInFlight.get(workspaceId);
      if (inFlight) {
        await Promise.allSettled(Array.from(inFlight));
        continue;
      }
      const revision = revisions.getWorkspaceApprovalRulesRevision(workspaceId);
      const result = await readWorkspaceApprovalsFile(workspaceId);
      if (
        workspaceWritesInFlight.has(workspaceId) ||
        revisions.getWorkspaceApprovalRulesRevision(workspaceId) !== revision
      ) {
        continue;
      }
      const retainedDenies = unconfirmedWorkspaceDenies.get(workspaceId);
      return retainedDenies === undefined
        ? result
        : {
            file: {
              ...UNREADABLE_APPROVALS_FILE,
              rules: unionDenies(retainedDenies, result.file.rules),
            },
            status: 'unreadable',
          };
    }
  }

  async function installWorkspaceApprovals(
    workspaceId: string,
    file: unknown,
    previous: ApprovalsFile | undefined,
  ): Promise<boolean> {
    let possibleRules: ApprovalRule[] = [];
    let releaseNarrowing: (() => void) | undefined;
    try {
      const payload = normalizeApprovalsFile(file);
      const replaced = unconfirmedWorkspaceDenies.has(workspaceId)
        ? undefined
        : (previous ?? (await readWorkspaceApprovalsFile(workspaceId)).file);
      possibleRules = [...(replaced?.rules ?? []), ...payload.rules];
      if (narrowsFileWriteRules(replaced?.rules, payload.rules)) {
        releaseNarrowing =
          revisions.markWorkspaceFileWriteNarrowing(workspaceId);
      }
      const filePath = getWorkspaceApprovalsFilePath(workspaceId);
      if (guardStorage) {
        await guardStorage(workspaceId, [filePath]);
      }
      await io.ensureDirectoryDurably(dirname(filePath));
      await io.writeFileAtomically(filePath, JSON.stringify(payload, null, 2));
      unconfirmedWorkspaceDenies.delete(workspaceId);
      revisions.markWorkspaceApprovalRulesChanged(workspaceId);
      return true;
    } catch (error) {
      if (isStorageOutcomeUnknownError(error)) {
        unconfirmedWorkspaceDenies.set(
          workspaceId,
          unionDenies(
            unconfirmedWorkspaceDenies.get(workspaceId) ?? [],
            possibleRules,
          ),
        );
        revisions.markWorkspaceApprovalRulesChanged(workspaceId);
        logError?.(
          `Asking for every action in project ${workspaceId} until its approvals save is confirmed`,
          error,
        );
      }
      return false;
    } finally {
      releaseNarrowing?.();
    }
  }

  async function writeWorkspaceApprovalsOver(
    workspaceId: string,
    file: unknown,
    previous: ApprovalsFile | undefined,
  ): Promise<boolean> {
    const write = revisions.trackWorkspaceApprovalRulesSave(
      workspaceId,
      installWorkspaceApprovals(workspaceId, file, previous),
    );
    const inFlight = workspaceWritesInFlight.get(workspaceId) ?? new Set();
    inFlight.add(write);
    workspaceWritesInFlight.set(workspaceId, inFlight);
    try {
      return await write;
    } finally {
      inFlight.delete(write);
      if (inFlight.size === 0) workspaceWritesInFlight.delete(workspaceId);
    }
  }

  return {
    getWorkspaceApprovalsFilePath,
    readWorkspaceApprovalsResult,
    async readWorkspaceApprovals(workspaceId: string): Promise<ApprovalsFile> {
      return (await readWorkspaceApprovalsResult(workspaceId)).file;
    },
    writeWorkspaceApprovals(
      workspaceId: string,
      file: unknown,
    ): Promise<boolean> {
      return serializeWorkspaceMutation(workspaceId, () =>
        writeWorkspaceApprovalsOver(workspaceId, file, undefined),
      );
    },
    addWorkspaceApprovalRule(
      workspaceId: string,
      rule: ApprovalRule,
    ): Promise<ApprovalsFile> {
      return serializeWorkspaceMutation(workspaceId, async () => {
        const existingResult = await readWorkspaceApprovalsFile(workspaceId);
        if (existingResult.status === 'unreadable') {
          throw new Error(
            `Refusing to overwrite unreadable approvals.json for project ${workspaceId}`,
          );
        }
        const existing = existingResult.file;
        const nextRules = addApprovalRuleOnce(existing.rules, rule);
        const updated: ApprovalsFile = {
          ...existing,
          rules: nextRules,
        };
        const hadUnconfirmed = unconfirmedWorkspaceDenies.has(workspaceId);
        if (
          !(await writeWorkspaceApprovalsOver(workspaceId, updated, existing))
        ) {
          if (!hadUnconfirmed && unconfirmedWorkspaceDenies.has(workspaceId)) {
            throw new StorageOutcomeUnknownError(
              'directory_flush',
              new Error(
                'Failed to confirm project approval rule directory flush',
              ),
              'workspace_approvals',
            );
          }
          throw new Error('Failed to persist project approval rule');
        }
        return updated;
      });
    },
    removeWorkspaceApprovalRule(
      workspaceId: string,
      ruleId: string,
    ): Promise<ApprovalsFile> {
      return serializeWorkspaceMutation(workspaceId, async () => {
        const existingResult = await readWorkspaceApprovalsFile(workspaceId);
        if (existingResult.status === 'unreadable') {
          throw new Error(
            `Refusing to overwrite unreadable approvals.json for project ${workspaceId}`,
          );
        }
        const existing = existingResult.file;
        const updated: ApprovalsFile = {
          ...existing,
          rules: existing.rules.filter((rule) => rule.id !== ruleId),
        };
        const hadUnconfirmed = unconfirmedWorkspaceDenies.has(workspaceId);
        if (
          !(await writeWorkspaceApprovalsOver(workspaceId, updated, existing))
        ) {
          if (!hadUnconfirmed && unconfirmedWorkspaceDenies.has(workspaceId)) {
            throw new StorageOutcomeUnknownError(
              'directory_flush',
              new Error(
                'Failed to confirm project approval rule removal directory flush',
              ),
              'workspace_approvals',
            );
          }
          throw new Error('Failed to persist project approval rule removal');
        }
        return updated;
      });
    },
    recordUnconfirmedWorkspaceSave(
      workspaceId: string,
      retainedDenies: readonly ApprovalRule[],
    ): void {
      unconfirmedWorkspaceDenies.set(
        workspaceId,
        unionDenies(
          unconfirmedWorkspaceDenies.get(workspaceId) ?? [],
          retainedDenies,
        ),
      );
      revisions.markWorkspaceApprovalRulesChanged(workspaceId);
    },
    clearUnconfirmedWorkspaceSave(workspaceId: string): void {
      unconfirmedWorkspaceDenies.delete(workspaceId);
      revisions.markWorkspaceApprovalRulesChanged(workspaceId);
    },
    runWithWorkspaceWriteBarrier<T>(
      workspaceId: string,
      task: (helpers: {
        readCurrentForSave: () => Promise<WorkspaceApprovalsReadResult>;
      }) => Promise<T>,
    ): Promise<T> {
      const readCurrentForSave =
        async (): Promise<WorkspaceApprovalsReadResult> => {
          const result = await readWorkspaceApprovalsFile(workspaceId);
          const retainedDenies = unconfirmedWorkspaceDenies.get(workspaceId);
          return retainedDenies === undefined
            ? result
            : {
                file: {
                  ...UNREADABLE_APPROVALS_FILE,
                  rules: unionDenies(retainedDenies, result.file.rules),
                },
                status: 'unreadable',
              };
        };
      const write = revisions.trackWorkspaceApprovalRulesSave(
        workspaceId,
        serializeWorkspaceMutation(workspaceId, () =>
          task({ readCurrentForSave }),
        ),
      );
      const settled = write.then(
        () => undefined,
        () => undefined,
      );
      const inFlight = workspaceWritesInFlight.get(workspaceId) ?? new Set();
      inFlight.add(settled);
      workspaceWritesInFlight.set(workspaceId, inFlight);
      void settled.finally(() => {
        inFlight.delete(settled);
        if (inFlight.size === 0) workspaceWritesInFlight.delete(workspaceId);
      });
      return write;
    },
  };
}

export interface PreferencesApprovalAuthority {
  globalApprovalRules: readonly ApprovalRule[];
  approvalDefaults: ApprovalDefaults;
}

export interface ChatApprovalStateKey {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export class ApprovalRuleIdConflictError extends Error {
  constructor(readonly ruleId: string) {
    super(
      `An approval rule with id ${ruleId} already exists with different contents.`,
    );
    this.name = 'ApprovalRuleIdConflictError';
  }
}

function stableRuleJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableRuleJson(item)).join(',')}]`;
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableRuleJson(v)}`).join(',')}}`;
}

export function addApprovalRuleOnce(
  existing: readonly ApprovalRule[],
  rule: ApprovalRule,
): ApprovalRule[] {
  const current = existing.find((item) => item.id === rule.id);
  if (current === undefined) return [...existing, rule];
  if (stableRuleJson(current) !== stableRuleJson(rule)) {
    throw new ApprovalRuleIdConflictError(rule.id);
  }
  return [...existing];
}

export function narrowsFileWriteRules(
  previous: readonly ApprovalRule[] | undefined,
  next: readonly ApprovalRule[],
): boolean {
  if (previous === undefined) return true;
  const targets = (
    rules: readonly ApprovalRule[],
    behavior: ApprovalRule['behavior'],
  ): string[] =>
    rules
      .filter(
        (rule) =>
          rule.behavior === behavior && rule.target.kind === 'file-write',
      )
      .map((rule) => JSON.stringify(rule.target));
  const nextAllows = new Set(targets(next, 'allow'));
  const previousDenies = new Set(targets(previous, 'deny'));
  return (
    targets(previous, 'allow').some((target) => !nextAllows.has(target)) ||
    targets(next, 'deny').some((target) => !previousDenies.has(target))
  );
}

export interface ApprovalRuleRevisions {
  readonly getWorkspaceApprovalRulesRevision: (workspaceId: string) => number;
  readonly trackWorkspaceApprovalRulesSave: <T>(
    workspaceId: string,
    save: Promise<T>,
  ) => Promise<T>;
  readonly getWorkspaceApprovalRulesSaveGeneration: (
    workspaceId: string,
  ) => number;
  readonly isWorkspaceApprovalRulesSettled: (workspaceId: string) => boolean;
  readonly markWorkspaceFileWriteNarrowing: (workspaceId: string) => () => void;
  readonly markWorkspaceApprovalRulesChanged: (workspaceId: string) => void;
  readonly getGlobalApprovalRulesRevision: () => number;
  readonly markGlobalApprovalRulesChanged: () => void;
  readonly markPreferencesAuthorityUnconfirmed: (
    confirmed: PreferencesApprovalAuthority,
  ) => void;
  readonly markPreferencesAuthorityConfirmed: () => void;
  readonly trackPreferencesAuthoritySave: <T>(
    save: Promise<T>,
    options: { narrowsFileWrites: boolean },
  ) => Promise<T>;
  readonly isGlobalApprovalRulesSettled: () => boolean;
  readonly isFileWriteNarrowingInFlight: (workspaceId: string) => boolean;
  readonly getGlobalApprovalRulesSaveGeneration: () => number;
  readonly readPreferencesApprovalAuthority: <T>(
    read: () => Promise<T>,
  ) => Promise<{
    value: T;
    confirmed: PreferencesApprovalAuthority | undefined;
  }>;
  readonly markApprovalDefaultsChanged: () => void;
  readonly getApprovalDefaultsRevision: () => number;
  readonly getApprovalSettingsRevision: () => number;
  readonly markChatApprovalStateChanged: (chat: ChatApprovalStateKey) => void;
  readonly getChatApprovalStateRevision: (chat: ChatApprovalStateKey) => number;
  readonly getApprovalAuthorityRevision: () => number;
  readonly advanceApprovalAuthorityRevision: () => void;
  readonly onApprovalAuthorityRevision: (
    listener: (revision: number) => void,
  ) => () => void;
}

function chatApprovalStateKey(chat: ChatApprovalStateKey): string {
  return `${chat.projectId}\u0000${chat.worktreeId}\u0000${chat.chatId}`;
}

export function createApprovalRuleRevisions(): ApprovalRuleRevisions {
  const workspaceRuleRevisions = new Map<string, number>();
  const workspaceRuleSavesInFlight = new Map<string, number>();
  const workspaceRuleSaveGenerations = new Map<string, number>();
  const workspaceFileWriteNarrowings = new Map<string, number>();
  const chatApprovalStateRevisions = new Map<string, number>();
  const approvalAuthorityListeners = new Set<(revision: number) => void>();

  let globalRuleRevision = 0;
  let globalRuleSaveGeneration = 0;
  let approvalSettingsRevision = 0;
  let approvalDefaultsRevision = 0;
  let confirmedPreferencesAuthority: PreferencesApprovalAuthority | null = null;
  let preferencesAuthorityRevision = 0;
  const preferencesAuthoritySavesInFlight = new Set<Promise<void>>();
  let preferencesAuthorityNarrowingSavesInFlight = 0;
  let approvalAuthorityRevision = 0;
  let approvalAuthorityNotifyQueued = false;

  function advanceApprovalAuthorityRevision(): void {
    approvalAuthorityRevision++;
    if (approvalAuthorityNotifyQueued) return;
    approvalAuthorityNotifyQueued = true;
    queueMicrotask(() => {
      approvalAuthorityNotifyQueued = false;
      const revision = approvalAuthorityRevision;
      for (const listener of Array.from(approvalAuthorityListeners)) {
        try {
          listener(revision);
        } catch {}
      }
    });
  }

  function getWorkspaceApprovalRulesSaveGeneration(
    workspaceId: string,
  ): number {
    return workspaceRuleSaveGenerations.get(workspaceId) ?? 0;
  }

  function advanceWorkspaceApprovalRulesSaveGeneration(
    workspaceId: string,
  ): void {
    workspaceRuleSaveGenerations.set(
      workspaceId,
      getWorkspaceApprovalRulesSaveGeneration(workspaceId) + 1,
    );
    advanceApprovalAuthorityRevision();
  }

  function markGlobalApprovalRulesChanged(): void {
    globalRuleRevision++;
    approvalSettingsRevision++;
    advanceApprovalAuthorityRevision();
  }

  function markPreferencesAuthorityChanged(): void {
    preferencesAuthorityRevision++;
    markGlobalApprovalRulesChanged();
  }

  return {
    getWorkspaceApprovalRulesRevision(workspaceId: string): number {
      return workspaceRuleRevisions.get(workspaceId) ?? 0;
    },

    trackWorkspaceApprovalRulesSave<T>(
      workspaceId: string,
      save: Promise<T>,
    ): Promise<T> {
      workspaceRuleSavesInFlight.set(
        workspaceId,
        (workspaceRuleSavesInFlight.get(workspaceId) ?? 0) + 1,
      );
      advanceWorkspaceApprovalRulesSaveGeneration(workspaceId);
      function release(): void {
        const remaining =
          (workspaceRuleSavesInFlight.get(workspaceId) ?? 1) - 1;
        if (remaining > 0)
          workspaceRuleSavesInFlight.set(workspaceId, remaining);
        else workspaceRuleSavesInFlight.delete(workspaceId);
        advanceWorkspaceApprovalRulesSaveGeneration(workspaceId);
      }
      save.then(release, release);
      return save;
    },

    getWorkspaceApprovalRulesSaveGeneration,

    isWorkspaceApprovalRulesSettled(workspaceId: string): boolean {
      return !workspaceRuleSavesInFlight.has(workspaceId);
    },

    markWorkspaceFileWriteNarrowing(workspaceId: string): () => void {
      workspaceFileWriteNarrowings.set(
        workspaceId,
        (workspaceFileWriteNarrowings.get(workspaceId) ?? 0) + 1,
      );
      let released = false;
      return (): void => {
        if (released) return;
        released = true;
        const remaining =
          (workspaceFileWriteNarrowings.get(workspaceId) ?? 1) - 1;
        if (remaining > 0)
          workspaceFileWriteNarrowings.set(workspaceId, remaining);
        else workspaceFileWriteNarrowings.delete(workspaceId);
      };
    },

    markWorkspaceApprovalRulesChanged(workspaceId: string): void {
      workspaceRuleRevisions.set(
        workspaceId,
        (workspaceRuleRevisions.get(workspaceId) ?? 0) + 1,
      );
      approvalSettingsRevision++;
      advanceApprovalAuthorityRevision();
    },

    getGlobalApprovalRulesRevision(): number {
      return globalRuleRevision;
    },

    markGlobalApprovalRulesChanged,

    markPreferencesAuthorityUnconfirmed(
      confirmed: PreferencesApprovalAuthority,
    ): void {
      const previous = confirmedPreferencesAuthority;
      confirmedPreferencesAuthority =
        previous === null
          ? confirmed
          : {
              globalApprovalRules: [
                ...previous.globalApprovalRules.filter(
                  (rule) =>
                    rule.behavior !== 'allow' ||
                    confirmed.globalApprovalRules.some(
                      (next) =>
                        next.behavior === 'allow' &&
                        JSON.stringify(next) === JSON.stringify(rule),
                    ),
                ),
                ...confirmed.globalApprovalRules.filter(
                  (rule) =>
                    rule.behavior === 'deny' &&
                    !previous.globalApprovalRules.some(
                      (prev) => JSON.stringify(prev) === JSON.stringify(rule),
                    ),
                ),
              ],
              approvalDefaults: leastPermissiveDefaults(
                previous.approvalDefaults,
                confirmed.approvalDefaults,
              ),
            };
      markPreferencesAuthorityChanged();
    },

    markPreferencesAuthorityConfirmed(): void {
      if (confirmedPreferencesAuthority === null) return;
      confirmedPreferencesAuthority = null;
      markPreferencesAuthorityChanged();
    },

    trackPreferencesAuthoritySave<T>(
      save: Promise<T>,
      options: { narrowsFileWrites: boolean },
    ): Promise<T> {
      if (options.narrowsFileWrites) {
        preferencesAuthorityNarrowingSavesInFlight++;
      }
      let released = false;
      const settled: Promise<void> = save.then(release, release);
      function release(): void {
        if (released) return;
        released = true;
        preferencesAuthoritySavesInFlight.delete(settled);
        if (options.narrowsFileWrites) {
          preferencesAuthorityNarrowingSavesInFlight = Math.max(
            0,
            preferencesAuthorityNarrowingSavesInFlight - 1,
          );
        }
        globalRuleSaveGeneration++;
        advanceApprovalAuthorityRevision();
      }
      preferencesAuthoritySavesInFlight.add(settled);
      globalRuleSaveGeneration++;
      advanceApprovalAuthorityRevision();
      return save;
    },

    isGlobalApprovalRulesSettled(): boolean {
      return preferencesAuthoritySavesInFlight.size === 0;
    },

    isFileWriteNarrowingInFlight(workspaceId: string): boolean {
      return (
        workspaceFileWriteNarrowings.has(workspaceId) ||
        preferencesAuthorityNarrowingSavesInFlight > 0
      );
    },

    getGlobalApprovalRulesSaveGeneration(): number {
      return globalRuleSaveGeneration;
    },

    async readPreferencesApprovalAuthority<T>(read: () => Promise<T>): Promise<{
      value: T;
      confirmed: PreferencesApprovalAuthority | undefined;
    }> {
      for (;;) {
        if (preferencesAuthoritySavesInFlight.size > 0) {
          await Promise.all(Array.from(preferencesAuthoritySavesInFlight));
          continue;
        }
        const revision = preferencesAuthorityRevision;
        const value = await read();
        if (
          preferencesAuthoritySavesInFlight.size > 0 ||
          preferencesAuthorityRevision !== revision
        ) {
          continue;
        }
        return { value, confirmed: confirmedPreferencesAuthority ?? undefined };
      }
    },

    markApprovalDefaultsChanged(): void {
      approvalSettingsRevision++;
      approvalDefaultsRevision++;
      advanceApprovalAuthorityRevision();
    },

    getApprovalDefaultsRevision(): number {
      return approvalDefaultsRevision;
    },

    getApprovalSettingsRevision(): number {
      return approvalSettingsRevision;
    },

    markChatApprovalStateChanged(chat: ChatApprovalStateKey): void {
      const key = chatApprovalStateKey(chat);
      chatApprovalStateRevisions.set(
        key,
        (chatApprovalStateRevisions.get(key) ?? 0) + 1,
      );
      advanceApprovalAuthorityRevision();
    },

    getChatApprovalStateRevision(chat: ChatApprovalStateKey): number {
      return chatApprovalStateRevisions.get(chatApprovalStateKey(chat)) ?? 0;
    },

    getApprovalAuthorityRevision(): number {
      return approvalAuthorityRevision;
    },

    advanceApprovalAuthorityRevision,

    onApprovalAuthorityRevision(
      listener: (revision: number) => void,
    ): () => void {
      approvalAuthorityListeners.add(listener);
      return () => {
        approvalAuthorityListeners.delete(listener);
      };
    },
  };
}

export interface WorkspaceApprovalsManifest {
  status: 'missing' | 'ok' | 'unreadable';
  defaultMode?: ApprovalMode;
  rules: ApprovalRule[];
  rulesSkipped?: boolean;
  repoRoot?: ApprovalRepoRoot;
}

export interface ApprovalRepoRoot {
  readonly path: string;
  readonly configured: string;
  readonly confirmed: boolean;
}

export interface WorkspaceApprovalsManifestHost {
  readonly resolveRepoRoot: (
    workspaceId: string,
  ) => Promise<string | ApprovalRepoRoot | undefined>;
  readonly canopyJson: Pick<CanopyJsonSourcePort, 'candidates' | 'read'>;
  readonly revisions: ApprovalRuleRevisions;
}

export interface WorkspaceApprovalsManifestReader {
  readonly readWorkspaceApprovalsManifest: (
    workspaceId: string,
  ) => Promise<WorkspaceApprovalsManifest>;
  readonly stopWatchers: () => void;
}

function emptyManifest(
  status: WorkspaceApprovalsManifest['status'],
): WorkspaceApprovalsManifest {
  return {
    status,
    ...(status === 'unreadable'
      ? { defaultMode: FAIL_CLOSED_APPROVAL_MODE }
      : {}),
    rules: [],
  };
}

function safeManifestDefaultMode(mode: unknown): ApprovalMode | undefined {
  if (!isApprovalMode(mode) || mode === 'full-access') {
    return undefined;
  }
  return mode;
}

export function createWorkspaceApprovalsManifestReader(
  host: WorkspaceApprovalsManifestHost,
): WorkspaceApprovalsManifestReader {
  const manifestWatchers = new Map<
    string,
    { repoRoot: string; watcher: FSWatcher }
  >();
  const observedManifests = new Map<string, string>();

  function watchManifestRoot(workspaceId: string, repoRoot: string): void {
    const current = manifestWatchers.get(workspaceId);
    if (current?.repoRoot === repoRoot) return;
    current?.watcher.close();
    manifestWatchers.delete(workspaceId);
    const fileNames = new Set(
      host.canopyJson
        .candidates(repoRoot)
        .map((candidate) => basename(candidate)),
    );
    try {
      const watcher = watch(
        repoRoot,
        { persistent: false },
        (_event, filename) => {
          if (!filename || fileNames.has(filename.toString())) {
            host.revisions.markWorkspaceApprovalRulesChanged(workspaceId);
          }
        },
      );
      watcher.on('error', () => {
        watcher.close();
        if (manifestWatchers.get(workspaceId)?.watcher === watcher) {
          manifestWatchers.delete(workspaceId);
        }
      });
      manifestWatchers.set(workspaceId, { repoRoot, watcher });
    } catch {}
  }

  function observeManifest(
    workspaceId: string,
    manifest: WorkspaceApprovalsManifest,
  ): WorkspaceApprovalsManifest {
    const observed = JSON.stringify([
      manifest.defaultMode ?? null,
      manifest.rules,
      manifest.status === 'unreadable',
    ]);
    const previous = observedManifests.get(workspaceId);
    observedManifests.set(workspaceId, observed);
    if (previous !== undefined && previous !== observed) {
      host.revisions.markWorkspaceApprovalRulesChanged(workspaceId);
    }
    return manifest;
  }

  return {
    stopWatchers(): void {
      for (const { watcher } of Array.from(manifestWatchers.values())) {
        watcher.close();
      }
      manifestWatchers.clear();
      observedManifests.clear();
    },

    async readWorkspaceApprovalsManifest(
      workspaceId: string,
    ): Promise<WorkspaceApprovalsManifest> {
      try {
        const resolved = await host.resolveRepoRoot(workspaceId);
        if (!resolved) {
          return observeManifest(workspaceId, emptyManifest('missing'));
        }
        const repoRoot =
          typeof resolved === 'string' ? resolved : resolved.path;
        const lookup =
          typeof resolved === 'string' ? {} : { repoRoot: resolved };
        watchManifestRoot(workspaceId, repoRoot);

        const verdict = await host.canopyJson.read(repoRoot);
        if (verdict.kind !== 'valid' || !verdict.file.approvals) {
          const withoutRules = observeManifest(
            workspaceId,
            emptyManifest(
              verdict.kind === 'valid'
                ? 'ok'
                : verdict.kind === 'missing'
                  ? 'missing'
                  : 'unreadable',
            ),
          );
          return { ...withoutRules, ...lookup };
        }

        const defaultMode = safeManifestDefaultMode(
          verdict.file.approvals.defaultMode,
        );
        const rules = normalizeApprovalRules(
          verdict.file.approvals.rules ?? [],
        );
        const manifest = observeManifest(workspaceId, {
          status: 'ok',
          ...(defaultMode !== undefined ? { defaultMode } : {}),
          rules,
        });
        return {
          ...manifest,
          ...lookup,
          ...(verdict.approvalRulesSkipped && { rulesSkipped: true }),
        };
      } catch {
        return observeManifest(workspaceId, emptyManifest('unreadable'));
      }
    },
  };
}

export type ApprovalSurface = 'worktree' | 'cowork' | 'app-advisor';

export interface ResolveApprovalModeInput {
  tabMode?: ApprovalMode;
  hookMode?: ApprovalMode;
  workspaceDefault?: ApprovalMode;
  canopyJsonDefault?: ApprovalMode;
  surface: ApprovalSurface;
  defaults: ApprovalDefaults;
}

export const PRODUCT_DEFAULT_APPROVAL_MODE: ApprovalMode =
  DEFAULT_APPROVAL_DEFAULTS.worktree;

export const UNRESOLVABLE_TARGET_APPROVAL_MODE: ApprovalMode =
  FAIL_CLOSED_APPROVAL_MODE;

export const DEGRADED_READ_APPROVAL_DEFAULTS: Readonly<ApprovalDefaults> =
  Object.freeze({
    worktree: UNRESOLVABLE_TARGET_APPROVAL_MODE,
    cowork: UNRESOLVABLE_TARGET_APPROVAL_MODE,
    appAdvisor: UNRESOLVABLE_TARGET_APPROVAL_MODE,
  });

export const SENTINEL_CHAT_PROJECT_IDS: ReadonlySet<string> = new Set([
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
]);

const APPROVAL_MODE_RANK: Readonly<Record<ApprovalMode, number>> = {
  ask: 0,
  auto: 1,
  'full-access': 2,
};

export function approvalDefaultsFromPreferences(
  preferences: { approvalDefaults: ApprovalDefaults } | null | undefined,
): ApprovalDefaults {
  if (!preferences) {
    return { ...DEGRADED_READ_APPROVAL_DEFAULTS };
  }
  return preferences.approvalDefaults;
}

export function lessPermissiveApprovalMode(
  first: ApprovalMode,
  second: ApprovalMode,
): ApprovalMode {
  return APPROVAL_MODE_RANK[first] <= APPROVAL_MODE_RANK[second]
    ? first
    : second;
}

export function isApprovalModeDowngrade(
  previousMode: ApprovalMode,
  nextMode: ApprovalMode,
): boolean {
  return APPROVAL_MODE_RANK[nextMode] < APPROVAL_MODE_RANK[previousMode];
}

export function leastPermissiveDefaults(
  first: ApprovalDefaults,
  second: ApprovalDefaults,
): ApprovalDefaults {
  return {
    worktree: lessPermissiveApprovalMode(first.worktree, second.worktree),
    cowork: lessPermissiveApprovalMode(first.cowork, second.cowork),
    appAdvisor: lessPermissiveApprovalMode(first.appAdvisor, second.appAdvisor),
  };
}

export function unifyApprovalDefaults(
  defaults: ApprovalDefaults,
): ApprovalDefaults {
  let mode: ApprovalMode = defaults.worktree;
  for (const surface of APPROVAL_DEFAULT_SURFACES) {
    mode = lessPermissiveApprovalMode(mode, defaults[surface]);
  }
  const unified = { ...defaults };
  for (const surface of APPROVAL_DEFAULT_SURFACES) {
    unified[surface] = mode;
  }
  return unified;
}

export function defaultsKeyForSurface(
  surface: ApprovalSurface,
): keyof ApprovalDefaults {
  if (surface === 'cowork') {
    return 'cowork';
  }
  if (surface === 'app-advisor') {
    return 'appAdvisor';
  }
  return 'worktree';
}

export function resolveApprovalMode(
  input: ResolveApprovalModeInput,
): ApprovalMode {
  if (input.tabMode !== undefined) {
    return input.tabMode;
  }
  const surfaceDefault =
    input.workspaceDefault ??
    input.defaults?.[defaultsKeyForSurface(input.surface)] ??
    PRODUCT_DEFAULT_APPROVAL_MODE;
  const repositoryClampedDefault =
    input.canopyJsonDefault === undefined
      ? surfaceDefault
      : lessPermissiveApprovalMode(input.canopyJsonDefault, surfaceDefault);
  if (input.hookMode !== undefined) {
    return lessPermissiveApprovalMode(input.hookMode, repositoryClampedDefault);
  }
  return repositoryClampedDefault;
}

export function classifyApprovalSurface(
  projectId: string,
  isCoworkWorkspace: (workspaceId: string) => boolean,
): ApprovalSurface {
  if (isBotProjectId(projectId) || projectId === PIPELINE_EDITOR_PROJECT_ID) {
    return 'app-advisor';
  }
  if (isCoworkWorkspace(projectId)) {
    return 'cowork';
  }
  return 'worktree';
}

type HostApprovalRuleTarget = ApprovalRule['target'];

export class InvalidPortableApprovalTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPortableApprovalTargetError';
  }
}

function toHostPathRef(path: string): string {
  return `${CORE_APPROVAL_HOST_PATH_REF_PREFIX}${Buffer.from(path, 'utf8').toString('base64url')}`;
}

function fromHostPathRef(ref: string): string {
  if (!CoreApprovalHostPathRefSchema.safeParse(ref).success) {
    throw new InvalidPortableApprovalTargetError(
      'Approval rule target carries a malformed host path reference.',
    );
  }
  const path = Buffer.from(
    ref.slice(CORE_APPROVAL_HOST_PATH_REF_PREFIX.length),
    'base64url',
  ).toString('utf8');
  if (path.length === 0 || toHostPathRef(path) !== ref) {
    throw new InvalidPortableApprovalTargetError(
      'Approval rule target carries a malformed host path reference.',
    );
  }
  return path;
}

function portablePath(
  path: string,
): { relativePath: string } | { hostPathRef: string } {
  return CoreApprovalRelativePathSchema.safeParse(path).success
    ? { relativePath: path }
    : { hostPathRef: toHostPathRef(path) };
}

function hostPath(target: {
  relativePath?: string;
  hostPathRef?: string;
}): string | undefined {
  if (target.relativePath !== undefined) {
    if (
      !CoreApprovalRelativePathSchema.safeParse(target.relativePath).success
    ) {
      throw new InvalidPortableApprovalTargetError(
        'Approval rule target relativePath must be worktree-relative.',
      );
    }
    return target.relativePath;
  }
  if (target.hostPathRef !== undefined) {
    return fromHostPathRef(target.hostPathRef);
  }
  return undefined;
}

export function toPortableApprovalTarget(
  target: HostApprovalRuleTarget,
): CoreApprovalStoredRuleTarget {
  switch (target.kind) {
    case 'file-write':
      return { kind: 'file-write', ...portablePath(target.path) };
    case 'browser-upload':
      return target.path === undefined
        ? { kind: 'browser-upload', origin: target.origin }
        : {
            kind: 'browser-upload',
            origin: target.origin,
            ...portablePath(target.path),
          };
    case 'mcp':
      return target.tool === undefined
        ? { kind: 'mcp', server: target.server }
        : { kind: 'mcp', server: target.server, tool: target.tool };
    default:
      return target;
  }
}

export function fromPortableApprovalTarget(
  target: CoreApprovalStoredRuleTarget,
): HostApprovalRuleTarget {
  switch (target.kind) {
    case 'file-write': {
      const path = hostPath(target);
      if (path === undefined) {
        throw new InvalidPortableApprovalTargetError(
          'Approval rule file-write target needs relativePath or hostPathRef.',
        );
      }
      return { kind: 'file-write', path };
    }
    case 'browser-upload': {
      const path = hostPath(target);
      return path === undefined
        ? { kind: 'browser-upload', origin: target.origin }
        : { kind: 'browser-upload', origin: target.origin, path };
    }
    case 'mcp':
      return target.tool === undefined
        ? { kind: 'mcp', server: target.server }
        : { kind: 'mcp', server: target.server, tool: target.tool };
    default:
      return target;
  }
}

export function toPortableApprovalRule(
  rule: ApprovalRule,
): CoreApprovalStoredRule {
  return {
    id: rule.id,
    behavior: rule.behavior,
    target: toPortableApprovalTarget(rule.target),
    createdAt: rule.createdAt,
    origin: rule.origin,
  };
}

export function fromPortableApprovalRule(
  rule: CoreApprovalStoredRule,
): ApprovalRule {
  return {
    id: rule.id,
    behavior: rule.behavior,
    target: fromPortableApprovalTarget(rule.target),
    createdAt: rule.createdAt,
    origin: rule.origin,
  };
}
