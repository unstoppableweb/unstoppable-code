import { join } from 'node:path';
import type { CanopyDispatcher } from '@canopy/core-runtime';
import {
  prepareRootMigrationNotice,
  ROOT_MIGRATION_CHAT_NOTICES_DIR,
  type RootMigration,
  type RootMigrationNotice,
} from '@canopy/core-runtime/node/chat/root-migration-notice';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { createDaemonLocalMemoryPolicy } from '@canopy/core-runtime/node/memory';
import {
  appChatSurfaceOf,
  type WorkerTurnSurface,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { worktreeRowFor } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  CORE_SUMMARY_GRANTS,
  CoreWorktreeSummaryGetResultSchema,
  type CanopyCallerDescriptor,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import type { DaemonBotTurnPromptReader } from './bots-turn-context';
import type { DaemonTurnToolChat } from './canopy-turn-tools';
import {
  composeDaemonTurnInstructions,
  isToldOfCodeGraph,
  readDaemonTurnProject,
  runsInCowork,
  type DaemonTurnInstructionPorts,
  type DaemonTurnInstructionRequest,
  type DaemonTurnInstructions,
  type DaemonTurnProject,
  type DaemonTurnToolKey,
} from './chat-turn-instructions';
import {
  createDaemonTurnMemory,
  type DaemonTurnMemory,
  type DaemonTurnMemoryPorts,
  type DaemonTurnMemoryRequest,
} from './chat-turn-memory';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';

const modelFacts = createDaemonPreferenceModelFacts({
  platform: process.platform,
});

export interface DaemonClaudeTurnSetup {
  instructions(
    request: Omit<DaemonTurnInstructionRequest, 'served'> & {
      readonly cwdRootId: string;
    },
  ): Promise<DaemonTurnInstructions | undefined>;
  memory(
    request: DaemonTurnMemoryRequest,
  ): Promise<DaemonTurnMemory | undefined>;
  readonly bot?: DaemonBotTurnPromptReader;
  movedFolder?(request: {
    readonly scope: WorkerAgentTurnScope;
    readonly harness: string;
    readonly userText: string;
    readonly createdAt: string | undefined;
  }): Promise<RootMigrationNotice | undefined>;
}

export interface DaemonClaudeTurnSetupOptions extends Pick<
  DaemonTurnMemoryPorts,
  'cloud' | 'personalOrgLink'
> {
  readonly dataRoot: string;
  readonly getRepository: () =>
    | Pick<ChatStateV2Repository, 'getState'>
    | undefined;
  readonly turnToolKeys: (
    chat: DaemonTurnToolChat,
  ) => Promise<Iterable<DaemonTurnToolKey>>;
  readonly codeGraphExists?: (chat: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<boolean>;
  readonly readPreferences: () => Promise<PreferencesData> | undefined;
  readonly repoRules: () =>
    | DaemonTurnInstructionPorts['composeRepoRules']
    | undefined;
  readonly replicas: () => DaemonTurnMemoryPorts['replicas'];
  readonly dispatcher: () => Pick<CanopyDispatcher, 'query'>;
  readonly caller: CanopyCallerDescriptor;
  readonly bot?: DaemonBotTurnPromptReader;
  readonly appChatPrompts?: Readonly<
    Partial<Record<WorkerTurnSurface, () => string | Promise<string>>>
  >;
  readonly rootMigration?: () => RootMigration | undefined;
  readonly onError: (error: unknown, context: string) => void;
}

function repositoryLabel(
  project: DaemonTurnProject | undefined,
  selectedRepoId: string = WORKSPACE_ROOT_REPO_ID,
): string | undefined {
  if (!project || project.type === 'cowork') return undefined;
  if (project.type === 'single-repo') return project.repoFolder ?? 'Repository';
  if (selectedRepoId === WORKSPACE_ROOT_REPO_ID)
    return project.hasWorkspaceRootRepo ? WORKSPACE_ROOT_REPO_NAME : undefined;
  return project.repos.find(({ id }) => id === selectedRepoId)?.name;
}

export function createDaemonClaudeTurnSetup(
  options: DaemonClaudeTurnSetupOptions,
): DaemonClaudeTurnSetup {
  const { dataRoot, onError } = options;
  const readPreferences = async (): Promise<PreferencesData> => {
    const read = options.readPreferences();
    if (!read) throw new Error('The preferences are not served.');
    return read;
  };
  const optional = <T>(
    read: () => Promise<T>,
    context: string,
  ): Promise<T | undefined> =>
    Promise.resolve()
      .then(read)
      .catch((error: unknown): undefined => {
        onError(error, `chat-turn-setup:${context}`);
        return undefined;
      });
  const policy = createDaemonLocalMemoryPolicy({ dataRoot });
  const memoryPolicy: DaemonTurnMemoryPorts['memoryPolicy'] = (location) =>
    policy.policy(location);
  const readProject = (
    workspaceId: string,
  ): Promise<DaemonTurnProject | undefined> =>
    readDaemonTurnProject(dataRoot, workspaceId);
  const worktreeSummary = async ({
    workspaceId,
    worktreeId,
  }: WorkerAgentTurnScope): Promise<string | undefined> => {
    const { summary } = CoreWorktreeSummaryGetResultSchema.parse(
      await options.dispatcher().query(
        'core.worktree.summary.get',
        { workspaceId, worktreeId },
        {
          caller: {
            ...options.caller,
            grants: ['core.worktree.read', CORE_SUMMARY_GRANTS.read],
          },
        },
      ),
    );
    return summary?.description?.trim() || undefined;
  };
  const readQueryContext: DaemonTurnMemoryPorts['readQueryContext'] = async (
    scope,
    selectedRepoId,
  ) => {
    const { workspaceId: projectId, worktreeId, chatId } = scope;
    const [state, project, summary] = await Promise.all([
      options
        .getRepository()
        ?.getState({ projectId, worktreeId }, { chatIds: [chatId] }),
      optional(() => readProject(projectId), 'project'),
      optional(() => worktreeSummary(scope), 'worktree-summary'),
    ]);
    const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
    const row = worktreeRowFor(projectId, worktreeId);
    const repoLabel = repositoryLabel(project, selectedRepoId);
    return {
      messages: tab?.messages ?? [],
      description: tab?.description?.trim() || summary || null,
      ...(row &&
        project?.type !== 'cowork' && {
          worktreeName: worktreeNameOf(row),
          branchName: row.branchName,
        }),
      ...(repoLabel !== undefined && { repoLabel }),
    };
  };
  let memory: ReturnType<typeof createDaemonTurnMemory> | undefined;
  const memories = (): ReturnType<typeof createDaemonTurnMemory> => {
    const replicas = options.replicas();
    memory ??= createDaemonTurnMemory({
      dataRoot,
      readPreferences,
      memoryPolicy,
      ...(options.personalOrgLink && {
        personalOrgLink: options.personalOrgLink,
      }),
      ...(replicas && { replicas }),
      ...(options.cloud && { cloud: options.cloud }),
      readQueryContext,
      onError,
    });
    return memory;
  };
  return {
    ...(options.bot && { bot: options.bot }),
    instructions: (request) =>
      optional(async () => {
        const appChat = appChatSurfaceOf(request.scope);
        if (appChat !== null) {
          const prompt = options.appChatPrompts?.[appChat];
          if (!prompt) throw new Error('This chat has no instructions here.');
          return {
            systemPromptAppend: await prompt(),
            globalInstructionsBlock: null,
          };
        }
        const { harness, cwdRootId, scope } = request;
        const { workspaceId, worktreeId } = scope;
        const [project, keys] = await Promise.all([
          optional(() => readProject(workspaceId), 'project'),
          harness === 'opencode' || harness === 'copilot'
            ? undefined
            : optional(
                () =>
                  options.turnToolKeys({
                    projectId: workspaceId,
                    worktreeId,
                    cwdRootId,
                    provider: harness,
                    ...((harness === 'claude' || harness === 'codex') && {
                      loadsMoreTools: true,
                    }),
                  }),
                'tools',
              ),
        ]);
        const cowork = runsInCowork(project, workspaceId, cwdRootId);
        const served = new Set(keys);
        const codeGraph =
          isToldOfCodeGraph(harness) &&
          served.has('query_code_graph') &&
          !cowork;
        const composed = await composeDaemonTurnInstructions(
          {
            ...request,
            served,
            codeGraphExists:
              codeGraph &&
              (await optional(
                async () =>
                  options.codeGraphExists?.({
                    projectId: workspaceId,
                    worktreeId,
                  }),
                'code-graph',
              )) === true,
          },
          {
            readPreferences,
            readProject: () => Promise.resolve(project),
            memoryPolicy,
            composeRepoRules: async (session) =>
              (await options.repoRules()?.(session)) ?? '',
            resolveModelAlias: (model) => modelFacts.resolveModelAlias(model),
            onError,
          },
        );
        return (codeGraph && harness === 'claude') ||
          (harness === 'antigravity' &&
            !cowork &&
            served.has('query_code_graph'))
          ? { ...composed, codeGraph: true }
          : composed;
      }, 'instructions'),
    memory: (request) => optional(() => memories().prepare(request), 'memory'),
    movedFolder: ({ scope, harness, userText, createdAt }) =>
      prepareRootMigrationNotice(
        {
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
          provider: harness,
          userText,
          createdAt: () => Promise.resolve(createdAt),
        },
        {
          migration: () => Promise.resolve(options.rootMigration?.()),
          directory: () => join(dataRoot, ROOT_MIGRATION_CHAT_NOTICES_DIR),
          warn: (_message, error) =>
            onError(error, 'chat-turn-setup:moved-folder'),
        },
      ),
  };
}
