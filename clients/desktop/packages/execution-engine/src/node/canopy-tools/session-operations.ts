/**
 * The Canopy tool session callbacks that only call core operations
 * (CAN-9911 A8-2): GetGitPreferences, the memory tools and the chat history
 * tools. A host passes its dispatchers and the caller identity it runs them
 * as; it must narrow each dispatcher to the tool family's CAN-4125
 * operations, as Electron main does with `activeAgentCoreOperations`. Each
 * call already carries only its own operation's grant.
 */
import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  CONFIG_GIT_NAMESPACE,
  CONFIG_GRANTS,
  ConfigGitValueSchema,
  MEMORY_GRANTS,
  type CanopyCallerDescriptor,
  type CORE_CONFIG_QUERY_DEFINITIONS,
  type CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  type CORE_MEMORY_QUERY_DEFINITIONS,
  type MemoryChatExcerptResult,
  type MemoryChatSearchResult,
  type MemorySearchResult,
} from '@canopy/protocol/canopy-core';
import type {
  GetGitPreferencesInput,
  ReadLocalMemoryInput,
  SaveLocalMemoryInput,
  SearchLocalMemoryInput,
} from './executor-ports';

/** The memory and chat history operations the memory tools call. */
export type CanopyToolMemoryDispatcher = Pick<
  CanopyDispatcher<
    typeof CORE_MEMORY_QUERY_DEFINITIONS,
    typeof CORE_MEMORY_INSTRUCTION_DEFINITIONS
  >,
  'query' | 'instruction'
>;

/** The config read GetGitPreferences calls. */
export type CanopyToolConfigDispatcher = Pick<
  CanopyDispatcher<typeof CORE_CONFIG_QUERY_DEFINITIONS>,
  'query'
>;

/** Who the host runs the tools' operations as. */
export interface CanopyToolCallerHost {
  clientInstanceId: string;
  authorityId: string;
}

/** GetGitPreferences reads as its own principal, with only the config read grant (CAN-5992). */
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

/** The memory tools act as their own principal, each call with only its operation's grant (CAN-5993). */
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

/** The text of a core refusal the tools showed before (CAN-5993); else rethrows. */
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
  options: SaveLocalMemoryInput & {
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
  options: SearchLocalMemoryInput & { projectId: string; worktreeId: string },
): Promise<string> {
  let hits: MemorySearchResult['hits'];
  try {
    ({ hits } = await memory.query(
      'core.memory.search',
      {
        scope: {
          workspaceId: options.projectId,
          worktreeId: options.worktreeId,
        },
        query: options.query,
      },
      { caller: memoryCaller(host, MEMORY_GRANTS.read) },
    ));
  } catch (error) {
    return memoryRefusalText(error);
  }
  if (hits.length === 0) {
    return `No local memory found for "${options.query}".`;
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
  options: ReadLocalMemoryInput & { projectId: string; worktreeId: string },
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

/** SearchChats' text: the matches, marked as untrusted reference data. */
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

/** ReadChatExcerpt's text: the excerpt, marked as untrusted reference data. */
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
