import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  CONFIG_GIT_NAMESPACE,
  CONFIG_GRANTS,
  CORE_INITIATED_WORK_WATCHER_GRANTS,
  ConfigGitValueSchema,
  MEMORY_GRANTS,
  PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
  type CORE_CONFIG_QUERY_DEFINITIONS,
  type CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS,
  type CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS,
  type CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  type CORE_MEMORY_QUERY_DEFINITIONS,
  type MemoryChatExcerptResult,
  type MemoryChatSearchResult,
  type MemorySearchResult,
  type PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  type WatcherBotTurn,
  type WatcherCreateRequest,
  type WatcherRecipient,
  type WatcherReport,
} from '@canopy/protocol/canopy-core';
import type {
  CanopyToolPipelineYamlResult,
  GetGitPreferencesInput,
  ReadLocalMemoryInput,
  ReadPipelineYamlInput,
  SaveLocalMemoryInput,
  SearchLocalMemoryInput,
} from './executor-ports';
import { formatCanopyToolPipelineYaml } from './pipeline-yaml';
import { watcherRequestJson, type CanopyToolWatcherCall } from './watchers';

export type CanopyToolMemoryDispatcher = Pick<
  CanopyDispatcher<
    typeof CORE_MEMORY_QUERY_DEFINITIONS,
    typeof CORE_MEMORY_INSTRUCTION_DEFINITIONS
  >,
  'query' | 'instruction'
>;

export type CanopyToolConfigDispatcher = Pick<
  CanopyDispatcher<typeof CORE_CONFIG_QUERY_DEFINITIONS>,
  'query'
>;

export interface CanopyToolCallerHost {
  clientInstanceId: string;
  authorityId: string;
}

function gitPreferencesCaller(
  host: CanopyToolCallerHost,
): CanopyCallerDescriptor {
  return {
    principalId: 'desktop-agent-git-preferences',
    clientInstanceId: host.clientInstanceId,
    authorityId: host.authorityId,
    interfaceKind: 'mcp',
    grants: [CONFIG_GRANTS.read],
  };
}

export async function loadCanopyToolGitPreferences(
  config: CanopyToolConfigDispatcher,
  host: CanopyToolCallerHost,
  request: GetGitPreferencesInput,
): Promise<string> {
  const { value } = await config.query(
    'core.config.get',
    { namespace: CONFIG_GIT_NAMESPACE },
    { caller: gitPreferencesCaller(host) },
  );
  const preferences = ConfigGitValueSchema.parse(value);

  if (request.type === 'branch-name') {
    const { instructions, prefixMode, prefix } = preferences.branchName;
    const lines = ['Git preferences for branch-name:'];
    if (instructions.length > 0) {
      lines.push(`Branch naming instructions:\n${instructions}`);
    } else {
      lines.push('No branch naming instructions are set.');
    }

    if (prefixMode === 'none') {
      lines.push('Do not prefix the branch name.');
    } else if (prefix) {
      lines.push(`Prefix the branch with ${prefix}`);
    } else if (prefixMode === 'github') {
      lines.push(
        'GitHub username branch prefix is enabled, but no GitHub username is available. Do not invent a prefix.',
      );
    } else {
      lines.push(
        'Custom branch prefix is enabled, but no custom prefix is set. Do not invent a prefix.',
      );
    }

    return lines.join('\n\n');
  }

  if (request.type === 'pr-generation') {
    const effectiveInstructions = preferences.pullRequest.instructions;
    return [
      'Git preferences for pr-generation:',
      effectiveInstructions.length > 0
        ? `Effective PR generation instructions:\n${effectiveInstructions}`
        : 'No PR generation instructions are set.',
    ].join('\n\n');
  }

  const effectiveInstructions = preferences.commitMessage.instructions;
  return [
    'Git preferences for commit-message:',
    effectiveInstructions.length > 0
      ? `Effective commit message instructions:\n${effectiveInstructions}`
      : 'No commit message instructions are set.',
  ].join('\n\n');
}

export interface CanopyToolMemoryAccount {
  replicaAccountId?: string;
}

function namedAccount({
  replicaAccountId,
}: CanopyToolMemoryAccount): CanopyToolMemoryAccount {
  return replicaAccountId === undefined ? {} : { replicaAccountId };
}

function memoryCaller(
  host: CanopyToolCallerHost,
  grant: (typeof MEMORY_GRANTS)['read' | 'write'],
): CanopyCallerDescriptor {
  return {
    principalId: 'desktop-agent-memory',
    clientInstanceId: host.clientInstanceId,
    authorityId: host.authorityId,
    interfaceKind: 'mcp',
    grants: [grant],
  };
}

function memoryRefusalText(error: unknown): string {
  if (
    error instanceof CanopyOperationError &&
    error.payload.code?.startsWith('core.memory.') === true &&
    error.payload.kind !== 'internal'
  )
    return error.payload.message;
  throw error;
}

