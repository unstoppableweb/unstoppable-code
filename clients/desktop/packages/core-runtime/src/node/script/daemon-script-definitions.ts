import { basename, isAbsolute, join } from 'node:path';
import {
  CORE_SCRIPT_DEFINITION_INSTRUCTIONS,
  CORE_SCRIPT_DEFINITION_QUERIES,
  type CoreScriptErrorCode,
  type CoreScriptSourceLayer,
  type CoreScriptTarget,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  W5RevisionConflictError,
  type W5CommitLogHostPort,
} from '../w5/commit-log-file-store';
import type { W5FileImage } from '../w5/commit-log/capture-contract';
import { W5CommitRefusedError } from '../w5/commit-log/errors';
import {
  WorkspaceConfigUnreadableError,
  type W5FileRead,
} from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { w5RecordPathFor, w5RecordTargetFor } from '../w5/record-port/contract';
import { WorkspaceIndexUnreadableError } from '../w5/workspace-index-repository';
import type { WorkspaceManifestRead } from '../w5/workspace-manifest-repository';
import {
  ScriptHookSettingsRefusedError,
  type ScriptHookSettingsRefusal,
} from '../w5/workspace-metadata/settings';
import { worktreeCheckoutName } from '../w5/worktree-storage-keys';
import {
  LEGACY_WORKTREE_CHECKOUTS_DIR,
  worktreeCheckoutRootOfManifest,
} from '../workspace/worktree-checkout-location';
import type { CoreWorkspaceMetadataHost } from '../workspace/metadata-commands';
import {
  referenceRepoRoot,
  shadowBaselineReadPath,
} from '../workspace/repo-shadow-baseline';
import {
  CoreWorkspaceAddressRefusedError,
  type CoreWorkspaceAddressRefusal,
} from '../workspace/metadata-wire-errors';
import type {
  CanopyJsonCandidateRead,
  CanopyJsonScriptsView,
  CanopyJsonSourcePort,
} from './canopy-json-port';
import {
  createCoreScriptDefinitionHandlers,
  type CoreScriptDefinitionsHost,
} from './core-script-definitions';
import {
  collectProjectScriptLayers,
  collectWorkspaceRepoScriptLayers,
  collectWorkspaceRootScriptLayers,
  resolveProjectScriptMap,
  resolveWorkspaceRepoScriptMap,
  resolveWorkspaceRootScriptMap,
  type ResolvedScriptMap,
  type ScriptConfigFile,
  type ScriptSourceMap,
} from './definitions';
import { conductorReader } from './conductor-json';
import { normalizeLegacyScriptFields } from './legacy-script-fields';

/*
 * CAN-7973 / CAN-9907: the daemon's host for `core.script.definition.*` across
 * project, workspace-root and workspace-repo targets on both effective and
 * local layers. It reads the same sources as the desktop host
 * (apps/desktop-app main lib script-definition-host.ts and script-resolver.ts)
 * and ranks them with the same core policy, so both answer alike. Changes go
 * through the daemon's hosted W5 settings command over the same commit log,
 * and `layer: 'local'` reads revisions from the W5 commit-log port.
 */

export interface DaemonScriptDefinitionsHostOptions {
  /** The canonical data root the daemon serves. */
  dataRoot: string;
  canopyJson: CanopyJsonSourcePort;
  /**
   * The reference checkout of a configured source path: the work tree of its
   * Git common directory. Without it, or when it fails, the configured path.
   */
  repoRoot?: (sourceRepoPath: string) => Promise<string>;
  /**
   * Confined W5 record-store capture for index and manifest reads (symlink
   * rejection on POSIX, handle confinement on Windows).
   */
  capture?: W5CommitLogHostPort['capture'];
  /**
   * Reads the W5 workspace revision before a `layer: 'local'` read, so changes
   * planned from it can supply `expectedRevision`.
   */
  readRevision?: W5CommitLogHostPort['revision'];
  /**
   * The daemon's hosted `core.workspace.scripts.update`, once its W5 host has
   * handed it out. Without it a change is `capability_unavailable`.
   */
  updateScripts?: () => CoreWorkspaceMetadataHost['updateScripts'] | undefined;
}

