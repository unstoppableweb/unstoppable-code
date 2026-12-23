import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  type ApprovalRuleRevisions,
  type WorkspaceApprovalsManifest,
  SENTINEL_CHAT_PROJECT_IDS,
  addApprovalRuleOnce,
  createApprovalRuleRevisions,
  createNodeApprovalsFileIo,
  createWorkspaceApprovalsManifestReader,
  createWorkspaceApprovalsStore,
} from '@canopy/core-runtime/node/agent/approvals';
import {
  createCoreApprovalRulesModule,
  createPreferencesApprovalsStore,
  type PreferencesApprovalsWritePath,
} from '@canopy/core-runtime/node/agent/approvals/daemon';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import type { ApprovalRule } from '@canopy/protocol/approval-policy';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import type { ClaudeTerminalIndirectPolicyFacts } from '@canopy/protocol/canopy-core';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { readDaemonCodeReviewScope } from './chat-code-review-registry';
import { readNodeW5FileSync } from './chat-workspace-port';

/** The stored rule tiers of one workspace, with whether one was unreadable. */
export interface DaemonApprovalRuleTiers {
  readonly project: readonly ApprovalRule[];
  readonly global: readonly ApprovalRule[];
  /**
   * A tier exists but could not be read (the committed manifest included), its
   * last save is unconfirmed, or the chat's rules live in another workspace
   * this reader does not resolve: a deny may be missing, so the caller must
   * not allow from these rules.
   */
  readonly unreadable: boolean;
}

export type DaemonApprovalRuleTiersReader = (
  workspaceId: string,
) => Promise<DaemonApprovalRuleTiers>;

export interface DaemonApprovalRulesOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  readonly canopyJson: Pick<CanopyJsonSourcePort, 'candidates' | 'read'>;
  /**
   * Resolves a configured repo path or worktree path to its reference repo
   * root; omitted in split mode where no Git reader is composed.
   */
  readonly repoRoot?: (configuredPath: string) => Promise<string>;
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  /** Host operating system for Windows transient rename retries. */
  readonly platform?: string | null;
  /** The rule revisions, shared with the chat turn hand-off (AQ-5b2). */
  readonly revisions?: ApprovalRuleRevisions;
  /**
   * The preferences repository queue, write latch and `core.config` commit
   * publisher that serve `core.config.update`, where the daemon keeps
   * preferences. Absent (split mode, or legacy-owned preferences), global
   * rule writes are refused.
   */
  readonly preferencesWritePath?: PreferencesApprovalsWritePath;
  /**
   * Takes the in-process reader over this module's own stores, so it waits
   * for their saves in flight (CAN-10760 R7a).
   */
  readonly bindRuleTiers?: (read: DaemonApprovalRuleTiersReader) => void;
}

const APP_MANAGED_SENTINEL_IDS: ReadonlySet<string> = new Set([
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
]);

function isCustomBotProject(workspaceId: string): boolean {
  return workspaceId !== APP_ADVISOR_PROJECT_ID && isBotProjectId(workspaceId);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Verifies every existing path segment from `boundary` down to `target` is
 * link-free and stays strictly inside `boundary`. Defense-in-depth for custom
 * Bot approval storage inside the daemon.
 */
async function assertPathLinkFreeInside(
  boundary: string,
  target: string,
): Promise<void> {
  const root = resolve(boundary);
  const resolvedTarget = resolve(target);
  const rel = relative(root, resolvedTarget);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('Custom bot approval storage path escapes bot folder');
  }
  const segments = rel === '' ? [] : rel.split(sep);
  let cursor = root;
  for (const step of ['', ...segments]) {
    cursor = step === '' ? root : join(cursor, step);
    try {
      const stats = await lstat(cursor);
      if (stats.isSymbolicLink()) {
        throw new Error('Custom bot approval storage path contains a symlink');
      }
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return;
      }
      throw error;
    }
  }
}

/**
 * Resolves the workspace root directory holding `approvals.json`, mirroring
 * Electron main's `getChatWorkspaceRootDir` (`app-workspaces/<id>` for Bots,
 * shared-container-viewer, and sentinel ids without a workspace manifest;
 * `workspaces/<id>` otherwise).
 */
function workspaceRootDirFor(dataRoot: string, workspaceId: string): string {
  validateId(workspaceId, 'workspaceId');
  const workspacesRoot = join(dataRoot, 'workspaces');
  const appWorkspacesRoot = join(dataRoot, 'app-workspaces');
  if (
    isBotProjectId(workspaceId) ||
    workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID
  ) {
    return join(appWorkspacesRoot, workspaceId);
  }
  if (APP_MANAGED_SENTINEL_IDS.has(workspaceId)) {
    const manifestPath = join(workspacesRoot, workspaceId, 'workspace.json');
    if (!existsSync(manifestPath)) {
      return join(appWorkspacesRoot, workspaceId);
    }
  }
  return join(workspacesRoot, workspaceId);
}

