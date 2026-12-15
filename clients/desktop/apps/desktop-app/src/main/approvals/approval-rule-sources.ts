import { resolveExistingAncestorPath } from '@canopy/desktop-shared/node/approvals/paths';
export {
  resolveExistingAncestorPath,
  isPathCaseInsensitiveAt,
} from '@canopy/desktop-shared/node/approvals/paths';
import { basename, dirname, join } from 'node:path';
import {
  PRODUCT_DEFAULT_APPROVAL_MODE,
  SENTINEL_CHAT_PROJECT_IDS,
  UNRESOLVABLE_TARGET_APPROVAL_MODE,
  approvalDefaultsFromPreferences,
  classifyApprovalSurface,
  defaultsKeyForSurface,
  leastPermissiveDefaults,
  lessPermissiveApprovalMode,
  resolveApprovalMode,
  type ApprovalSurface,
  type ResolveApprovalModeInput,
} from '@canopy/core-runtime/node/agent/approvals/approvals-persistence';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type ApprovalDefaults,
  type ApprovalMode,
  type ApprovalRule,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  getWorkspaceApprovalsFilePath,
  readWorkspaceApprovals,
  readWorkspaceApprovalsResult,
} from '../lib/approvals-persistence';
import { readPreferencesFileDetailed } from '../lib/preferences-store';
import {
  markApprovalDefaultsChanged,
  readPreferencesApprovalAuthority,
} from './rule-revisions';
import { readWorkspaceApprovalsManifest } from '../lib/workspace-approvals-manifest';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { getCodeReviewTargetSync } from '../lib/code-review-registry';
import { getPlanExploreTargetSync } from '../lib/plan-explore-registry';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import {
  createPreferencesGenerationPath,
  createPreferencesLastGoodPath,
  preferencesBackupPathPattern,
} from '../lib/preferences-file-paths';
import {
  getMigrationsFilePath,
  getWorkspaceClaudeMdPath,
  getWorkspaceDir,
  preferencesReadPaths,
} from '../lib/paths';
import { operationLedgerProtectedEntries } from '../lib/operation-ledger-protected-paths';
import { PREFERENCE_OUTBOX_FILE_NAME } from '../lib/preference-outbox';
import {
  createMigrationsLastGoodPath,
  migrationsDamagedPathPattern,
} from '../lib/migrations-file-paths';
import { chatStateProtectedEntries } from '../lib/chat-state-protected-paths';

/**
 * Where an approval session reads its rules and roots from. Every approval
 * session and every view of a chat's effective policy reads them through
 * these functions, so the two apply the same rules.
 */

/** A persisted rule tier; `unreadable` makes a session prompt for everything. */
export interface ApprovalRuleTier {
  rules: ApprovalRule[];
  unreadable: boolean;
}

/** The workspace whose persisted approval rules govern a chat's session. */
export function approvalPolicyWorkspaceId(chat: {
  projectId: string;
  worktreeId: string;
  policyProjectId?: string;
}): string {
  if (chat.policyProjectId) return chat.policyProjectId;
  if (chat.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    return (
      getCodeReviewTargetSync(chat.worktreeId)?.projectId ?? chat.projectId
    );
  }
  if (chat.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    return (
      getPlanExploreTargetSync(chat.worktreeId)?.projectId ?? chat.projectId
    );
  }
  if (chat.projectId === STANDALONE_CHAT_PROJECT_ID) {
    return resolveCoworkWorkspaceId(chat.worktreeId);
  }
  return chat.projectId;
}

/**
 * The workspace tier: the user's approvals file, plus only the deny rules of
 * the repository's manifest. Repository-authored policy may only reduce
 * trust: manifest allows are not user acknowledgements.
 */
export async function readWorkspaceApprovalRuleTier(
  workspaceId: string,
): Promise<ApprovalRuleTier> {
  const [fileResult, manifest] = await Promise.all([
    readWorkspaceApprovalsResult(workspaceId),
    readWorkspaceApprovalsManifest(workspaceId),
  ]);
  return {
    rules: [
      ...fileResult.file.rules,
      ...manifest.rules.filter((rule) => rule.behavior === 'deny'),
    ],
    unreadable: fileResult.status === 'unreadable',
  };
}

/**
 * The global tier, from the user's preferences. While they are unreadable,
 * the served last-good still contributes its deny rules: it is not authority
 * to allow, but a known deny must not soften into a prompt.
 */
