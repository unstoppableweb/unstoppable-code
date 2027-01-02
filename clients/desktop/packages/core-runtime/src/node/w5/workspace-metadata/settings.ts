import type { WorkspacePlanDetectionConfig } from '@canopy/protocol/plan-detection';
import {
  isScriptDefinition,
  normalizeScriptInputMap,
  normalizeScriptName,
  type ScriptInputMap,
  type ScriptOverrides,
  type ScriptValue,
} from '@canopy/protocol/scripts';
import {
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from '../boundary-operation';
import type { W5CommitOptions } from '../commit-scope';
import { createW5CompositionLocks } from '../composition-operation';
import { createW5SingleDecisionOperation } from '../single-decision-operation';
import { WorkspaceConfigUnreadableError } from '../workspace-manifest-repository';
import type {
  ChatHookAction,
  HookInputMap,
  HookOverrides,
} from '../../workspace/workspace-config-types';
import type {
  W5ManifestEdit,
  W5ManifestEditOutcome,
  W5ManifestEditRead,
  W5ManifestRepositoryView,
  W5WorkspaceCommandHost,
  W5WorkspaceManifestEditor,
  W5WorkspaceManifestView,
} from './ports';

export function chatHookActionOverlayKey(action: ChatHookAction): string {
  return `chat:${action.prompt.trim()}`;
}

export function bindHookExecutionContexts(
  next: HookOverrides | undefined,
  previous: HookOverrides | undefined,
  context: string | undefined,
): HookOverrides | undefined {
  if (next === undefined) return next;
  for (const [trigger, actions] of Object.entries(next)) {
    for (const action of actions ?? []) {
      if (action.type !== 'pipeline' && action.type !== 'chat') continue;
      const old = previous?.[trigger]?.find((candidate) => {
        if (candidate.type !== action.type) return false;
        return action.type === 'pipeline'
          ? candidate.type === 'pipeline' &&
              candidate.id === action.id &&
              candidate.source === action.source
          : candidate.type === 'chat' &&
              chatHookActionOverlayKey(candidate) ===
                chatHookActionOverlayKey(action);
      });
      delete action.executionContext;
      if (old?.type === action.type) {
        if (old.executionContext !== undefined)
          action.executionContext = old.executionContext;
      } else if (context !== undefined) action.executionContext = context;
    }
  }
  return next;
}

export type ScriptHookSettingsSource = 'desktop' | 'portal' | 'app_advisor';

export type WorkspaceScriptsChange =
  | { kind: 'replace'; scripts: ScriptInputMap | undefined }
  | { kind: 'merge-commands'; commands: Readonly<Record<string, string>> }
  | {
      kind: 'repositories';
      repos: ReadonlyArray<{
        repoId: string;
        scripts: ScriptInputMap | undefined;
      }>;
    }
  | { kind: 'definition'; repoId?: string; name: string; value: ScriptValue }
  | { kind: 'remove-definition'; repoId?: string; name: string };

export interface WorkspaceScriptsUpdateRequest extends W5BoundaryOptions {
  workspaceId: string;
  change: WorkspaceScriptsChange;
  source: ScriptHookSettingsSource;
}

export interface WorkspacePlanDetectionUpdateRequest extends W5BoundaryOptions {
  workspaceId: string;
  planDetection: WorkspacePlanDetectionConfig;
  source: ScriptHookSettingsSource;
}

export type WorkspaceHooksChange =
  | { kind: 'replace'; hooks: HookInputMap | undefined }
  | {
      kind: 'repositories';
      repos: ReadonlyArray<{ repoId: string; hooks: HookInputMap | undefined }>;
    };

export interface WorkspaceHooksUpdateRequest extends W5BoundaryOptions {
  workspaceId: string;
  change: WorkspaceHooksChange;
  source: ScriptHookSettingsSource;
  hostExecutionContext?: string | null;
}

export type ScriptHookSettingsRefusal =
  | 'read-only-scope'
  | 'invalid-request'
  | 'not-found'
  | 'configuration-unavailable'
  | 'worktrees-unavailable';

export class ScriptHookSettingsRefusedError extends Error {
  constructor(
    readonly reason: ScriptHookSettingsRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'ScriptHookSettingsRefusedError';
  }
}

export interface WorkspaceSettingsCommandHost extends W5WorkspaceCommandHost<ScriptHookSettingsSource> {
  manifest: W5WorkspaceManifestEditor;
  isWritableScope: (workspaceId: string) => boolean;
  readOnlyScopeMessage: string;
  normalizeHookInputMap: (
    hooks: HookInputMap | HookOverrides | undefined,
  ) => HookOverrides | undefined;
  captureHookExecutionContext: (
    request: WorkspaceHooksUpdateRequest,
  ) => Promise<string | undefined>;
}

export interface WorkspaceSettingsCommands {
  updateScripts(request: WorkspaceScriptsUpdateRequest): Promise<void>;
  updateHooks(request: WorkspaceHooksUpdateRequest): Promise<void>;
  updatePlanDetection(
    request: WorkspacePlanDetectionUpdateRequest,
  ): Promise<void>;
}

function refuse(reason: ScriptHookSettingsRefusal, message: string): never {
  throw new ScriptHookSettingsRefusedError(reason, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function mergeScriptCommands(
  current: ScriptOverrides | undefined,
  commands: Readonly<Record<string, string>>,
): ScriptInputMap {
  const merged: ScriptInputMap = { ...current };
  for (const [name, rawCommand] of Object.entries(commands)) {
    if (rawCommand.trim().length === 0) {
      delete merged[name];
      continue;
    }
    const previous = merged[name];
    merged[name] = isScriptDefinition(previous)
      ? { ...previous, command: rawCommand }
      : rawCommand;
  }
  return merged;
}

function admitDefinitionChange(
  change: Extract<
    WorkspaceScriptsChange,
    { kind: 'definition' | 'remove-definition' }
  >,
  validateId: WorkspaceSettingsCommandHost['validateId'],
): WorkspaceScriptsChange {
  if (change.repoId !== undefined) validateId(change.repoId, 'repoId');
  const rawName: unknown = change.name;
  const name =
    typeof rawName === 'string' ? normalizeScriptName(rawName) : undefined;
  if (!name) refuse('invalid-request', 'Invalid script name.');
  const repo = change.repoId === undefined ? {} : { repoId: change.repoId };
  if (change.kind === 'remove-definition') {
    return { kind: 'remove-definition', ...repo, name };
  }
  const value = normalizeScriptInputMap({ [name]: change.value })?.[name];
  if (value === undefined) refuse('invalid-request', 'Invalid script.');
  return { kind: 'definition', ...repo, name, value };
}

function refuseCoworkRepository(
  view: W5WorkspaceManifestView,
  repoId: string,
): void {
  if (view.type === 'cowork' && view.repos.some((repo) => repo.id === repoId))
    refuse(
      'invalid-request',
      "Repository scripts and hooks don't run in a Cowork project.",
    );
}

function withRepositoryScripts(
  repos: readonly W5ManifestRepositoryView[],
  scripts: ReadonlyMap<W5ManifestRepositoryView, ScriptOverrides | undefined>,
): W5ManifestRepositoryView[] {
  return repos.map((repo) =>
    scripts.has(repo) ? { ...repo, scripts: scripts.get(repo) } : repo,
  );
}

function applyScriptsChange(
  view: W5WorkspaceManifestView,
  workspaceId: string,
  change: WorkspaceScriptsChange,
): W5ManifestEdit<undefined> {
  switch (change.kind) {
    case 'replace':
      return {
        result: undefined,
        change: { scripts: normalizeScriptInputMap(change.scripts) },
      };
    case 'merge-commands':
      return {
        result: undefined,
        change: {
          scripts: normalizeScriptInputMap(
            mergeScriptCommands(view.scripts, change.commands),
          ),
        },
      };
    case 'repositories': {
      const scripts = new Map<
        W5ManifestRepositoryView,
        ScriptOverrides | undefined
      >();
      for (const update of change.repos) {
        refuseCoworkRepository(view, update.repoId);
        const repo = view.repos.find(
          (candidate) => candidate.id === update.repoId,
        );
        if (repo) scripts.set(repo, normalizeScriptInputMap(update.scripts));
      }
      return {
        result: undefined,
        change: { repos: withRepositoryScripts(view.repos, scripts) },
      };
    }
    case 'definition':
    case 'remove-definition': {
      const edited = (
        current: ScriptOverrides | undefined,
      ): ScriptOverrides | undefined => {
        const scripts: ScriptInputMap = { ...current };
        if (change.kind === 'definition') scripts[change.name] = change.value;
        else delete scripts[change.name];
        return normalizeScriptInputMap(scripts);
      };
      if (change.repoId === undefined)
        return { result: undefined, change: { scripts: edited(view.scripts) } };
      refuseCoworkRepository(view, change.repoId);
      const repo = view.repos.find(
        (candidate) => candidate.id === change.repoId,
      );
      if (!repo) {
        refuse(
          'not-found',
          `Repo ${change.repoId} not found in project ${workspaceId}`,
        );
      }
      return {
        result: undefined,
        change: {
          repos: withRepositoryScripts(
            view.repos,
            new Map([[repo, edited(repo.scripts)]]),
          ),
        },
      };
    }
  }
}

export function createWorkspaceSettingsCommands(
  host: WorkspaceSettingsCommandHost,
): WorkspaceSettingsCommands {
  const run = createW5SingleDecisionOperation<ScriptHookSettingsSource>(
    host.decision,
    (error) => error instanceof ScriptHookSettingsRefusedError,
  );
  const locks = createW5CompositionLocks(host.paths);

  function admitScope(workspaceId: string): void {
    host.validateId(workspaceId, 'workspaceId');
    if (!host.isWritableScope(workspaceId)) {
      refuse('read-only-scope', host.readOnlyScopeMessage);
    }
  }

  async function admitManifest(workspaceId: string): Promise<void> {
    if ((await host.manifest.readAuthority(workspaceId)) === 'absent') {
      refuse(
        'configuration-unavailable',
        new WorkspaceConfigUnreadableError().message,
      );
    }
  }

  function refuseUnreadable<T>(outcome: W5ManifestEditOutcome<T>): T {
    if (outcome.status === 'unreadable')
      refuse('configuration-unavailable', outcome.message);
    return outcome.result;
  }

  function commitManifestEdit(
    workspaceId: string,
    expectedRevision: number | undefined,
    options: W5CommitOptions,
    save: (result: undefined) => undefined,
    apply: (
      view: W5WorkspaceManifestView,
      read: W5ManifestEditRead,
    ) => W5ManifestEdit<undefined>,
  ): Promise<undefined> {
    const resource = { kind: 'workspace', workspaceId } as const;
    return host.withCommit(
      {
        ...options,
        locks: locks({ manifests: [workspaceId] }),
        expectedRevisions: w5ExpectedRevision(resource, expectedRevision),
      },
      async () => {
        await host.checkExpectedRevision(resource, expectedRevision);
        refuseUnreadable(
          await host.manifest.edit(workspaceId, (view, read) =>
            apply(view, read),
          ),
        );
        return save(undefined);
      },
    );
  }

  function admitScriptsChange(
    change: WorkspaceScriptsChange,
  ): WorkspaceScriptsChange {
    if (change.kind === 'merge-commands') {
      const commands: unknown = change.commands;
      if (
        !isRecord(commands) ||
        !Object.values(commands).every((command) => typeof command === 'string')
      ) {
        refuse('invalid-request', 'Invalid script commands.');
      }
      return change;
    }
    if (change.kind === 'repositories') {
      const repos: unknown = change.repos;
      if (!Array.isArray(repos)) {
        refuse('invalid-request', 'Invalid repository scripts.');
      }
    }
    if (change.kind === 'definition' || change.kind === 'remove-definition') {
      return admitDefinitionChange(change, host.validateId);
    }
    return change;
  }

  async function updateScripts(
    request: WorkspaceScriptsUpdateRequest,
  ): Promise<void> {
    const { workspaceId, expectedRevision } = request;
    admitScope(workspaceId);
    const change = admitScriptsChange(request.change);
    return run(
      {
        operation: 'core.workspace.scripts.update',
        source: request.source,
        idempotencyKey: request.idempotencyKey,
        parameters: () => ({ workspaceId, change }),
      },
      () => admitManifest(workspaceId),
      () => undefined,
      (_admitted, options, save) =>
        commitManifestEdit(
          workspaceId,
          expectedRevision,
          options,
          save,
          (view) => applyScriptsChange(view, workspaceId, change),
        ),
    );
  }

  function admittedHooks(
    hooks: HookInputMap | undefined,
  ): HookOverrides | undefined {
    return bindHookExecutionContexts(
      host.normalizeHookInputMap(hooks),
      undefined,
      undefined,
    );
  }

  function admittedHooksChange(change: WorkspaceHooksChange): unknown {
    return change.kind === 'replace'
      ? { kind: change.kind, hooks: admittedHooks(change.hooks) }
      : {
          kind: change.kind,
          repos: change.repos.map((repo) => ({
            repoId: repo.repoId,
            hooks: admittedHooks(repo.hooks),
          })),
        };
  }

  function setsHooks(change: WorkspaceHooksChange): boolean {
    return change.kind === 'replace'
      ? change.hooks !== undefined
      : change.repos.some((repo) => repo.hooks !== undefined);
  }

  function applyHooksChange(
    view: W5WorkspaceManifestView,
    read: W5ManifestEditRead,
    workspaceId: string,
    change: WorkspaceHooksChange,
    context: string | undefined,
  ): W5ManifestEdit<undefined> {
    if (read.authority === 'absent') {
      refuse(
        'configuration-unavailable',
        new WorkspaceConfigUnreadableError().message,
      );
    }
    if (change.kind === 'replace') {
      return {
        result: undefined,
        change: {
          hooks: bindHookExecutionContexts(
            host.normalizeHookInputMap(change.hooks),
            view.hooks,
            context,
          ),
        },
      };
    }
    const repos = [...view.repos];
    for (const update of change.repos) {
      refuseCoworkRepository(view, update.repoId);
      const at = repos.findIndex((candidate) => candidate.id === update.repoId);
      if (at < 0) {
        refuse(
          'not-found',
          `Repo ${update.repoId} not found in project ${workspaceId}`,
        );
      }
      const repo = repos[at];
      repos[at] = {
        ...repo,
        hooks: bindHookExecutionContexts(
          host.normalizeHookInputMap(update.hooks),
          repo.hooks,
          context,
        ),
      };
    }
    return { result: undefined, change: { repos } };
  }

  async function updateHooks(
    request: WorkspaceHooksUpdateRequest,
  ): Promise<void> {
    const { workspaceId, expectedRevision } = request;
    admitScope(workspaceId);
    const change = request.change;
    if (change.kind === 'repositories') {
      const repos: unknown = change.repos;
      if (!Array.isArray(repos)) {
        refuse('invalid-request', 'Invalid repository hooks.');
      }
      for (const update of change.repos)
        host.validateId(update.repoId, 'repoId');
    }
    return run(
      {
        operation: 'core.workspace.hooks.update',
        source: request.source,
        idempotencyKey: request.idempotencyKey,
        parameters: () => ({
          workspaceId,
          change: admittedHooksChange(change),
        }),
      },
      async () => {
        await admitManifest(workspaceId);
        return setsHooks(change)
          ? host.captureHookExecutionContext(request)
          : undefined;
      },
      () => undefined,
      (context, options, save) =>
        commitManifestEdit(
          workspaceId,
          expectedRevision,
          options,
          save,
          (view, read) =>
            applyHooksChange(view, read, workspaceId, change, context),
        ),
    );
  }

  async function updatePlanDetection(
    request: WorkspacePlanDetectionUpdateRequest,
  ): Promise<void> {
    const { workspaceId, expectedRevision } = request;
    admitScope(workspaceId);
    const planDetection: unknown = request.planDetection;
    if (!isRecord(planDetection)) {
      refuse('invalid-request', 'Invalid plan detection settings.');
    }
    return run(
      {
        operation: 'core.workspace.planDetection.update',
        source: request.source,
        idempotencyKey: request.idempotencyKey,
        parameters: () => ({
          workspaceId,
          planDetection: request.planDetection,
        }),
      },
      () => admitManifest(workspaceId),
      () => undefined,
      (_admitted, options, save) =>
        commitManifestEdit(
          workspaceId,
          expectedRevision,
          options,
          save,
          () => ({
            result: undefined,
            change: { planDetection: request.planDetection },
          }),
        ),
    );
  }

  return { updateScripts, updateHooks, updatePlanDetection };
}
