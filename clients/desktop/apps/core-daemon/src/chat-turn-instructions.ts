import { basename, join } from 'node:path';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import type { LocalMemoryPolicy } from '@canopy/core-runtime/node/memory';
import { readWorkspaceManifest } from '@canopy/core-runtime/node/workspace/read-formats';
import { selectSessionInstructions } from '@canopy/core-runtime/node/workspace/repo-rules';
import { CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS } from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import type { CanopyInjectedToolKey } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { chatAddressPrompt } from '@canopy/execution-engine/lib/canopy-tool-prompt/chat-address';
import { buildCoworkFolderPrompt } from '@canopy/execution-engine/lib/canopy-tool-prompt/cowork-session';
import {
  buildCoworkInjectedToolPrompt,
  buildWorktreeInjectedToolPrompt,
} from '@canopy/execution-engine/lib/canopy-tool-prompt/prompt';
import {
  buildLocalMemoryPromptNudge,
  buildMultiRepoPlanScopePrompt,
  CODE_GRAPH_AVAILABILITY_PROMPT,
  composeWorktreeSystemPrompt,
} from '@canopy/execution-engine/lib/canopy-tool-prompt/worktree-session';
import {
  appendUserOverallPreferencesBlock,
  buildUserOverallPreferencesBlock,
} from '@canopy/execution-engine/lib/global-instructions';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import { isOllamaModel } from './preference-model-facts';

export type DaemonTurnToolKey = CanopyInjectedToolKey;

export interface DaemonTurnProject {
  readonly type: 'single-repo' | 'multi-repo' | 'cowork';
  readonly repos: readonly { readonly id: string; readonly name: string }[];
  readonly hasWorkspaceRootRepo: boolean;
  readonly repoFolder?: string;
}

export interface DaemonTurnInstructionPorts {
  readonly readPreferences: () => Promise<
    Pick<PreferencesData, 'globalInstructions' | 'localMemoryEnabled'>
  >;
  readonly readProject: (
    workspaceId: string,
  ) => Promise<DaemonTurnProject | undefined>;
  readonly memoryPolicy: (location: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<LocalMemoryPolicy>;
  readonly composeRepoRules: (session: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly selectedRepoId?: string;
  }) => Promise<string>;
  readonly resolveModelAlias: (model: string) => string;
  readonly onError: (error: unknown, context: string) => void;
}

export interface DaemonTurnInstructionRequest {
  readonly harness:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'opencode'
    | 'antigravity';
  readonly scope: WorkerAgentTurnScope;
  readonly model: string;
  readonly planMode: boolean;
  readonly selectedRepoId?: string;
  readonly served: ReadonlySet<DaemonTurnToolKey>;
  readonly cwdRootId?: string;
  readonly resumed: boolean;
  readonly savedGlobalInstructions?: string | null;
  readonly startedByPerson: boolean;
  readonly codeGraphExists?: boolean;
}

export interface DaemonTurnInstructions {
  readonly systemPromptAppend: string;
  readonly globalInstructionsBlock: string | null;
  readonly codeGraph?: true;
}

function servedOn(
  cowork: boolean,
  harness: DaemonTurnInstructionRequest['harness'],
  served: ReadonlySet<DaemonTurnToolKey>,
): ReadonlySet<DaemonTurnToolKey> {
  if (harness !== 'cursor') return served;
  const offered =
    CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS[
      cowork ? 'cursor-acp-standalone' : 'cursor-acp'
    ];
  return new Set(offered.filter((key) => served.has(key)));
}

export const isToldOfCodeGraph = (
  harness: DaemonTurnInstructionRequest['harness'],
): boolean => harness === 'claude' || harness === 'codex';

export function isCoworkRoot(workspaceId: string, cwdRootId?: string): boolean {
  return (
    cwdRootId === COWORK_WORKSPACE_FILE_ROOT_ID && workspaceId !== cwdRootId
  );
}

export function runsInCowork(
  project: Pick<DaemonTurnProject, 'type'> | undefined,
  workspaceId: string,
  cwdRootId?: string,
): boolean {
  return project
    ? project.type === 'cowork'
    : isCoworkRoot(workspaceId, cwdRootId);
}

