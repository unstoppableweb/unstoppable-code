import type { CanopyDispatcher } from '@canopy/core-runtime';
import {
  WORKER_SCRIPT_GRANTS,
  type WORKER_SCRIPT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { createScriptKey, parseScriptKey } from '../../lib/script-keys';
import type {
  CanopyToolScriptOutputSnapshot,
  GetScriptOutputInput,
} from './executor-ports';
import type { CanopyToolCallerHost } from './session-operations';

const DEFAULT_MAX_LINES = 1000;
const MAX_ALLOWED_LINES = 2000;
const WORKSPACE_ROOT_REPO_ID = '__workspace_root__';
const CANONICAL_SCRIPT_KEY_PREFIXES = [
  'project:',
  'workspace-root:',
  'workspace-repo:',
];

export const SCRIPT_OUTPUT_WORKTREE_ONLY =
  'GetScriptOutput is only available for worktree chats, not standalone chats.';

export type CanopyToolScriptDispatcher = Pick<
  CanopyDispatcher<typeof WORKER_SCRIPT_QUERY_DEFINITIONS>,
  'query'
>;

export interface CanopyToolScriptWorkspace {
  readonly type: 'single-repo' | 'multi-repo' | 'cowork' | null;
  readonly repos: () => Promise<
    readonly { readonly id: string; readonly name: string }[]
  >;
}

export interface CanopyToolScriptOutput extends CanopyToolScriptOutputSnapshot {
  humanStatus?:
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'timed out'
    | 'stopped'
    | 'interrupted'
    | 'orphaned';
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
}

export async function resolveCanopyToolScriptKey(
  workspace: CanopyToolScriptWorkspace,
  request: { readonly scriptId: string; readonly repo?: string },
): Promise<{ scriptKey: string } | { error: string }> {
  const { scriptId, repo } = request;
  if (parseScriptKey(scriptId)) return { scriptKey: scriptId };
  if (
    CANONICAL_SCRIPT_KEY_PREFIXES.some((prefix) => scriptId.startsWith(prefix))
  ) {
    return {
      error: `Invalid scriptId "${scriptId}". Use a script name like "launch" or a canonical key like "workspace-repo:api:launch".`,
    };
  }
  if (workspace.type === null || workspace.type === 'single-repo')
    return { scriptKey: createScriptKey('project', scriptId) };
  if (/^(before|after)-/i.test(scriptId) && !repo)
    return { scriptKey: createScriptKey('workspace-root', scriptId) };
  if (!repo) {
    const exampleRepoId = (await workspace.repos())[0]?.id ?? 'repo-id';
    return {
      error: `Multi-repo script lookup requires repo. Try { "scriptId": "${scriptId}", "repo": "workspace-root" } or { "scriptId": "workspace-repo:${exampleRepoId}:${scriptId}" }.`,
    };
  }
  if (repo === 'workspace-root' || repo === WORKSPACE_ROOT_REPO_ID)
    return { scriptKey: createScriptKey('workspace-root', scriptId) };
  const repos = await workspace.repos();
  const exactMatch = repos.find(({ id }) => id === repo);
  if (exactMatch)
    return {
      scriptKey: createScriptKey('workspace-repo', scriptId, exactMatch.id),
    };
  const lowerRepo = repo.toLowerCase();
  const nameMatches = repos.filter(
    ({ name }) => name.toLowerCase() === lowerRepo,
  );
  if (nameMatches.length > 1) {
    return {
      error: `Multiple repos match name "${repo}": ${nameMatches.map(({ id }) => id).join(', ')}. Use the repo id instead.`,
    };
  }
  if (nameMatches.length === 1)
    return {
      scriptKey: createScriptKey('workspace-repo', scriptId, nameMatches[0].id),
    };
  return {
    error: `No repo matches "${repo}". Use "workspace-root", an exact repo id, or a unique repo name.`,
  };
}

export function canopyToolScriptStatus(meta: {
  status: 'running' | 'success' | 'failed' | 'cancelled' | 'lost' | 'orphaned';
  timedOut: boolean;
  exitCode: number | null;
}): NonNullable<CanopyToolScriptOutput['humanStatus']> {
  if (meta.status === 'running') return 'running';
  if (meta.status === 'lost') return 'interrupted';
  if (meta.status === 'orphaned') return 'orphaned';
  if (meta.status === 'success') return 'succeeded';
  if (meta.timedOut) return 'timed out';
  if (meta.status === 'cancelled') return 'stopped';
  return meta.exitCode === null ? 'stopped' : 'failed';
}

export async function loadCanopyToolScriptOutput(
  scripts: CanopyToolScriptDispatcher,
  host: CanopyToolCallerHost,
  workspace: CanopyToolScriptWorkspace,
  request: GetScriptOutputInput & { projectId: string; worktreeId: string },
): Promise<CanopyToolScriptOutput> {
  if (workspace.type === 'cowork' || request.worktreeId.trim().length === 0)
    return { found: false, lines: [], error: SCRIPT_OUTPUT_WORKTREE_ONLY };
  const resolved = await resolveCanopyToolScriptKey(workspace, request);
  if ('error' in resolved)
    return { found: false, lines: [], error: resolved.error };
  const { scriptKey } = resolved;
  const maxLines = Math.max(
    0,
    Math.min(
      Number.isFinite(request.maxLines) ? Math.floor(request.maxLines ?? 0) : 0,
      MAX_ALLOWED_LINES,
    ) || DEFAULT_MAX_LINES,
  );
  const { run } = await scripts.query(
    'worker.script.execution.get',
    {
      scope: {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
      },
      scriptKey,
      tailLines: maxLines,
    },
    {
      caller: {
        principalId: 'desktop-agent-script-output',
        clientInstanceId: host.clientInstanceId,
        authorityId: host.authorityId,
        interfaceKind: 'mcp',
        grants: [WORKER_SCRIPT_GRANTS.read],
      },
    },
  );
  if (!run) {
    return {
      found: false,
      scriptKey,
      lines: [],
      error: `No persisted output found for script "${scriptKey}" in this worktree.`,
    };
  }
  const { execution: meta, lines } = run;
  return {
    found: true,
    scriptKey,
    label: meta.script.label,
    invocation: meta.invocation,
    humanStatus: canopyToolScriptStatus(meta),
    exitCode: meta.exitCode,
    timedOut: meta.timedOut,
    durationMs: meta.durationMs,
    lines,
  };
}