/**
 * The approval rules a daemon-owned Claude terminal session evaluates its
 * tool calls with (CAN-9905), read from the same stores that serve
 * `core.approval.*`. A tier that cannot be read keeps only its deny rules and
 * forces a prompt, as Electron main's approval service does.
 */
export interface DaemonClaudeTerminalRuleSource {
  /**
   * Undefined `workspaceId`: an indirect scope whose policy binding is no
   * longer valid. Only the global deny rules apply, and every call prompts.
   */
  read(workspaceId: string | undefined): Promise<{
    readonly project: readonly ApprovalRule[];
    readonly global: readonly ApprovalRule[];
    readonly forcePrompt: boolean;
  }>;
  add(
    scope: 'project' | 'global',
    workspaceId: string,
    rule: ApprovalRule,
  ): Promise<void>;
  /**
   * What binds a standalone or code review chat to its policy workspace:
   * the cowork migration map and workspace manifests, and main's code review
   * registry (read-only).
   */
  readonly indirectPolicy: ClaudeTerminalIndirectPolicyFacts;
}

/**
 * Composes the daemon's `core.approval.*` rules and default-mode module over
 * the canonical data root.
 */
export function createDaemonApprovalRulesModule(
  options: DaemonApprovalRulesOptions,
): RuntimeModule {
  return createDaemonApprovalRulesRuntime(options).module;
}