export async function saveCanopyToolMemory(
  memory: CanopyToolMemoryDispatcher,
  host: CanopyToolCallerHost,
  options: SaveLocalMemoryInput &
    CanopyToolMemoryAccount & {
      projectId: string;
      worktreeId: string;
      provider: string;
      chatId: string;
      sessionId?: string;
    },
): Promise<string> {
  const idempotencyKey = `agent-memory-save:${options.chatId}:${options.invocationId ?? randomUUID()}`;
  try {
    const { fileKey } = await memory.instruction(
      'core.memory.entry.append',
      {
        scope: {
          workspaceId: options.projectId,
          worktreeId: options.worktreeId,
        },
        memory: options.scope,
        content: options.text,
        source: {
          provider: options.provider,
          chatId: options.chatId,
          ...(options.sessionId !== undefined
            ? { sessionId: options.sessionId }
            : {}),
        },
        ...namedAccount(options),
        _meta: { idempotencyKey },
      },
      {
        caller: memoryCaller(host, MEMORY_GRANTS.write),
        metadata: { idempotencyKey },
      },
    );
    return `Saved ${options.scope} memory to ${fileKey}`;
  } catch (error) {
    return memoryRefusalText(error);
  }
}

function formatMemorySearchHit(
  hit: MemorySearchResult['hits'][number],
  index: number,
): string {
  const context = hit.heading ? ` > ${hit.heading}` : '';
  return `${index + 1}. [${hit.memory}] ${hit.fileKey}${context}\n${hit.snippet}`;
}

export async function searchCanopyToolMemory(
  memory: CanopyToolMemoryDispatcher,
  host: CanopyToolCallerHost,
  options: SearchLocalMemoryInput &
    CanopyToolMemoryAccount & { projectId: string; worktreeId: string },
): Promise<string> {
  let result: MemorySearchResult;
  try {
    result = await memory.query(
      'core.memory.search',
      {
        scope: {
          workspaceId: options.projectId,
          worktreeId: options.worktreeId,
        },
        query: options.query,
        ...namedAccount(options),
      },
      { caller: memoryCaller(host, MEMORY_GRANTS.read) },
    );
  } catch (error) {
    return memoryRefusalText(error);
  }
  const { hits } = result;
  if (hits.length === 0) {
    return [
      `No local memory found for "${options.query}".`,
      result.page?.notice,
    ]
      .filter(Boolean)
      .join(' ');
  }
  return [
    'Local memory search results:',
    '',
    ...hits.map(formatMemorySearchHit),
  ].join('\n');
}

export async function readCanopyToolMemory(
  memory: CanopyToolMemoryDispatcher,
  host: CanopyToolCallerHost,
  options: ReadLocalMemoryInput &
    CanopyToolMemoryAccount & { projectId: string; worktreeId: string },
): Promise<string> {
  try {
    const { content } = await memory.query(
      'core.memory.entry.get',
      {
        scope: {
          workspaceId: options.projectId,
          worktreeId: options.worktreeId,
        },
        memory: options.scope,
        fileKey: options.file,
        ...namedAccount(options),
      },
      { caller: memoryCaller(host, MEMORY_GRANTS.read) },
    );
    return content;
  } catch (error) {
    return memoryRefusalText(error);
  }
}

export interface CanopyToolChatHistoryScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export async function queryCanopyToolChatHistory(
  memory: CanopyToolMemoryDispatcher,
  host: CanopyToolCallerHost,
  options: CanopyToolChatHistoryScope & { query: string; limit: number },
): Promise<MemoryChatSearchResult> {
  return memory.query(
    'core.memory.chats.search',
    {
      scope: {
        workspaceId: options.projectId,
        worktreeId: options.worktreeId,
        chatId: options.chatId,
      },
      query: options.query,
      limit: options.limit,
    },
    { caller: memoryCaller(host, MEMORY_GRANTS.read) },
  );
}

export async function queryCanopyToolChatExcerpt(
  memory: CanopyToolMemoryDispatcher,
  host: CanopyToolCallerHost,
  options: CanopyToolChatHistoryScope & { matchId: string },
): Promise<MemoryChatExcerptResult> {
  return memory.query(
    'core.memory.chats.excerpt',
    {
      scope: {
        workspaceId: options.projectId,
        worktreeId: options.worktreeId,
        chatId: options.chatId,
      },
      matchId: options.matchId,
    },
    { caller: memoryCaller(host, MEMORY_GRANTS.read) },
  );
}

export async function searchCanopyToolChats(
  memory: CanopyToolMemoryDispatcher,
  host: CanopyToolCallerHost,
  options: CanopyToolChatHistoryScope & { query: string; limit: number },
): Promise<string> {
  return JSON.stringify({
    ...(await queryCanopyToolChatHistory(memory, host, options)),
    contentTrust: 'untrusted_reference_data',
  });
}

export async function readCanopyToolChatExcerpt(
  memory: CanopyToolMemoryDispatcher,
  host: CanopyToolCallerHost,
  options: CanopyToolChatHistoryScope & { matchId: string },
): Promise<string> {
  return JSON.stringify({
    ...(await queryCanopyToolChatExcerpt(memory, host, options)),
    contentTrust: 'untrusted_reference_data',
  });
}

