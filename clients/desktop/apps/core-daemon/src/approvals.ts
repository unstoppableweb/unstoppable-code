import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CanopyDispatcher, RuntimeModule } from '@canopy/core-runtime';
import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import {
  type ApprovalRepoRoot,
  type ApprovalRuleRevisions,
  type WorkspaceApprovalsManifest,
  SENTINEL_CHAT_PROJECT_IDS,
  addApprovalRuleOnce,
  createApprovalRuleRevisions,
  createNodeApprovalsFileIo,
  createWorkspaceApprovalsManifestReader,
  createWorkspaceApprovalsStore,
  lessPermissiveApprovalMode,
  resolveApprovalMode,
} from '@canopy/core-runtime/node/agent/approvals';
import {
  createCoreApprovalRulesModule,
  createPreferencesApprovalsStore,
  type PreferencesApprovalsWritePath,
} from '@canopy/core-runtime/node/agent/approvals/daemon';
import type { ApprovalStorageLocations } from '@canopy/core-runtime/node/agent/approvals/protected-paths';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import type { ClaudeTerminalIndirectPolicyFacts } from '@canopy/protocol/canopy-core';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  CORE_APPROVAL_GRANTS,
  CoreApprovalResolvedDefaultResultSchema,
  type CanopyCallerDescriptor,
  type CoreApprovalResolvedDefaultResult,
} from '@canopy/protocol/canopy-core';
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
import { workspaceManifestType } from './workspace-manifest-type';

export type DaemonApprovalRuleSource =
  | 'project_rules'
  | 'committed_rules'
  | 'preferences'
  | 'other_workspace';

export interface DaemonApprovalRuleTiers {
  readonly project: readonly ApprovalRule[];
  readonly global: readonly ApprovalRule[];
  readonly unreadable: readonly DaemonApprovalRuleSource[];
}

export const allRulesAllow = (
  chat: readonly Pick<ApprovalRule, 'behavior'>[],
  { project, global, unreadable }: DaemonApprovalRuleTiers,
): boolean =>
  unreadable.length === 0 &&
  [...chat, ...project, ...global].every(
    ({ behavior }) => behavior === 'allow',
  );

export type DaemonApprovalRuleTiersReader = (
  workspaceId: string,
) => Promise<DaemonApprovalRuleTiers>;

export type DaemonStepWorkspaceState =
  | 'ok'
  | 'absent'
  | 'unreadable'
  | 'no_repository';

export interface DaemonStepApprovalRules extends DaemonApprovalRuleTiers {
  readonly stepMode: ApprovalMode;
  readonly modeBeforeFirstSave?: ApprovalMode;
  readonly workspace: DaemonStepWorkspaceState;
  readonly preferencesSaved: boolean;
  readonly globalRuleSkipped: boolean;
  readonly repositoryRuleSkipped: boolean;
  readonly repoRoot?: ApprovalRepoRoot;
}

export type DaemonStepApprovalRulesReader = (
  workspaceId: string,
) => Promise<DaemonStepApprovalRules>;

export interface DaemonApprovalRulesOptions {
  readonly dataRoot: string;
  readonly canopyJson: Pick<CanopyJsonSourcePort, 'candidates' | 'read'>;
  readonly repoRoot?: (configuredPath: string) => Promise<string>;
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  readonly platform?: string | null;
  readonly revisions?: ApprovalRuleRevisions;
  readonly preferencesWritePath?: PreferencesApprovalsWritePath;
  readonly bindRuleTiers?: (read: DaemonStepApprovalRulesReader) => void;
  readonly readManifestFile?: typeof readNodeW5File;
}

interface StepWorkspace {
  readonly state: DaemonStepWorkspaceState;
  readonly configured?: string;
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

function errorLabel(error: unknown): string {
  if (!isRecord(error)) return 'unknown';
  if (typeof error.code === 'string') return error.code;
  return typeof error.name === 'string' ? error.name : 'unknown';
}

function logApprovalFileError(message: string, error: unknown): void {
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', message, error: errorLabel(error) })}\n`,
  );
}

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

export function approvalStorageLocations(
  dataRoot: string,
  workspaceId: string,
): ApprovalStorageLocations {
  return {
    dataRoot,
    approvalsFile: join(
      workspaceRootDirFor(dataRoot, workspaceId),
      'approvals.json',
    ),
    workspaceDir: join(dataRoot, 'workspaces', workspaceId),
  };
}

export interface DaemonClaudeTerminalRuleSource {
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
  readonly indirectPolicy: ClaudeTerminalIndirectPolicyFacts;
}