export async function readGlobalApprovalRuleTier(): Promise<ApprovalRuleTier> {
  const { value: tier, confirmed } = await readPreferencesApprovalAuthority(
    readPersistedGlobalApprovalRuleTier,
  );
  return confirmed === undefined
    ? tier
    : withConfirmedAllows(tier, confirmed.globalApprovalRules);
}

async function readPersistedGlobalApprovalRuleTier(): Promise<ApprovalRuleTier> {
  const { preferences, authority, served } = await readPreferencesFileDetailed({
    includeServed: true,
  });
  if (authority !== 'unreadable') {
    return { rules: preferences.globalApprovalRules, unreadable: false };
  }
  return {
    rules: (served?.globalApprovalRules ?? []).filter(
      (rule) => rule.behavior === 'deny',
    ),
    unreadable: true,
  };
}

/**
 * While a preferences save is unconfirmed, either version of the rules may be
 * what survives a crash: an allow applies only when both hold it, and a deny
 * applies when either does.
 */
function withConfirmedAllows(
  tier: ApprovalRuleTier,
  confirmed: readonly ApprovalRule[],
): ApprovalRuleTier {
  const ruleKey = (rule: ApprovalRule): string => JSON.stringify(rule);
  const confirmedKeys = new Set(confirmed.map(ruleKey));
  const rules = tier.rules.filter(
    (rule) => rule.behavior === 'deny' || confirmedKeys.has(ruleKey(rule)),
  );
  const keptKeys = new Set(rules.map(ruleKey));
  for (const rule of confirmed) {
    if (rule.behavior === 'deny' && !keptKeys.has(ruleKey(rule))) {
      rules.push(rule);
    }
  }
  return { rules, unreadable: tier.unreadable };
}

/**
 * The approval policy files a governed agent must never silently modify:
 * the rule files, the preferences copies recovery restores or keeps, the
 * generation record that decides whether recovery may restore last-good, and
 * the migrations ledger and its recovery copies, whose loss re-runs
 * approval-mode migrations. Preferences backups and kept damaged ledgers are
 * file-rule globs, since recovery names each one when it creates it.
 *
 * Also the preferences owner records, since a junk or foreign one refuses
 * every preferences save, and the preferences backups and the restore
 * folders beside them, whose files sit one level down (CAN-7924). Their
 * folders, and `storage-records` and `backups`, count as files: a file there
 * makes the records unreadable, and moving one away loses them.
 *
 * Also the preference outbox beside the document, whose drain sends each
 * queued save on the route it stores, owner writes included (CAN-8593).
 */
export async function protectedApprovalFileWritePaths(
  workspaceId: string,
  basePath: string,
): Promise<string[]> {
  const preferencesPath = preferencesReadPaths.document();
  const ownerRecords = preferencesReadPaths.ownerRecords();
  const backups = preferencesReadPaths.backups();
  const backupPattern = preferencesBackupPathPattern(preferencesPath);
  const migrationsPath = getMigrationsFilePath();
  const chatState = await chatStateProtectedEntries();
  const paths = await Promise.all([
    ...protectedApprovalFileWriteOriginals(workspaceId).map((path) =>
      protectedNamePath(path, basePath),
    ),
    // The folder, not the glob: a file literally named like the glob must not
    // redirect the pattern through a symlink.
    ...[backupPattern, migrationsDamagedPathPattern(migrationsPath)].map(
      (pattern) =>
        resolveExistingAncestorPath(dirname(pattern), basePath).then(
          (folder) =>
            folder === undefined ? undefined : join(folder, basename(pattern)),
        ),
    ),
    ...[
      { folder: ownerRecords, glob: ['*'] },
      { folder: backups, glob: ['*'] },
      { folder: backups, glob: ['*', '*'] },
      // An entry matches only paths exactly as deep, so each depth is listed.
      { folder: dirname(ownerRecords), glob: ['*'] },
      { folder: dirname(ownerRecords), glob: ['*', '*'] },
      { folder: dirname(backups), glob: ['*'] },
      { folder: dirname(backups), glob: ['*', '*'] },
      ...operationLedgerProtectedEntries(),
      ...chatState,
      { folder: dirname(backups), glob: ['*', '*', '*'] },
      { folder: dirname(backups), glob: ['*', '*', '*', '*'] },
      { folder: dirname(backups), glob: ['*', '*', '*', '*', '*'] },
    ].map(({ folder, glob }) =>
      resolveExistingAncestorPath(folder, basePath).then((resolved) =>
        resolved === undefined ? undefined : join(resolved, ...glob),
      ),
    ),
  ]);
  return Array.from(
    new Set(paths.filter((path): path is string => path !== undefined)),
  );
}

