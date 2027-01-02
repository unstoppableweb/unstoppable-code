import { resolveExistingAncestorPath } from '@canopy/desktop-shared/node/approvals/paths';
export {
  resolveExistingAncestorPath,
  isPathCaseInsensitiveAt,
} from '@canopy/desktop-shared/node/approvals/paths';
import {
  approvalProtectedFileWriteOriginals,
  approvalProtectedFileWritePaths,
  approvalProtectedWriteOnlyOriginals,
  approvalProtectedWriteOnlyPaths,
  type ApprovalStorageLocations,
} from '@canopy/core-runtime/node/agent/approvals/protected-paths';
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
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { getDataDir, getWorkspaceDir } from '../lib/paths';

export interface ApprovalRuleTier {
  rules: ApprovalRule[];
  unreadable: boolean;
}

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
  if (chat.projectId === STANDALONE_CHAT_PROJECT_ID) {
    return resolveCoworkWorkspaceId(chat.worktreeId);
  }
  return chat.projectId;
}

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
    unreadable:
      fileResult.status === 'unreadable' || manifest.status === 'unreadable',
  };
}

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

function approvalStorageOf(workspaceId: string): ApprovalStorageLocations {
  return {
    dataRoot: getDataDir(),
    approvalsFile: getWorkspaceApprovalsFilePath(workspaceId),
    workspaceDir: getWorkspaceDir(workspaceId),
  };
}

export async function protectedApprovalFileWritePaths(
  workspaceId: string,
  basePath: string,
): Promise<string[]> {
  return approvalProtectedFileWritePaths(
    approvalStorageOf(workspaceId),
    basePath,
    resolveExistingAncestorPath,
  );
}

export async function protectedApprovalWriteOnlyPaths(
  workspaceId: string,
  basePath: string,
): Promise<string[]> {
  return approvalProtectedWriteOnlyPaths(
    approvalStorageOf(workspaceId),
    basePath,
    resolveExistingAncestorPath,
  );
}

export function protectedApprovalFileWriteOriginals(
  workspaceId: string,
): string[] {
  return approvalProtectedFileWriteOriginals(approvalStorageOf(workspaceId));
}

export function protectedApprovalWriteOnlyOriginals(
  workspaceId: string,
): string[] {
  return approvalProtectedWriteOnlyOriginals(approvalStorageOf(workspaceId));
}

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
    return UNRESOLVABLE_TARGET_APPROVAL_MODE;
  }
  return resolveApprovalDefaultForWorkspace(target.projectId);
}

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

export function surfaceForChat(projectId: string): ApprovalSurface {
  return classifyApprovalSurface(projectId, isCoworkWorkspace);
}
