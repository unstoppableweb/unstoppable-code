import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  CoreScriptActionsEventsItem,
  CoreScriptSourceLayer,
} from '@canopy/protocol/canopy-core';
import { SINGLE_REPO_USAGE_REPO_ID } from '@canopy/protocol/github-pr-state';
import {
  type ScriptAction,
  type ScriptActionsContext,
} from '@canopy/protocol/script-actions';
import { SCRIPT_ACTION_RESERVED_SHORTCUTS } from '@canopy/protocol/script-actions/reserved-shortcuts';
import {
  isLifecycleScriptName,
  type ScriptDefinition,
} from '@canopy/protocol/scripts';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { validateId } from '../identifiers';
import { withContainedFile } from '../path-safety';
import type {
  CanopyJsonScriptsView,
  CanopyJsonSourcePort,
} from '../script/canopy-json-port';
import {
  collectProjectScriptLayers,
  collectWorkspaceRepoScriptLayers,
  collectWorkspaceRootScriptLayers,
  resolveProjectScriptMap,
  resolveWorkspaceRepoScriptMap,
  resolveWorkspaceRootScriptMap,
  type ConductorScripts,
  type ConductorScriptsReader,
  type ResolvedScriptMap,
  type ScriptConfigFile,
  type ScriptSourceMap,
} from '../script/definitions';
import { normalizeLegacyScriptFields } from '../script/legacy-script-fields';
import type { TerminalShells } from '../terminal/shells';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { worktreeCheckoutNameOfRow } from '../w5/worktree-storage-keys';
import {
  memberFolderExists,
  presentMemberCheckoutDirName,
  readRecordedCheckouts,
} from '../workspace/member-checkouts';
import {
  readWorktreeList,
  type WorkspaceWorktreeReadRowWithIdentity,
} from '../workspace/read-formats';
import { worktreeCheckoutRootOfManifest } from '../workspace/worktree-checkout-location';
import {
  ScriptActionsError,
  ScriptActionsService,
  type ScriptActionCheckout,
  type ScriptActionsConfinedAtomicWrite,
  type ScriptActionsServicePorts,
  type ScriptTerminalShell,
} from './service';

export interface ScriptActionsFocusShortcutPreference {
  readonly enabled: boolean;
  readonly accelerator: string;
}

export interface DaemonScriptActionsHostOptions {
  /** Canonical data root holding `workspaces/<id>/script-actions.json` and `script-aliases.json`. */
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly canopyJson: CanopyJsonSourcePort;
  /**
   * Parses confined, bounded `canopy.json` bytes read by the host without
   * path-based `readFile` (so symlinks, FIFOs, and oversized files are rejected
   * on the opened file handle first).
   */
  readonly parseCanopyJson?: (
    raw: string,
    filePath: string,
  ) => CanopyJsonScriptsView;
  readonly shells: Pick<TerminalShells, 'prewarm' | 'defaultShellBasename'>;
  readonly readFocusShortcut: () => Promise<ScriptActionsFocusShortcutPreference>;
  readonly home?: () => string;
  readonly flushDirectory?: (directory: string) => Promise<void>;
  /** Optional native handle-relative atomic writer under `dataRoot`. */
  readonly confinedWriteAtomic?: ScriptActionsConfinedAtomicWrite;
  /** Optional diagnostic warning sink (called at most once on fallback write). */
  readonly warn?: (message: string) => void;
  readonly detectRepository: ScriptActionsServicePorts['detectRepository'];
  readonly detectAliases: ScriptActionsServicePorts['detectAliases'];
  readonly watch?: boolean;
}

export interface DaemonScriptActionsEventHub {
  emit(event: CoreScriptActionsEventsItem): void;
  subscribe(listener: (event: CoreScriptActionsEventsItem) => void): () => void;
}

export interface DaemonScriptActionsHost {
  readonly service: ScriptActionsService;
  readonly events: DaemonScriptActionsEventHub;
}

interface ParsedRepo {
  readonly id: string;
  readonly name: string;
  readonly repoPath: string;
  readonly scripts: ScriptSourceMap | undefined;
}