/** The `core.approval.*` module and the rule source its stores back. */
export function createDaemonApprovalRulesRuntime(
  options: DaemonApprovalRulesOptions,
): {
  readonly module: RuntimeModule;
  readonly claudeTerminalRules: DaemonClaudeTerminalRuleSource;
} {
  const { dataRoot } = options;
  const revisions = options.revisions ?? createApprovalRuleRevisions();
  const io = createNodeApprovalsFileIo({
    dataRoot,
    syncDirectory: options.syncDirectory,
    platform: options.platform ?? null,
  });
  const manifests = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();

  const workspaceStore = createWorkspaceApprovalsStore({
    workspaceRootDir: (workspaceId) =>
      workspaceRootDirFor(dataRoot, workspaceId),
    io,
    revisions,
    guardStorage: async (workspaceId, targets) => {
      if (!isCustomBotProject(workspaceId)) return;
      const botDir = join(dataRoot, 'app-workspaces', workspaceId);
      await assertPathLinkFreeInside(dirname(botDir), botDir);
      for (const target of targets) {
        await assertPathLinkFreeInside(botDir, target);
      }
    },
    logError: (message, error) => {
      process.stderr.write(
        `${JSON.stringify({
          level: 'warn',
          message,
          error: error instanceof Error ? error.message : String(error),
        })}\n`,
      );
    },
  });

  async function referenceRepoRoot(configured: string): Promise<string> {
    if (!options.repoRoot) return configured;
    try {
      const resolved = await options.repoRoot(configured);
      return resolved.length > 0 ? resolved : configured;
    } catch {
      return configured;
    }
  }

  const manifestReader = createWorkspaceApprovalsManifestReader({
    resolveRepoRoot: async (workspaceId) => {
      const read = await manifests.read(workspaceId);
      if (read.authority === 'absent') return undefined;
      // Its repository, and so its committed rules, are unknown.
      if (read.authority !== 'ok')
        throw new Error('The workspace manifest could not be read.');
      const doc = read.document;
      if (
        doc.type === 'single-repo' &&
        typeof doc.repoPath === 'string' &&
        doc.repoPath.length > 0
      ) {
        return referenceRepoRoot(doc.repoPath);
      }
      if (
        doc.type === 'multi-repo' &&
        typeof doc.sourceRepoPath === 'string' &&
        doc.sourceRepoPath.length > 0
      ) {
        return referenceRepoRoot(doc.sourceRepoPath);
      }
      return undefined;
    },
    canopyJson: options.canopyJson,
    revisions,
  });

  const preferencesStore = createPreferencesApprovalsStore({
    dataRoot,
    io,
    revisions,
    ...(options.preferencesWritePath && {
      writePath: options.preferencesWritePath,
    }),
    logError: (message, error) => {
      process.stderr.write(
        `${JSON.stringify({
          level: 'warn',
          message,
          error: error instanceof Error ? error.message : String(error),
        })}\n`,
      );
    },
  });

  options.bindRuleTiers?.(async (workspaceId) => {
    const read = (): Promise<
      [
        Awaited<ReturnType<typeof workspaceStore.readWorkspaceApprovalsResult>>,
        WorkspaceApprovalsManifest,
        Awaited<ReturnType<typeof preferencesStore.readApprovalPreferences>>,
      ]
    > =>
      Promise.all([
        workspaceStore.readWorkspaceApprovalsResult(workspaceId),
        manifestReader.readWorkspaceApprovalsManifest(workspaceId),
        preferencesStore.readApprovalPreferences(),
      ]);
    // As main: a save that started or ended during the reads may have added a
    // deny they missed, so they are made again.
    const saves = (): number =>
      revisions.getWorkspaceApprovalRulesSaveGeneration(workspaceId) +
      revisions.getGlobalApprovalRulesSaveGeneration();
    let before = saves();
    let tiers = await read();
    while (saves() !== before) {
      before = saves();
      tiers = await read();
    }
    const [project, manifest, preferences] = tiers;
    return {
      // As `core.approval.rules.list`: a committed manifest may only deny.
      project: [
        ...project.file.rules,
        ...manifest.rules.filter((rule) => rule.behavior === 'deny'),
      ],
      global: preferences.globalApprovalRules,
      unreadable:
        SENTINEL_CHAT_PROJECT_IDS.has(workspaceId) ||
        project.status === 'unreadable' ||
        manifest.status === 'unreadable' ||
        preferences.authority === 'unreadable',
    };
  });

  async function isCoworkWorkspace(workspaceId: string): Promise<boolean> {
    const read = await manifests.read(workspaceId);
    return read.authority === 'ok' && read.document.type === 'cowork';
  }

  async function resolveCoworkMigrationWorkspaceId(
    legacyId: string,
  ): Promise<string | undefined> {
    try {
      const raw = await readFile(
        join(dataRoot, 'cowork-migration.json'),
        'utf8',
      );
      const parsed: unknown = JSON.parse(raw);
      if (
        isRecord(parsed) &&
        parsed.version === 1 &&
        isRecord(parsed.idMap) &&
        typeof parsed.idMap[legacyId] === 'string'
      ) {
        const mapped = parsed.idMap[legacyId];
        if (await isCoworkWorkspace(mapped)) return mapped;
      }
    } catch {
      // Absent or unreadable map falls through to direct check.
    }
    return (await isCoworkWorkspace(legacyId)) ? legacyId : undefined;
  }

  const claudeTerminalRules: DaemonClaudeTerminalRuleSource = {
    async read(workspaceId) {
      if (workspaceId === undefined) {
        const preferences = await preferencesStore.readApprovalPreferences();
        return {
          project: [],
          global: preferences.globalApprovalRules.filter(
            (rule) => rule.behavior === 'deny',
          ),
          forcePrompt: true,
        };
      }
      const [fileResult, manifest, preferences] = await Promise.all([
        workspaceStore.readWorkspaceApprovalsResult(workspaceId),
        manifestReader.readWorkspaceApprovalsManifest(workspaceId),
        preferencesStore.readApprovalPreferences(),
      ]);
      const projectUnreadable = fileResult.status === 'unreadable';
      const globalUnreadable = preferences.authority === 'unreadable';
      const denies = (rules: readonly ApprovalRule[]): ApprovalRule[] =>
        rules.filter((rule) => rule.behavior === 'deny');
      return {
        project: [
          ...(projectUnreadable
            ? denies(fileResult.file.rules)
            : fileResult.file.rules),
          ...denies(manifest.rules),
        ],
        global: globalUnreadable
          ? denies(preferences.globalApprovalRules)
          : preferences.globalApprovalRules,
        // A canopy.json that is there but refused may hide a committed deny, so
        // no stored allow counts beside it (CAN-10760). A missing one hides none.
        forcePrompt:
          projectUnreadable ||
          globalUnreadable ||
          manifest.status === 'unreadable',
      };
    },
    async add(scope, workspaceId, rule) {
      if (scope === 'project') {
        await workspaceStore.addWorkspaceApprovalRule(workspaceId, rule);
        return;
      }
      await preferencesStore.updateGlobalApprovalRules((existing) =>
        addApprovalRuleOnce([...existing], rule),
      );
    },
    indirectPolicy: {
      coworkWorkspaceId: resolveCoworkMigrationWorkspaceId,
      codeReviewTarget: (scopeKey) =>
        Promise.resolve().then(() => {
          const scope = readDaemonCodeReviewScope(
            dataRoot,
            scopeKey,
            readNodeW5FileSync,
          );
          return scope.served && scope.live
            ? { projectId: scope.projectId, worktreeId: scope.worktreeId }
            : undefined;
        }),
    },
  };

  // Live daemon-hosted agent sessions are composed in the follow-up agent-host
  // / pending-approvals slice (CAN-6995 / ag-approval-pending); until then
  // `onModeSet` is omitted here because no daemon-hosted session exists yet.
  const module = createCoreApprovalRulesModule({
    workspaceStore,
    manifestReader,
    preferencesStore,
    revisions,
    isCoworkWorkspace,
    resolveSentinelProjectId: async (projectId, worktreeId) => {
      if (projectId === STANDALONE_CHAT_PROJECT_ID && worktreeId) {
        return resolveCoworkMigrationWorkspaceId(worktreeId);
      }
      return undefined;
    },
  });
  return { module, claudeTerminalRules };
}