export async function readDaemonApprovalDefault(
  dispatcher: Pick<CanopyDispatcher, 'query'>,
  caller: CanopyCallerDescriptor,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
): Promise<CoreApprovalResolvedDefaultResult['mode']> {
  const { mode } = CoreApprovalResolvedDefaultResultSchema.parse(
    await dispatcher.query(
      'core.approval.defaultMode.resolve',
      { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
      { caller: { ...caller, grants: [CORE_APPROVAL_GRANTS.read] } },
    ),
  );
  return mode;
}

export function createDaemonApprovalRulesModule(
  options: DaemonApprovalRulesOptions,
): RuntimeModule {
  return createDaemonApprovalRulesRuntime(options).module;
}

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
    store: { read: options.readManifestFile ?? readNodeW5File },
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
    logError: logApprovalFileError,
  });

  async function referenceRepoRoot(
    configured: string,
  ): Promise<ApprovalRepoRoot> {
    const unconfirmed = { path: configured, configured, confirmed: false };
    if (!options.repoRoot) return unconfirmed;
    try {
      const resolved = await options.repoRoot(configured);
      return {
        path: resolved.length > 0 ? resolved : configured,
        configured,
        confirmed: true,
      };
    } catch {
      return unconfirmed;
    }
  }

  async function readStepWorkspace(
    workspaceId: string,
  ): Promise<StepWorkspace> {
    try {
      const read = await manifests.read(workspaceId);
      if (read.authority !== 'ok') return { state: read.authority };
      const { type: savedType, repoPath, sourceRepoPath } = read.document;
      const type = workspaceManifestType(read.document);
      if (type === 'cowork') return { state: 'ok' };
      if (type !== 'single-repo' && type !== 'multi-repo')
        return { state: 'unreadable' };
      if (type === 'multi-repo' && sourceRepoPath === undefined)
        return { state: savedType === type ? 'ok' : 'unreadable' };
      const configured = type === 'single-repo' ? repoPath : sourceRepoPath;
      return typeof configured === 'string' && isAbsolute(configured)
        ? { state: 'ok', configured }
        : { state: 'no_repository' };
    } catch {
      return { state: 'unreadable' };
    }
  }

  const manifestReader = createWorkspaceApprovalsManifestReader({
    resolveRepoRoot: async (workspaceId) => {
      const read = await manifests.read(workspaceId);
      if (read.authority === 'absent') return undefined;
      if (read.authority !== 'ok')
        throw new Error('The workspace manifest could not be read.');
      const doc = read.document;
      const type = workspaceManifestType(doc);
      if (
        type === 'single-repo' &&
        typeof doc.repoPath === 'string' &&
        doc.repoPath.length > 0
      ) {
        return referenceRepoRoot(doc.repoPath);
      }
      if (
        type === 'multi-repo' &&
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
    logError: logApprovalFileError,
  });

  options.bindRuleTiers?.(async (workspaceId) => {
    const read = (): Promise<
      [
        Awaited<ReturnType<typeof workspaceStore.readWorkspaceApprovalsResult>>,
        WorkspaceApprovalsManifest,
        Awaited<ReturnType<typeof preferencesStore.readApprovalPreferences>>,
        StepWorkspace,
      ]
    > =>
      Promise.all([
        workspaceStore.readWorkspaceApprovalsResult(workspaceId),
        manifestReader.readWorkspaceApprovalsManifest(workspaceId),
        preferencesStore.readApprovalPreferences(),
        readStepWorkspace(workspaceId),
      ]);
    const saves = (): number =>
      revisions.getWorkspaceApprovalRulesSaveGeneration(workspaceId) +
      revisions.getGlobalApprovalRulesSaveGeneration();
    let before = saves();
    let tiers = await read();
    while (saves() !== before) {
      before = saves();
      tiers = await read();
    }
    const [project, manifest, preferences, workspace] = tiers;
    const changedWhileRead =
      workspace.state === 'ok' &&
      workspace.configured !== manifest.repoRoot?.configured;
    const unreadable: DaemonApprovalRuleSource[] = [];
    if (project.status === 'unreadable') unreadable.push('project_rules');
    if (manifest.status === 'unreadable') unreadable.push('committed_rules');
    if (preferences.authority === 'unreadable') unreadable.push('preferences');
    if (SENTINEL_CHAT_PROJECT_IDS.has(workspaceId))
      unreadable.push('other_workspace');
    const mode = lessPermissiveApprovalMode(
      'auto',
      resolveApprovalMode({
        workspaceDefault: project.file.defaultMode,
        canopyJsonDefault: manifest.defaultMode,
        surface: 'worktree',
        defaults: preferences.approvalDefaults,
      }),
    );
    return {
      stepMode: preferences.authority === 'ok' ? mode : 'ask',
      ...(preferences.authority === 'absent' && { modeBeforeFirstSave: mode }),
      workspace: changedWhileRead ? 'unreadable' : workspace.state,
      preferencesSaved: preferences.authority !== 'absent',
      globalRuleSkipped: preferences.rulesSkipped === true,
      repositoryRuleSkipped: manifest.rulesSkipped === true,
      ...(manifest.repoRoot && { repoRoot: manifest.repoRoot }),
      project: [
        ...project.file.rules,
        ...manifest.rules.filter((rule) => rule.behavior === 'deny'),
      ],
      global: preferences.globalApprovalRules,
      unreadable,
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
    } catch {}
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
      const projectUnreadable =
        fileResult.status === 'unreadable' || manifest.status === 'unreadable';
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
        forcePrompt: projectUnreadable || globalUnreadable,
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