/**
 * A canopy.json the daemon could not read or validate. It keeps the desktop's
 * message and is declared as `core.script.configurationUnavailable`, so the
 * path and reason reach a peer instead of a fixed internal error.
 */
export class DaemonScriptConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DaemonScriptConfigurationError';
  }
}

/** The workspace has no repository with this id. */
export class DaemonScriptRepoNotFoundError extends Error {
  constructor(workspaceId: string, repoId: string) {
    super(`Repo ${repoId} not found in project ${workspaceId}`);
    this.name = 'DaemonScriptRepoNotFoundError';
  }
}

/** No single-repo project exists with this id. */
export class DaemonScriptProjectNotFoundError extends Error {
  constructor() {
    super('Project not found.');
    this.name = 'DaemonScriptProjectNotFoundError';
  }
}

interface SingleRepoProjectView {
  readonly checkoutRoot: string;
  readonly repoPath: string;
  readonly scripts: ScriptSourceMap | undefined;
}

interface WorkspaceRepoView {
  readonly id: string;
  readonly repoPath: string;
  readonly scripts: ScriptSourceMap | undefined;
}

interface WorkspaceConfigView {
  /** The directory, inside the workspace directory, holding its checkouts. */
  readonly checkoutRoot: string;
  readonly sourceRepoPath: string | undefined;
  readonly scripts: ScriptSourceMap | undefined;
  readonly repos: readonly WorkspaceRepoView[];
}

interface RepoContext {
  readonly config: WorkspaceConfigView;
  readonly repo: WorkspaceRepoView;
  readonly repoPath: string;
  readonly repoManifest: CanopyJsonScriptsView | null;
  readonly workspaceManifestRepo: ScriptSourceMap | undefined;
}

interface ResolutionPaths {
  readonly workspaceRootPath?: string;
  readonly repoPath?: string;
}

const EMPTY_CONFIG: WorkspaceConfigView = {
  checkoutRoot: LEGACY_WORKTREE_CHECKOUTS_DIR,
  sourceRepoPath: undefined,
  scripts: undefined,
  repos: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeRepo(repo: unknown): WorkspaceRepoView | null {
  if (
    !isRecord(repo) ||
    typeof repo.id !== 'string' ||
    typeof repo.name !== 'string' ||
    typeof repo.repoPath !== 'string'
  )
    return null;
  return {
    id: repo.id,
    repoPath: repo.repoPath,
    scripts: normalizeLegacyScriptFields(repo),
  };
}

/** The fields of the desktop's normalized workspace config that scripts read. */
function workspaceConfigView(read: WorkspaceManifestRead): WorkspaceConfigView {
  if (read.authority !== 'ok') return EMPTY_CONFIG;
  const { document } = read;
  return {
    checkoutRoot: worktreeCheckoutRootOfManifest(document),
    sourceRepoPath:
      typeof document.sourceRepoPath === 'string'
        ? document.sourceRepoPath
        : undefined,
    scripts: normalizeLegacyScriptFields(document),
    repos: Array.isArray(document.repos)
      ? document.repos
          .map((repo) => normalizeRepo(repo))
          .filter((repo): repo is WorkspaceRepoView => repo !== null)
      : [],
  };
}

const SETTINGS_REFUSAL_CODES: Partial<
  Record<ScriptHookSettingsRefusal, CoreScriptErrorCode>
> = {
  'read-only-scope': 'core.script.readOnly',
  'invalid-request': 'core.script.invalidDefinition',
  'not-found': 'core.script.notFound',
  'configuration-unavailable': 'core.script.configurationUnavailable',
};

const ADDRESS_REFUSAL_CODES: Partial<
  Record<CoreWorkspaceAddressRefusal, CoreScriptErrorCode>
> = {
  'not-found': 'core.script.notFound',
  'configuration-unavailable': 'core.script.configurationUnavailable',
  'index-unavailable': 'core.script.configurationUnavailable',
};

const COMMIT_REFUSAL_CODES: Partial<
  Record<W5CommitRefusedError['reason'], CoreScriptErrorCode>
> = {
  'revision-conflict': 'core.script.revisionConflict',
  'key-reused': 'core.script.idempotencyKeyReused',
  'in-progress': 'core.script.requestInProgress',
  'recovery-required': 'core.script.recoveryRequired',
  'outcome-expired': 'core.script.outcomeExpired',
};

function writesUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: "Script changes aren't available on this host.",
    retry: { kind: 'never' },
  });
}