interface ParsedWorkspaceManifest {
  readonly type: 'single-repo' | 'multi-repo' | 'cowork';
  readonly checkoutRoot: string;
  readonly repoPath: string | undefined;
  readonly sourceRepoPath: string | undefined;
  readonly scripts: ScriptSourceMap | undefined;
  readonly repos: readonly ParsedRepo[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function titleCaseIdentifier(identifier: string): string {
  return identifier
    .split(/[-_\s]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ');
}

function getScriptDisplayName(scriptName: string): string {
  if (scriptName === 'setup') return 'Setup';
  if (scriptName === 'launch') return 'Launch';
  if (scriptName === 'teardown') return 'Teardown';
  return titleCaseIdentifier(scriptName);
}

function parseRepo(value: unknown): ParsedRepo | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.repoPath !== 'string'
  )
    return null;
  return {
    id: value.id,
    name: value.name,
    repoPath: value.repoPath,
    scripts: normalizeLegacyScriptFields(value),
  };
}

function parseManifest(document: unknown): ParsedWorkspaceManifest | null {
  if (!isRecord(document)) return null;
  const type =
    document.type === 'single-repo' ||
    document.type === 'multi-repo' ||
    document.type === 'cowork'
      ? document.type
      : 'multi-repo';
  const repos = Array.isArray(document.repos)
    ? document.repos
        .map(parseRepo)
        .filter((repo): repo is ParsedRepo => repo !== null)
    : [];
  return {
    type,
    checkoutRoot: worktreeCheckoutRootOfManifest(document),
    repoPath:
      typeof document.repoPath === 'string' ? document.repoPath : undefined,
    sourceRepoPath:
      typeof document.sourceRepoPath === 'string'
        ? document.sourceRepoPath
        : undefined,
    scripts: normalizeLegacyScriptFields(document),
    repos,
  };
}

function parseTerminalShell(rawBasename: string): ScriptTerminalShell {
  const shell = rawBasename.replace(/\.exe$/i, '').toLowerCase();
  if (
    shell === 'sh' ||
    shell === 'bash' ||
    shell === 'zsh' ||
    shell === 'fish' ||
    shell === 'cmd'
  )
    return shell;
  if (shell === 'powershell' || shell === 'pwsh') return 'powershell';
  throw new ScriptActionsError(
    'unsupported',
    'Terminal shell is not supported for detected scripts.',
  );
}

function createEventHub(): DaemonScriptActionsEventHub {
  const listeners = new Set<(event: CoreScriptActionsEventsItem) => void>();
  return {
    emit(event): void {
      for (const listener of Array.from(listeners)) {
        try {
          listener(event);
        } catch {
          // One failing subscriber must never block sibling subscribers.
        }
      }
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function buildTrackedAction(input: {
  scriptKey: string;
  scriptName: string;
  label: string;
  definition: ScriptDefinition;
  target: 'project' | 'workspace-root' | 'workspace-repo';
  repoId: string | null;
  repoName: string | null;
  active: CoreScriptSourceLayer | undefined;
}): ScriptAction {
  const local = input.active?.sourceKey.includes('local') === true;
  const descriptor: Record<string, unknown> = {
    scriptKey: input.scriptKey,
    scriptName: input.scriptName,
    label: input.label,
    command: input.definition.command,
    lifecycle: isLifecycleScriptName(input.scriptName)
      ? input.scriptName
      : 'custom',
    target: input.target,
    ...(input.target === 'workspace-repo' && input.repoId !== null
      ? { repoId: input.repoId, repoName: input.repoName ?? undefined }
      : {}),
    ...(input.definition.devServerPattern !== undefined
      ? { devServerPattern: input.definition.devServerPattern }
      : {}),
    ...(input.definition.shell !== undefined
      ? { shell: input.definition.shell }
      : {}),
    ...(input.definition.interactive === true ? { interactive: true } : {}),
  };
  return {
    id: input.scriptKey,
    kind: 'tracked',
    name: input.label,
    command: input.definition.command,
    multiline: /[\r\n]/.test(input.definition.command),
    repoId: input.repoId,
    repoName: input.repoName,
    packagePath: null,
    target: input.repoId
      ? { kind: 'repository', repoId: input.repoId }
      : { kind: 'workspace-root' },
    source: {
      kind: local ? 'local' : 'canopy',
      file: input.active?.sourceKey.split(':').pop() ?? 'configuration',
      entry: input.scriptName,
      line: null,
    },
    revision: createHash('sha256')
      .update(JSON.stringify([descriptor, input.active]))
      .digest('hex'),
    status: 'approved',
    shortcut: null,
    pinned: false,
  };
}

/**
 * Composes `ScriptActionsService` over core-daemon's canonical data root, W5
 * workspace/worktree readers, `canopy.json` source port, `TerminalShells`, and
 * focus-shortcut preferences.
 */
export function createDaemonScriptActionsHost(
  options: DaemonScriptActionsHostOptions,
): DaemonScriptActionsHost {
  const { dataRoot, canopyJson } = options;
  const events = createEventHub();
  const manifests = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();

  async function readManifestOrThrow(
    projectId: string,
  ): Promise<ParsedWorkspaceManifest> {
    const read = await manifests.read(projectId);
    if (read.authority === 'unreadable') {
      throw new ScriptActionsError(
        'storage_error',
        'Workspace settings could not be read.',
      );
    }
    const parsed =
      read.authority === 'ok' ? parseManifest(read.document) : null;
    if (!parsed || parsed.type === 'cowork') {
      throw new ScriptActionsError(
        'invalid_target',
        'Select an available code workspace.',
      );
    }
    return parsed;
  }

  async function readWorktreeRowOrThrow(
    projectId: string,
    worktreeId: string,
  ): Promise<WorkspaceWorktreeReadRowWithIdentity> {
    const file = join(dataRoot, 'workspaces', projectId, 'worktrees.json');
    const raw = await readNodeW5File(file);
    const listed = readWorktreeList(raw, projectId);
    if (listed.authority === 'unreadable') {
      throw new ScriptActionsError(
        'storage_error',
        'Workspace worktrees could not be read.',
      );
    }
    if (listed.authority !== 'ok') {
      throw new ScriptActionsError(
        'invalid_target',
        'Worktree does not belong to this workspace.',
      );
    }
    const row = listed.worktrees.find(
      (candidate) => candidate.uuid === worktreeId,
    );
    if (!row) {
      throw new ScriptActionsError(
        'invalid_target',
        'Worktree does not belong to this workspace.',
      );
    }
    return row;
  }

  function validateManifestRepos(config: ParsedWorkspaceManifest): void {
    if (config.repos.length > 31) {
      throw new ScriptActionsError(
        'invalid_target',
        'Workspace exceeds the repository scan limit.',
      );
    }
    for (const repo of config.repos) validateId(repo.id, 'repoId');
    if (
      new Set(config.repos.map((repo) => repo.id)).size !== config.repos.length
    ) {
      throw new ScriptActionsError(
        'invalid_target',
        'Workspace repository identities are conflicting.',
      );
    }
  }

  function resolveWorktreeDir(
    projectId: string,
    config: ParsedWorkspaceManifest,
    row: WorkspaceWorktreeReadRowWithIdentity,
  ): string {
    const checkoutName = worktreeCheckoutNameOfRow(row);
    validateId(checkoutName, 'worktree checkout name');
    return join(
      dataRoot,
      'workspaces',
      projectId,
      config.checkoutRoot,
      checkoutName,
    );
  }

  async function resolveMemberRoots(
    worktreeDir: string,
    config: ParsedWorkspaceManifest,
    row: WorkspaceWorktreeReadRowWithIdentity,
  ): Promise<Map<string, string>> {
    const recorded = readRecordedCheckouts(row.creation);
    const reposRoot = join(worktreeDir, 'repos');
    const exists = memberFolderExists(() => reposRoot);
    const roots = new Map<string, string>();
    for (const repo of config.repos) {
      const dirName = await presentMemberCheckoutDirName(
        config.repos,
        repo.id,
        recorded,
        exists,
      );
      validateId(dirName, 'repoId');
      roots.set(repo.id, join(reposRoot, dirName));
    }
    return roots;
  }

  async function resolveCheckouts(
    context: ScriptActionsContext,
  ): Promise<ScriptActionCheckout[]> {
    validateId(context.projectId, 'projectId');
    validateId(context.worktreeId, 'worktreeId');
    const config = await readManifestOrThrow(context.projectId);
    const row = await readWorktreeRowOrThrow(
      context.projectId,
      context.worktreeId,
    );
    validateManifestRepos(config);
    await options.shells.prewarm();
    const worktreeDir = resolveWorktreeDir(context.projectId, config, row);
    if (config.type === 'single-repo') {
      return [
        {
          repoId: SINGLE_REPO_USAGE_REPO_ID,
          repoName: context.projectId,
          checkoutId: SINGLE_REPO_USAGE_REPO_ID,
          root: worktreeDir,
        },
      ];
    }
    const memberRoots = await resolveMemberRoots(worktreeDir, config, row);
    const members = new Map<string, ParsedRepo[]>();
    for (const repo of config.repos) {
      const root =
        memberRoots.get(repo.id) ?? join(worktreeDir, 'repos', repo.id);
      members.set(root, [...(members.get(root) ?? []), repo]);
    }
    const checkouts: ScriptActionCheckout[] = [];
    for (const [root, group] of members) {
      const checkoutId = basename(root);
      const holder =
        group.find((member) => member.id === checkoutId) ?? group[0];
      if (!holder) continue;
      checkouts.push({
        repoId: holder.id,
        repoName: holder.name,
        checkoutId,
        root,
      });
    }
    if (config.sourceRepoPath) {
      checkouts.unshift({
        repoId: WORKSPACE_ROOT_REPO_ID,
        repoName: context.projectId,
        checkoutId: WORKSPACE_ROOT_REPO_ID,
        root: worktreeDir,
      });
    }
    return checkouts;
  }

  async function resolveRepositorySources(
    projectId: string,
  ): Promise<ScriptActionCheckout[]> {
    validateId(projectId, 'projectId');
    const config = await readManifestOrThrow(projectId);
    validateManifestRepos(config);
    await options.shells.prewarm();
    if (config.type === 'single-repo' && config.repoPath) {
      return [
        {
          repoId: SINGLE_REPO_USAGE_REPO_ID,
          repoName: projectId,
          checkoutId: SINGLE_REPO_USAGE_REPO_ID,
          root: config.repoPath,
        },
      ];
    }
    const repos: ScriptActionCheckout[] = config.repos.map((repo) => ({
      repoId: repo.id,
      repoName: repo.name,
      checkoutId: repo.id,
      root: repo.repoPath,
    }));
    if (config.sourceRepoPath) {
      repos.unshift({
        repoId: WORKSPACE_ROOT_REPO_ID,
        repoName: projectId,
        checkoutId: WORKSPACE_ROOT_REPO_ID,
        root: config.sourceRepoPath,
      });
    }
    return repos;
  }

  const MAX_TRACKED_CONFIG_BYTES = 2 * 1024 * 1024;

  /**
   * Anchors managed tracked-config reads (`canopy.json`, `conductor.json`) to
   * `dataRoot` via `withContainedFile`: walks every path component from
   * `dataRoot` down to the file refusing any symbolic link or junction along
   * the worktree or `repos/` hierarchy, opens nonblockingly without following
   * links, verifies the held handle is a bounded regular file, and confirms
   * inode identity before reading.
   */
  async function readConfinedRegularFile(
    dirPath: string,
    fileName: string,
  ): Promise<{ readonly path: string; readonly raw: string } | null> {
    const candidate = join(dirPath, fileName);
    try {
      const raw = await withContainedFile(
        dataRoot,
        candidate,
        async (handle) => {
          const info = await handle.stat();
          if (!info.isFile() || info.size > MAX_TRACKED_CONFIG_BYTES) {
            throw new Error('Tracked config exceeds bounds.');
          }
          const buffer = Buffer.alloc(info.size + 1);
          let length = 0;
          while (length < buffer.length) {
            const { bytesRead } = await handle.read(
              buffer,
              length,
              buffer.length - length,
              null,
            );
            if (!bytesRead) break;
            length += bytesRead;
          }
          if (length > info.size || length > MAX_TRACKED_CONFIG_BYTES) {
            throw new Error('Tracked config grew beyond bounds.');
          }
          return new TextDecoder('utf-8', { fatal: true }).decode(
            buffer.subarray(0, length),
          );
        },
      );
      return { path: candidate, raw };
    } catch {
      return null;
    }
  }

  function confinedConductorReader(dirPath: string): ConductorScriptsReader {
    return async (): Promise<ConductorScripts | null> => {
      const read = await readConfinedRegularFile(dirPath, 'conductor.json');
      if (!read) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(read.raw);
      } catch {
        return null;
      }
      if (!isRecord(parsed) || !isRecord(parsed.scripts)) return null;
      const nonEmpty = (v: unknown): string | undefined =>
        typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
      const scripts: ConductorScripts = {};
      const setup = nonEmpty(parsed.scripts.setup);
      const launch = nonEmpty(parsed.scripts.run);
      const teardown = nonEmpty(parsed.scripts.archive);
      if (setup) scripts.setup = setup;
      if (launch) scripts.launch = launch;
      if (teardown) scripts.teardown = teardown;
      return setup || launch || teardown ? scripts : null;
    };
  }

  async function readConfinedCanopyCandidate(
    dirPath: string,
    fileName: string,
  ): Promise<CanopyJsonScriptsView | null> {
    const read = await readConfinedRegularFile(dirPath, fileName);
    if (!read) return null;
    if (options.parseCanopyJson) {
      try {
        return options.parseCanopyJson(read.raw, read.path);
      } catch {
        return null;
      }
    }
    try {
      const candidate = await canopyJson.readCandidate(read.path);
      return candidate.kind === 'present' ? candidate.file : null;
    } catch {
      return null;
    }
  }

  async function readCanopyJson(
    dirPath: string,
  ): Promise<CanopyJsonScriptsView | null> {
    for (const candidatePath of canopyJson.candidates(dirPath)) {
      const file = await readConfinedCanopyCandidate(
        dirPath,
        basename(candidatePath),
      );
      if (file) return file;
    }
    return null;
  }

  async function readConfigFiles(
    dirPath: string,
    scriptsFor: (file: CanopyJsonScriptsView) => ScriptSourceMap | undefined,
  ): Promise<ScriptConfigFile[]> {
    const files: ScriptConfigFile[] = [];
    for (const candidatePath of canopyJson.candidates(dirPath)) {
      const fileName = basename(candidatePath);
      const file = await readConfinedCanopyCandidate(dirPath, fileName);
      files.push({
        fileName,
        present: file !== null,
        scripts: file !== null ? scriptsFor(file) : undefined,
      });
    }
    return files;
  }

  async function tracked(
    context: ScriptActionsContext,
  ): Promise<ScriptAction[]> {
    let config: ParsedWorkspaceManifest;
    let row: WorkspaceWorktreeReadRowWithIdentity;
    try {
      config = await readManifestOrThrow(context.projectId);
      row = await readWorktreeRowOrThrow(context.projectId, context.worktreeId);
    } catch {
      return [];
    }
    const worktreeDir = resolveWorktreeDir(context.projectId, config, row);
    const result: ScriptAction[] = [];

    if (config.type === 'single-repo') {
      const repoManifest = await readCanopyJson(worktreeDir).catch(() => null);
      const resolved = await resolveProjectScriptMap({
        repoScripts: repoManifest?.scripts,
        localScripts: config.scripts,
        readConductor: confinedConductorReader(worktreeDir),
      }).catch((): ResolvedScriptMap => ({}));
      const repoConfigFiles = await readConfigFiles(
        worktreeDir,
        (file) => file.scripts,
      );
      for (const [scriptName, field] of Object.entries(resolved)) {
        if (!field.definition?.command) continue;
        const layers = await collectProjectScriptLayers({
          scriptName,
          localScripts: config.scripts,
          repoConfigFiles,
          readConductor: confinedConductorReader(worktreeDir),
        }).catch((): CoreScriptSourceLayer[] => []);
        const active = layers.find((layer) => layer.status === 'active');
        result.push(
          buildTrackedAction({
            scriptKey: `project:${scriptName}`,
            scriptName,
            label: getScriptDisplayName(scriptName),
            definition: field.definition,
            target: 'project',
            repoId: SINGLE_REPO_USAGE_REPO_ID,
            repoName: null,
            active,
          }),
        );
      }
      return result;
    }

    // Multi-repo workspace root: match desktop `scripts-service.ts` by always
    // reading the selected worktree root (never falling back to shadow-only
    // configs that execution cannot resolve).
    const rootPath = worktreeDir;
    const workspaceManifest = await readCanopyJson(rootPath).catch(() => null);
    const rootConfigFiles = await readConfigFiles(
      rootPath,
      (file) => file.scripts,
    );
    const rootResolved = await resolveWorkspaceRootScriptMap({
      workspaceManifestScripts: workspaceManifest?.scripts,
      localScripts: config.scripts,
      readConductor: confinedConductorReader(rootPath),
    }).catch((): ResolvedScriptMap => ({}));
    for (const [scriptName, field] of Object.entries(rootResolved)) {
      if (!field.definition?.command) continue;
      const layers = await collectWorkspaceRootScriptLayers({
        scriptName,
        localScripts: config.scripts,
        workspaceConfigFiles: rootConfigFiles,
        workspaceManifestScripts: workspaceManifest?.scripts,
        readConductor: confinedConductorReader(rootPath),
      }).catch((): CoreScriptSourceLayer[] => []);
      const active = layers.find((layer) => layer.status === 'active');
      result.push(
        buildTrackedAction({
          scriptKey: `workspace-root:${scriptName}`,
          scriptName,
          label: `${WORKSPACE_ROOT_REPO_NAME} — ${getScriptDisplayName(scriptName)}`,
          definition: field.definition,
          target: 'workspace-root',
          repoId: null,
          repoName: null,
          active,
        }),
      );
    }

    // Match scripts-service.ts (`getWorkspaceWorktreeRepoDir`): resolve each
    // member's tracked config from `repos/<repoId>` so discovered tracked
    // actions agree with the command executed at run time.
    for (const repo of config.repos) {
      const repoPath = join(worktreeDir, 'repos', repo.id);
      const repoManifest = await readCanopyJson(repoPath).catch(() => null);
      const workspaceManifestRepo = workspaceManifest
        ? canopyJson.repoEntry(workspaceManifest, repo.id)?.scripts
        : undefined;
      const repoResolved = await resolveWorkspaceRepoScriptMap({
        repoScripts: repoManifest?.scripts,
        workspaceManifestScripts: workspaceManifestRepo,
        localScripts: repo.scripts,
        readConductor: confinedConductorReader(repoPath),
      }).catch((): ResolvedScriptMap => ({}));
      const repoConfigFiles = await readConfigFiles(
        repoPath,
        (file) => file.scripts,
      );
      const wsRepoConfigFiles = await readConfigFiles(
        rootPath,
        (file) => canopyJson.repoEntry(file, repo.id)?.scripts,
      );
      for (const [scriptName, field] of Object.entries(repoResolved)) {
        if (!field.definition?.command) continue;
        const layers = await collectWorkspaceRepoScriptLayers({
          scriptName,
          localScripts: repo.scripts,
          workspaceConfigFiles: wsRepoConfigFiles,
          workspaceManifestScripts: workspaceManifestRepo,
          repoConfigFiles,
          readConductor: confinedConductorReader(repoPath),
        }).catch((): CoreScriptSourceLayer[] => []);
        const active = layers.find((layer) => layer.status === 'active');
        result.push(
          buildTrackedAction({
            scriptKey: `workspace-repo:${repo.id}:${scriptName}`,
            scriptName,
            label: `${repo.name} — ${getScriptDisplayName(scriptName)}`,
            definition: field.definition,
            target: 'workspace-repo',
            repoId: repo.id,
            repoName: repo.name,
            active,
          }),
        );
      }
    }
    return result;
  }

  const service = new ScriptActionsService({
    dataRoot,
    workspacePath: (projectId): string => {
      validateId(projectId, 'projectId');
      return join(dataRoot, 'workspaces', projectId, 'script-actions.json');
    },
    aliasPath: (): string => join(dataRoot, 'script-aliases.json'),
    home: (): string => (options.home ? options.home() : homedir()),
    platform: options.os,
    shell: (): ScriptTerminalShell =>
      parseTerminalShell(options.shells.defaultShellBasename()),
    ...(options.flushDirectory
      ? { flushDirectory: options.flushDirectory }
      : {}),
    ...(options.confinedWriteAtomic
      ? { confinedWriteAtomic: options.confinedWriteAtomic }
      : {}),
    ...(options.warn ? { warn: options.warn } : {}),
    detectRepository: options.detectRepository,
    detectAliases: options.detectAliases,
    resolve: resolveCheckouts,
    resolveRepositorySources,
    tracked,
    reservedShortcuts: async (): Promise<ReadonlyMap<string, string>> => {
      const focus = await options.readFocusShortcut();
      const shortcuts = new Map<string, string>(
        SCRIPT_ACTION_RESERVED_SHORTCUTS.map((binding) => [
          options.os === 'darwin' ? binding.darwin : binding.other,
          binding.title,
        ]),
      );
      if (focus.enabled) {
        shortcuts.set(focus.accelerator, 'Focus app');
      }
      return shortcuts;
    },
    changed: (context): void =>
      events.emit({
        kind: 'changed',
        projectId: context.projectId,
        worktreeId: context.worktreeId,
      }),
    found: (receipt): void =>
      events.emit({
        kind: 'found',
        receipt,
      }),
    watch: options.watch ?? true,
  });

  return { service, events };
}