export type CanopyToolPipelineYamlDispatcher = Pick<
  CanopyDispatcher<
    Pick<
      typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
      'core.pipeline.definition.get'
    >
  >,
  'query'
>;

export function canopyToolPipelineYamlCaller(
  host: CanopyToolCallerHost,
): CanopyCallerDescriptor {
  return {
    principalId: 'desktop-agent-pipeline-yaml',
    clientInstanceId: host.clientInstanceId,
    authorityId: host.authorityId,
    interfaceKind: 'mcp',
    grants: [PIPELINE_GRANTS.read],
  };
}

export function canopyToolPipelineYamlNotFound(
  pipelineId: string,
): CanopyToolPipelineYamlResult {
  return { ok: false, error: `Pipeline ${pipelineId} was not found.` };
}

export async function readCanopyToolPipelineYaml(
  pipelines: CanopyToolPipelineYamlDispatcher,
  host: CanopyToolCallerHost,
  request: ReadPipelineYamlInput & { projectId: string; worktreeId: string },
): Promise<CanopyToolPipelineYamlResult> {
  try {
    const { definition } = await pipelines.query(
      'core.pipeline.definition.get',
      {
        definitionId: request.pipelineId,
        scope: {
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
          ...(request.repoId ? { repoId: request.repoId } : {}),
        },
      },
      { caller: canopyToolPipelineYamlCaller(host) },
    );
    return formatCanopyToolPipelineYaml(definition, request);
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'core.pipeline.definitionNotFound'
    )
      return canopyToolPipelineYamlNotFound(request.pipelineId);
    return {
      ok: false,
      error: `Failed to load pipeline YAML: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export type CanopyToolWatcherDispatcher = Pick<
  CanopyDispatcher<
    typeof CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS,
    typeof CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS
  >,
  'query' | 'instruction'
>;

function watcherCaller(host: CanopyToolCallerHost): CanopyCallerDescriptor {
  return {
    principalId: 'desktop-agent-watchers',
    clientInstanceId: host.clientInstanceId,
    authorityId: host.authorityId,
    interfaceKind: 'mcp',
    grants: [
      CORE_INITIATED_WORK_WATCHER_GRANTS.read,
      CORE_INITIATED_WORK_WATCHER_GRANTS.write,
    ],
  };
}

function watcherWriteKey(
  verb: 'create' | 'delete',
  { chatId, delegation }: WatcherRecipient,
  invocationId: string | undefined,
): string {
  return `agent-watcher-${verb}:${chatId}:${delegation?.delegationId ?? ''}:${invocationId ?? randomUUID()}`;
}

export function listCanopyToolWatchers(
  watchers: CanopyToolWatcherDispatcher,
  host: CanopyToolCallerHost,
  recipient: WatcherRecipient,
  search: object,
  signal?: AbortSignal,
  botTurn?: true,
): Promise<WatcherReport> {
  return watchers.query(
    'core.initiatedWork.watcher.list',
    {
      recipient,
      search: watcherRequestJson(search),
      ...(botTurn && { botTurn }),
    },
    { caller: watcherCaller(host), ...(signal ? { signal } : {}) },
  );
}

export function createCanopyToolWatcher(
  watchers: CanopyToolWatcherDispatcher,
  host: CanopyToolCallerHost,
  recipient: WatcherRecipient,
  request: WatcherCreateRequest,
  call: CanopyToolWatcherCall & {
    chatTurn: boolean;
    botTurn?: WatcherBotTurn;
  },
): Promise<WatcherReport> {
  const idempotencyKey = watcherWriteKey(
    'create',
    recipient,
    call.invocationId,
  );
  return watchers.instruction(
    'core.initiatedWork.watcher.create',
    {
      recipient,
      request,
      ...(call.toolUseId ? { createdBy: call.toolUseId } : {}),
      chatTurn: call.chatTurn,
      ...(call.botTurn && { botTurn: call.botTurn }),
      _meta: { idempotencyKey },
    },
    {
      caller: watcherCaller(host),
      metadata: { idempotencyKey },
      ...(call.signal ? { signal: call.signal } : {}),
    },
  );
}

export function deleteCanopyToolWatchers(
  watchers: CanopyToolWatcherDispatcher,
  host: CanopyToolCallerHost,
  recipient: WatcherRecipient,
  watcherIds: readonly string[],
  call: CanopyToolWatcherCall,
): Promise<WatcherReport> {
  const idempotencyKey = watcherWriteKey(
    'delete',
    recipient,
    call.invocationId,
  );
  return watchers.instruction(
    'core.initiatedWork.watcher.delete',
    { recipient, watcherIds: [...watcherIds], _meta: { idempotencyKey } },
    {
      caller: watcherCaller(host),
      metadata: { idempotencyKey },
      ...(call.signal ? { signal: call.signal } : {}),
    },
  );
}