function scriptsOf(
  file: CanopyJsonScriptsView | null | undefined,
): ScriptSourceMap | undefined {
  return file?.scripts;
}

export function createDaemonScriptDefinitionsHost(
  options: DaemonScriptDefinitionsHostOptions,
): CoreScriptDefinitionsHost {
  const { dataRoot, canopyJson } = options;
  const workspacesRoot = join(dataRoot, 'workspaces');

  function fileImageToRead(image: W5FileImage | undefined): W5FileRead {
    if (!image) {
      return {
        state: 'unreadable',
        error: new Error('This project file was not part of the read.'),
      };
    }
    if (image.state === 'present') {
      return {
        state: 'present',
        raw: Buffer.from(image.base64, 'base64').toString('utf8'),
      };
    }
    if (image.state === 'absent') return { state: 'absent' };
    return {
      state: 'unreadable',
      error: new Error(
        `This project file could not be read (${image.reason}).`,
      ),
    };
  }

  async function readConfinedW5File(filePath: string): Promise<W5FileRead> {
    const capture = options.capture;
    if (!capture) {
      return {
        state: 'unreadable',
        error: new Error('W5 record capture is unavailable on this host.'),
      };
    }
    const target = w5RecordTargetFor(workspacesRoot, filePath);
    if (!target) {
      return {
        state: 'unreadable',
        error: new Error('This project file path is outside the W5 store.'),
      };
    }
    try {
      const result = await capture({
        files: [target],
        discoverWorkspaces: false,
      });
      const found = result.files.find(
        (entry) => w5RecordPathFor(workspacesRoot, entry) === filePath,
      );
      return fileImageToRead(found);
    } catch (error) {
      return {
        state: 'unreadable',
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }

  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readConfinedW5File },
  });
  const index = readers.index(() => undefined);
  const manifests = readers.manifest();

  async function readConfig(workspaceId: string): Promise<WorkspaceConfigView> {
    const read = await manifests.read(workspaceId);
    if (read.authority === 'unreadable') {
      throw new ScriptHookSettingsRefusedError(
        'configuration-unavailable',
        new WorkspaceConfigUnreadableError(read.error).message,
      );
    }
    return workspaceConfigView(read);
  }

  async function readSingleRepoProject(
    projectId: string,
  ): Promise<SingleRepoProjectView> {
    const indexRead = await index.read();
    if (indexRead.authority === 'unreadable') {
      throw new ScriptHookSettingsRefusedError(
        'configuration-unavailable',
        new WorkspaceIndexUnreadableError(indexRead.unserved).message,
      );
    }
    const entry = indexRead.entries.find(
      (candidate) => candidate.id === projectId,
    );
    if (!entry) {
      if (
        indexRead.authority === 'partial' &&
        indexRead.unreadableRowIds?.includes(projectId)
      ) {
        throw new ScriptHookSettingsRefusedError(
          'configuration-unavailable',
          new WorkspaceIndexUnreadableError().message,
        );
      }
      throw new DaemonScriptProjectNotFoundError();
    }
    if (entry.type !== 'single-repo') {
      throw new DaemonScriptProjectNotFoundError();
    }
    const manifestRead = await manifests.read(projectId);
    if (manifestRead.authority === 'unreadable') {
      throw new ScriptHookSettingsRefusedError(
        'configuration-unavailable',
        new WorkspaceConfigUnreadableError(manifestRead.error).message,
      );
    }
    if (manifestRead.authority !== 'ok') {
      throw new DaemonScriptProjectNotFoundError();
    }
    const repoPath = manifestRead.document.repoPath;
    if (typeof repoPath !== 'string' || !isAbsolute(repoPath)) {
      throw new DaemonScriptProjectNotFoundError();
    }
    return {
      checkoutRoot: worktreeCheckoutRootOfManifest(manifestRead.document),
      repoPath,
      scripts: normalizeLegacyScriptFields(manifestRead.document),
    };
  }

  function projectRepoPath(
    project: SingleRepoProjectView,
    target: Extract<CoreScriptTarget, { kind: 'project' }>,
  ): string {
    return target.worktreeId
      ? join(
          dataRoot,
          'workspaces',
          target.workspaceId,
          project.checkoutRoot,
          worktreeCheckoutName(target.workspaceId, target.worktreeId),
        )
      : project.repoPath;
  }

  async function baselineReadPath(sourceRepoPath: string): Promise<string> {
    return shadowBaselineReadPath(
      dataRoot,
      await referenceRepoRoot(sourceRepoPath, options.repoRoot),
    );
  }

  async function workspaceRootReadPath(
    config: WorkspaceConfigView,
    paths: ResolutionPaths | undefined,
  ): Promise<string | undefined> {
    if (paths?.workspaceRootPath) return paths.workspaceRootPath;
    return config.sourceRepoPath
      ? baselineReadPath(config.sourceRepoPath)
      : undefined;
  }

  /** The first existing candidate; an invalid one refuses with its message. */
  async function readCanopyJson(
    dirPath: string,
  ): Promise<CanopyJsonScriptsView | null> {
    const verdict = await canopyJson.read(dirPath);
    if (verdict.kind === 'missing') return null;
    if (verdict.kind === 'invalid')
      throw new DaemonScriptConfigurationError(verdict.message);
    return verdict.file;
  }

  async function readWorkspaceCanopyJson(
    config: WorkspaceConfigView,
    paths: ResolutionPaths | undefined,
  ): Promise<CanopyJsonScriptsView | null> {
    const rootPath = await workspaceRootReadPath(config, paths);
    return rootPath ? readCanopyJson(rootPath) : null;
  }

  async function configFiles(
    dirPath: string,
    scriptsFor: (file: CanopyJsonScriptsView) => ScriptSourceMap | undefined,
  ): Promise<ScriptConfigFile[]> {
    const files: ScriptConfigFile[] = [];
    for (const filePath of canopyJson.candidates(dirPath)) {
      let read: CanopyJsonCandidateRead;
      try {
        read = await canopyJson.readCandidate(filePath);
      } catch (error) {
        throw new DaemonScriptConfigurationError(
          error instanceof Error ? error.message : String(error),
        );
      }
      files.push({
        fileName: basename(filePath),
        present: read.kind === 'present',
        scripts: read.kind === 'present' ? scriptsFor(read.file) : undefined,
      });
    }
    return files;
  }

  async function repoContext(
    workspaceId: string,
    repoId: string,
    paths: ResolutionPaths | undefined,
  ): Promise<RepoContext> {
    const config = await readConfig(workspaceId);
    const repo = config.repos.find((candidate) => candidate.id === repoId);
    if (!repo) throw new DaemonScriptRepoNotFoundError(workspaceId, repoId);
    const repoPath = paths?.repoPath ?? repo.repoPath;
    const [repoManifest, workspaceManifest] = await Promise.all([
      readCanopyJson(repoPath),
      readWorkspaceCanopyJson(config, paths),
    ]);
    return {
      config,
      repo,
      repoPath,
      repoManifest,
      workspaceManifestRepo: workspaceManifest
        ? canopyJson.repoEntry(workspaceManifest, repoId)?.scripts
        : undefined,
    };
  }

  async function resolveProject(
    project: SingleRepoProjectView,
    repoPath: string,
  ): Promise<ResolvedScriptMap> {
    const repoManifest = await readCanopyJson(repoPath);
    return resolveProjectScriptMap({
      repoScripts: scriptsOf(repoManifest),
      localScripts: project.scripts,
      readConductor: conductorReader(repoPath),
    });
  }

  async function projectLayers(
    project: SingleRepoProjectView,
    repoPath: string,
    name: string,
  ): Promise<CoreScriptSourceLayer[]> {
    return collectProjectScriptLayers({
      scriptName: name,
      localScripts: project.scripts,
      repoConfigFiles: await configFiles(repoPath, scriptsOf),
      readConductor: conductorReader(repoPath),
    });
  }

  async function resolveRoot(
    workspaceId: string,
    paths: ResolutionPaths | undefined,
  ): Promise<ResolvedScriptMap> {
    const config = await readConfig(workspaceId);
    const workspaceManifest = await readWorkspaceCanopyJson(config, paths);
    const rootPath = await workspaceRootReadPath(config, paths);
    return resolveWorkspaceRootScriptMap({
      workspaceManifestScripts: scriptsOf(workspaceManifest),
      localScripts: config.scripts,
      readConductor: rootPath ? conductorReader(rootPath) : undefined,
    });
  }

  async function resolveRepo(
    workspaceId: string,
    repoId: string,
    paths: ResolutionPaths | undefined,
  ): Promise<ResolvedScriptMap> {
    const { repo, repoPath, repoManifest, workspaceManifestRepo } =
      await repoContext(workspaceId, repoId, paths);
    return resolveWorkspaceRepoScriptMap({
      repoScripts: scriptsOf(repoManifest),
      workspaceManifestScripts: workspaceManifestRepo,
      localScripts: repo.scripts,
      readConductor: conductorReader(repoPath),
    });
  }

  async function rootLayers(
    workspaceId: string,
    name: string,
    paths: ResolutionPaths | undefined,
  ): Promise<CoreScriptSourceLayer[]> {
    const config = await readConfig(workspaceId);
    const workspaceManifest = await readWorkspaceCanopyJson(config, paths);
    const rootPath = await workspaceRootReadPath(config, paths);
    return collectWorkspaceRootScriptLayers({
      scriptName: name,
      localScripts: config.scripts,
      workspaceConfigFiles: rootPath
        ? await configFiles(rootPath, scriptsOf)
        : undefined,
      workspaceManifestScripts: scriptsOf(workspaceManifest),
      readConductor: rootPath ? conductorReader(rootPath) : undefined,
    });
  }

  async function repoLayers(
    workspaceId: string,
    repoId: string,
    name: string,
    paths: ResolutionPaths | undefined,
  ): Promise<CoreScriptSourceLayer[]> {
    const { config, repo, repoPath, workspaceManifestRepo } = await repoContext(
      workspaceId,
      repoId,
      paths,
    );
    const rootPath = await workspaceRootReadPath(config, paths);
    return collectWorkspaceRepoScriptLayers({
      scriptName: name,
      localScripts: repo.scripts,
      workspaceConfigFiles: rootPath
        ? await configFiles(
            rootPath,
            (file) => canopyJson.repoEntry(file, repoId)?.scripts,
          )
        : undefined,
      workspaceManifestScripts: workspaceManifestRepo,
      repoConfigFiles: await configFiles(repoPath, scriptsOf),
      readConductor: conductorReader(repoPath),
    });
  }

  async function worktreePaths(
    target: CoreScriptTarget,
  ): Promise<ResolutionPaths | undefined> {
    if (!target.worktreeId || target.kind === 'project') return undefined;
    const workspaceRootPath = join(
      dataRoot,
      'workspaces',
      target.workspaceId,
      (await readConfig(target.workspaceId)).checkoutRoot,
      worktreeCheckoutName(target.workspaceId, target.worktreeId),
    );
    return target.kind === 'workspace-root'
      ? { workspaceRootPath }
      : {
          workspaceRootPath,
          repoPath: join(workspaceRootPath, 'repos', target.repoId),
        };
  }

  return {
    async resolve(target) {
      switch (target.kind) {
        case 'project': {
          const project = await readSingleRepoProject(target.workspaceId);
          return resolveProject(project, projectRepoPath(project, target));
        }
        case 'workspace-root':
          return resolveRoot(target.workspaceId, await worktreePaths(target));
        case 'workspace-repo':
          return resolveRepo(
            target.workspaceId,
            target.repoId,
            await worktreePaths(target),
          );
      }
    },
    async readLocal(target) {
      if (target.kind === 'project') {
        return (await readSingleRepoProject(target.workspaceId)).scripts;
      }
      // The settings writer refuses a manifest it can't read, so a read that
      // plans a change refuses it too instead of reporting no settings.
      const read = await manifests.read(target.workspaceId);
      if (read.authority !== 'ok') {
        throw new ScriptHookSettingsRefusedError(
          'configuration-unavailable',
          new WorkspaceConfigUnreadableError(
            read.authority === 'unreadable' ? read.error : undefined,
          ).message,
        );
      }
      const config = workspaceConfigView(read);
      if (target.kind === 'workspace-root') return config.scripts;
      const repo = config.repos.find(
        (candidate) => candidate.id === target.repoId,
      );
      if (!repo) {
        throw new ScriptHookSettingsRefusedError(
          'not-found',
          `Repo ${target.repoId} not found in project ${target.workspaceId}`,
        );
      }
      return repo.scripts;
    },
    async localRevision(target) {
      return options.readRevision?.({
        kind: 'workspace',
        workspaceId: target.workspaceId,
      });
    },
    async inspect(target, name) {
      switch (target.kind) {
        case 'project': {
          const project = await readSingleRepoProject(target.workspaceId);
          const repoPath = projectRepoPath(project, target);
          const [resolved, layers] = await Promise.all([
            resolveProject(project, repoPath),
            projectLayers(project, repoPath, name),
          ]);
          return { resolved, layers };
        }
        case 'workspace-root': {
          const paths = await worktreePaths(target);
          const [resolved, layers] = await Promise.all([
            resolveRoot(target.workspaceId, paths),
            rootLayers(target.workspaceId, name, paths),
          ]);
          return { resolved, layers };
        }
        case 'workspace-repo': {
          const paths = await worktreePaths(target);
          const [resolved, layers] = await Promise.all([
            resolveRepo(target.workspaceId, target.repoId, paths),
            repoLayers(target.workspaceId, target.repoId, name, paths),
          ]);
          return { resolved, layers };
        }
      }
    },
    async change({ target, change, idempotencyKey, expectedRevision, caller }) {
      const updateScripts = options.updateScripts?.();
      if (!updateScripts) throw writesUnavailable();
      const repo =
        target.kind === 'workspace-repo' ? { repoId: target.repoId } : {};
      await updateScripts(
        {
          workspaceId: target.workspaceId,
          change:
            change.kind === 'set'
              ? {
                  kind: 'definition',
                  ...repo,
                  name: change.name,
                  value: change.value,
                }
              : { kind: 'remove-definition', ...repo, name: change.name },
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
        },
        { caller, idempotencyKey },
      );
    },
    errorCode(error) {
      if (
        error instanceof DaemonScriptRepoNotFoundError ||
        error instanceof DaemonScriptProjectNotFoundError
      )
        return 'core.script.notFound';
      if (error instanceof DaemonScriptConfigurationError)
        return 'core.script.configurationUnavailable';
      if (error instanceof ScriptHookSettingsRefusedError)
        return SETTINGS_REFUSAL_CODES[error.reason];
      if (error instanceof CoreWorkspaceAddressRefusedError)
        return ADDRESS_REFUSAL_CODES[error.reason];
      if (error instanceof W5RevisionConflictError)
        return 'core.script.revisionConflict';
      if (error instanceof W5CommitRefusedError)
        return COMMIT_REFUSAL_CODES[error.reason];
      return undefined;
    },
  };
}

/**
 * `core.script.definition.*` over `host` as a graph module. Upsert and delete
 * are served only with `writes`, when the daemon hosts the W5 settings
 * command; otherwise a peer gets `capability_unavailable` for them.
 */
export function createCoreScriptDefinitionModule(
  host: CoreScriptDefinitionsHost,
  { writes }: { writes: boolean },
): RuntimeModule {
  const { queries, instructions } = createCoreScriptDefinitionHandlers(host);
  if (!writes)
    return defineRuntimeModule({
      name: 'core.script.definition',
      plane: 'core',
      definitions: {
        queries: CORE_SCRIPT_DEFINITION_QUERIES,
        instructions: {},
        streams: {},
      },
      handlers: { queries, instructions: {}, streams: {} },
    });
  return defineRuntimeModule({
    name: 'core.script.definition',
    plane: 'core',
    definitions: {
      queries: CORE_SCRIPT_DEFINITION_QUERIES,
      instructions: CORE_SCRIPT_DEFINITION_INSTRUCTIONS,
      streams: {},
    },
    handlers: { queries, instructions, streams: {} },
  });
}