export async function composeDaemonTurnInstructions(
  request: DaemonTurnInstructionRequest,
  ports: DaemonTurnInstructionPorts,
): Promise<DaemonTurnInstructions> {
  const { harness, scope } = request;
  const { workspaceId, worktreeId, chatId } = scope;
  const optional = <T>(
    read: () => Promise<T>,
    context: string,
  ): Promise<T | undefined> =>
    Promise.resolve()
      .then(read)
      .catch((error: unknown): undefined => {
        ports.onError(error, `chat-turn-instructions:${context}`);
        return undefined;
      });
  const [preferences, project] = await Promise.all([
    optional(ports.readPreferences, 'preferences'),
    optional(() => ports.readProject(workspaceId), 'project'),
  ]);

  const cowork = runsInCowork(project, workspaceId, request.cwdRootId);
  const served = servedOn(cowork, harness, request.served);
  const guidesItself =
    harness === 'copilot' ||
    harness === 'opencode' ||
    harness === 'antigravity';
  const remembers =
    harness !== 'antigravity' &&
    preferences?.localMemoryEnabled === true &&
    served.has('save_memory') &&
    served.has('search_memory');
  const memory = remembers
    ? await optional(
        () => ports.memoryPolicy({ projectId: workspaceId, worktreeId }),
        'memory',
      )
    : undefined;
  const planScope =
    request.planMode && project?.type === 'multi-repo'
      ? buildMultiRepoPlanScopePrompt({
          repos: project.repos,
          hasWorkspaceRootRepo: project.hasWorkspaceRootRepo,
          ...(request.selectedRepoId !== undefined && {
            selectedRepoId: request.selectedRepoId,
          }),
        })
      : undefined;
  const memoryNudge = buildLocalMemoryPromptNudge(
    remembers && !guidesItself,
    memory?.kind === 'scoped' && memory.privateMemory,
  );
  const body = cowork
    ? [
        buildCoworkFolderPrompt(),
        memoryNudge,
        guidesItself
          ? ''
          : buildCoworkInjectedToolPrompt(
              harness,
              served.has('show_visual'),
              true,
              served,
            ),
      ]
        .filter(Boolean)
        .join('\n\n')
    : composeWorktreeSystemPrompt({
        toolPrompt: guidesItself
          ? ''
          : buildWorktreeInjectedToolPrompt(
              harness,
              served.has('query_code_graph'),
              true,
              served.has('show_visual'),
              true,
              served,
            ),
        ...(isToldOfCodeGraph(harness) &&
          served.has('query_code_graph') &&
          request.codeGraphExists === true && {
            codeGraphAvailability: CODE_GRAPH_AVAILABILITY_PROMPT,
          }),
        planScope,
        memoryNudge,
      });
  const address = chatAddressPrompt({
    projectId: workspaceId,
    taskId: worktreeId,
    chatId,
  });
  const systemPromptAppend = body === '' ? address : `${body}\n\n${address}`;
  if (request.resumed && harness !== 'codex')
    return { systemPromptAppend, globalInstructionsBlock: null };

  const chats = preferences?.globalInstructions?.chats;
  const block = await selectSessionInstructions({
    provider: harness,
    isInteractiveCode:
      request.startedByPerson &&
      project !== undefined &&
      project.type !== 'cowork',
    resumed: false,
    currentGlobal: chats
      ? buildUserOverallPreferencesBlock(chats, {
          harness: isOllamaModel(request.model) ? 'ollama' : harness,
          model: ports.resolveModelAlias(request.model),
          workspaceType: cowork ? 'cowork' : 'code',
        })
      : '',
    compose: () =>
      ports.composeRepoRules({
        workspaceId,
        worktreeId,
        ...(request.selectedRepoId !== undefined && {
          selectedRepoId: request.selectedRepoId,
        }),
      }),
    onComposeError: (error) =>
      ports.onError(error, 'chat-turn-instructions:repo-rules'),
  });
  if (harness !== 'codex')
    return { systemPromptAppend, globalInstructionsBlock: block };
  const kept = request.resumed ? request.savedGlobalInstructions : undefined;
  return {
    systemPromptAppend:
      appendUserOverallPreferencesBlock(systemPromptAppend, kept ?? block) ??
      systemPromptAppend,
    globalInstructionsBlock: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export async function readDaemonTurnProject(
  dataRoot: string,
  workspaceId: string,
): Promise<DaemonTurnProject | undefined> {
  validateId(workspaceId, 'workspaceId');
  const manifest = readWorkspaceManifest(
    await readNodeW5File(
      join(dataRoot, 'workspaces', workspaceId, 'workspace.json'),
    ),
  );
  if (manifest.authority === 'unreadable')
    throw new Error("The project's settings can't be read.");
  if (manifest.authority !== 'ok') return undefined;
  const { type, repos, repoPath, sourceRepoPath } = manifest.document;
  return {
    type:
      type === 'single-repo' || type === 'multi-repo' || type === 'cowork'
        ? type
        : text(repoPath) !== undefined
          ? 'single-repo'
          : 'multi-repo',
    repos: (Array.isArray(repos) ? repos : []).flatMap((repo: unknown) => {
      const id = isRecord(repo) ? text(repo.id) : undefined;
      if (id === undefined || !isRecord(repo)) return [];
      return [{ id, name: text(repo.name) ?? id }];
    }),
    hasWorkspaceRootRepo: text(sourceRepoPath) !== undefined,
    ...(text(repoPath) !== undefined && {
      repoFolder: basename(String(repoPath)),
    }),
  };
}