/**
 * The workspace's own `CLAUDE.md` and its `AGENTS.md` alias, which the app
 * saves under its own lock and ownership check (CAN-4735): an agent asks
 * before writing them, but reads and searches them freely. Each is named
 * under its resolved folder, which a save keeps when it replaces a link. A
 * repository's `CLAUDE.md` is another path and stays unprotected.
 */
export async function protectedApprovalWriteOnlyPaths(
  workspaceId: string,
  basePath: string,
): Promise<string[]> {
  const paths = await Promise.all(
    protectedApprovalWriteOnlyOriginals(workspaceId).map((path) =>
      protectedNamePath(path, basePath),
    ),
  );
  return Array.from(
    new Set(paths.filter((path): path is string => path !== undefined)),
  );
}

/**
 * The protected approval policy files by their own paths, which the approval
 * session follows on every check (CAN-8920): where each points now, and its
 * name under the folder it sits in now, so a link at the file or at a parent
 * folder can be made or pointed elsewhere mid-session.
 */
export function protectedApprovalFileWriteOriginals(
  workspaceId: string,
): string[] {
  const preferencesPath = preferencesReadPaths.document();
  const ownerRecords = preferencesReadPaths.ownerRecords();
  const backups = preferencesReadPaths.backups();
  const migrationsPath = getMigrationsFilePath();
  return [
    getWorkspaceApprovalsFilePath(workspaceId),
    preferencesPath,
    createPreferencesLastGoodPath(preferencesPath),
    createPreferencesGenerationPath(preferencesPath),
    join(dirname(preferencesPath), PREFERENCE_OUTBOX_FILE_NAME),
    migrationsPath,
    createMigrationsLastGoodPath(migrationsPath),
    dirname(ownerRecords),
    ownerRecords,
    dirname(backups),
    backups,
  ];
}

/** The workspace's `CLAUDE.md` and `AGENTS.md` by their own paths, as above. */
export function protectedApprovalWriteOnlyOriginals(
  workspaceId: string,
): string[] {
  return [
    getWorkspaceClaudeMdPath(workspaceId),
    join(getWorkspaceDir(workspaceId), 'AGENTS.md'),
  ];
}

/**
 * A protected file by its name in its folder as resolved at the session's
 * start. It stays protected for the session, since a running provider reads
 * the workspace's `CLAUDE.md` from the folder it was started in; the approval
 * session adds where it points whenever it is a link (CAN-8920).
 */
function protectedNamePath(
  path: string,
  basePath: string,
): Promise<string | undefined> {
  return resolveExistingAncestorPath(dirname(path), basePath).then((folder) =>
    folder === undefined ? undefined : join(folder, basename(path)),
  );
}

/*
 * Electron main's approval mode resolution and surface-default write barriers
 * (CAN-3166). Hosted beside approval rule sources so main's bundle stays flat;
 * `../lib/approval-mode-resolution` re-exports these for every importer.
 */
export {
  PRODUCT_DEFAULT_APPROVAL_MODE,
  UNRESOLVABLE_TARGET_APPROVAL_MODE,
  approvalDefaultsFromPreferences,
  defaultsKeyForSurface,
  lessPermissiveApprovalMode,
  resolveApprovalMode,
  type ApprovalSurface,
  type ResolveApprovalModeInput,
};

const pendingApprovalDefaultWrites = new Map<
  keyof ApprovalDefaults,
  Set<Promise<void>>
>();

/**
 * Registers a surface-default write before it waits for the serialized
 * preferences queue. Resolved-default reads wait for these barriers so they
 * cannot permanently stamp the previous disk value onto a newly created tab.
 */
export function beginPendingApprovalDefaultWrite(
  surface: keyof ApprovalDefaults,
): () => void {
  let resolveWrite: (() => void) | undefined;
  const completion = new Promise<void>((resolve) => {
    resolveWrite = resolve;
  });
  const writes = pendingApprovalDefaultWrites.get(surface) ?? new Set();
  writes.add(completion);
  pendingApprovalDefaultWrites.set(surface, writes);
  markApprovalDefaultsChanged();
  let active = true;

  return (): void => {
    if (!active) {
      return;
    }
    active = false;
    markApprovalDefaultsChanged();
    writes.delete(completion);
    if (writes.size === 0) {
      pendingApprovalDefaultWrites.delete(surface);
    }
    resolveWrite?.();
  };
}

export interface ApprovalPreferencesRead {
  preferences: PreferencesData;
  defaults: ApprovalDefaults;
}

/** Drains same-surface writes, including writes registered while waiting. */
export function waitForPendingApprovalDefaultWrites(
  surface: keyof ApprovalDefaults,
): Promise<void> {
  const pendingWrites = pendingApprovalDefaultWrites.get(surface);
  if (!pendingWrites) {
    return Promise.resolve();
  }
  return Promise.all(Array.from(pendingWrites)).then(() =>
    waitForPendingApprovalDefaultWrites(surface),
  );
}

/**
 * Drains every same-surface write that joins before the committed read starts.
 * The defaults are derived as soon as that read completes so acknowledging a
 * recovery notification cannot retroactively make a degraded result trusted.
 * Only the defaults fail closed; launch settings keep the served last-good.
 * After an unconfirmed preferences save, each default is the less permissive
 * of the file's and the last confirmed one.
 */
export function readApprovalPreferencesForSurface(
  surface: ApprovalSurface,
): Promise<ApprovalPreferencesRead> {
  const surfaceKey = defaultsKeyForSurface(surface);
  const pendingWrites = pendingApprovalDefaultWrites.get(surfaceKey);
  if (pendingWrites) {
    return Promise.all(Array.from(pendingWrites)).then(() =>
      readApprovalPreferencesForSurface(surface),
    );
  }
  return readPreferencesApprovalAuthority(() =>
    readPreferencesFileDetailed({ includeServed: true }),
  ).then(({ value: { preferences, authority, served }, confirmed }) => {
    const defaults = approvalDefaultsFromPreferences(
      authority === 'unreadable' ? null : preferences,
    );
    return {
      preferences: served ?? preferences,
      defaults:
        confirmed === undefined
          ? defaults
          : leastPermissiveDefaults(defaults, confirmed.approvalDefaults),
    };
  });
}

export async function resolveApprovalDefaultForWorkspace(
  resolvedProjectId: string,
): Promise<ApprovalMode> {
  const surface = surfaceForChat(resolvedProjectId);
  const [workspaceApprovals, manifest, approvalPreferences] = await Promise.all(
    [
      readWorkspaceApprovals(resolvedProjectId),
      readWorkspaceApprovalsManifest(resolvedProjectId),
      readApprovalPreferencesForSurface(surface),
    ],
  );
  return resolveApprovalMode({
    workspaceDefault: workspaceApprovals.defaultMode,
    canopyJsonDefault: manifest.defaultMode,
    surface,
    defaults: approvalPreferences.defaults,
  });
}

/**
 * Resolves a main-process-owned chat's effective mode from the same persisted
 * sources used by the renderer. Portal sends have no renderer available to
 * pre-resolve and stamp this value onto a newly created tab.
 */
export async function resolvePersistedApprovalMode(
  projectId: string,
  worktreeId: string,
  tabMode?: ApprovalMode,
): Promise<ApprovalMode> {
  if (tabMode !== undefined) {
    return tabMode;
  }
  const target = resolveWorktreeTargetIds(projectId, worktreeId);
  if (!target) {
    // A read failure, not a user default: stay fail-closed.
    return UNRESOLVABLE_TARGET_APPROVAL_MODE;
  }
  return resolveApprovalDefaultForWorkspace(target.projectId);
}

/**
 * Maps a chat's `(projectId, worktreeId)` pair onto the workspace id that owns
 * its approval settings, collapsing the code-review, plan-explore, and legacy
 * cowork sentinels onto their real workspace. Returns `undefined` when the
 * sentinel cannot be resolved, so callers fail closed rather than writing or
 * reading approval state against a sentinel id.
 */
export function resolveApprovalProjectId(
  projectId: string,
  worktreeId?: string,
): string | undefined {
  if (!SENTINEL_CHAT_PROJECT_IDS.has(projectId)) {
    return projectId;
  }
  if (!worktreeId) {
    return undefined;
  }
  return resolveWorktreeTargetIds(projectId, worktreeId)?.projectId;
}

/** Classifies a chat's owning project/workspace id into an `ApprovalSurface`. */
export function surfaceForChat(projectId: string): ApprovalSurface {
  return classifyApprovalSurface(projectId, isCoworkWorkspace);
}
