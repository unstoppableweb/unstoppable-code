import { randomUUID } from 'node:crypto';
import {
  readBotChatMemoryInputSchema,
  saveBotChatMemoryInputSchema,
  searchMemoryInputSchema,
} from '@canopy/agent-actions';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  MEMORY_GRANTS,
  type CanopyCallerDescriptor,
  type MemorySearchResult,
} from '@canopy/protocol/canopy-core';
import type { AppAdvisorMemoryToolKey } from '@canopy/desktop-shared/lib/app-advisor-tools';
import { activeAgentCoreOperations } from '../canopy-tools/active-agent-core-operations';
import type { CanopyInjectedToolTextResult } from '../canopy-tools/core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';

export interface BotChatMemoryCall {
  projectId: string;
  worktreeId: string;
  chatId: string;
  provider: string;
  invocationId?: string;
}

function executorCaller(
  chatId: string,
  grant: CanopyCallerDescriptor['grants'][number],
): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: `agent-action:${chatId}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'mcp',
    grants: [grant],
  };
}

function refusal(error: unknown): CanopyInjectedToolTextResult {
  if (
    error instanceof CanopyOperationError &&
    error.payload.code?.startsWith('core.memory.') === true &&
    error.payload.kind !== 'internal'
  )
    return { text: error.payload.message, isError: true };
  throw error;
}

const TOOL_NAMES: Record<AppAdvisorMemoryToolKey, string> = {
  save_memory: 'SaveMemory',
  search_memory: 'SearchMemory',
  read_memory: 'ReadMemory',
};

function invalid(key: AppAdvisorMemoryToolKey): CanopyInjectedToolTextResult {
  return { text: `Invalid arguments for ${TOOL_NAMES[key]}.`, isError: true };
}

function formatHit(
  hit: MemorySearchResult['hits'][number],
  index: number,
): string {
  const context = hit.heading ? ` > ${hit.heading}` : '';
  const label =
    hit.projectId === undefined
      ? hit.memory
      : `project ${hit.projectId}, read-only`;
  return `${index + 1}. [${label}] ${hit.fileKey}${context}\n${hit.snippet}`;
}

export async function runBotChatMemoryTool(
  key: AppAdvisorMemoryToolKey,
  rawArgs: unknown,
  call: BotChatMemoryCall,
): Promise<CanopyInjectedToolTextResult> {
  const scope = { workspaceId: call.projectId, worktreeId: call.worktreeId };
  const memory = activeAgentCoreOperations('memory');
  try {
    if (key === 'save_memory') {
      const parsed = saveBotChatMemoryInputSchema.safeParse(rawArgs);
      if (!parsed.success) return invalid(key);
      const idempotencyKey = `agent-memory-save:${call.chatId}:${call.invocationId ?? randomUUID()}`;
      const { fileKey } = await memory.instruction(
        'core.memory.entry.append',
        {
          scope,
          memory: parsed.data.scope,
          content: parsed.data.text,
          source: { provider: call.provider, chatId: call.chatId },
          _meta: { idempotencyKey },
        },
        {
          caller: executorCaller(call.chatId, MEMORY_GRANTS.write),
          metadata: { idempotencyKey },
        },
      );
      return { text: `Saved ${parsed.data.scope} memory to ${fileKey}` };
    }
    if (key === 'search_memory') {
      const parsed = searchMemoryInputSchema.safeParse(rawArgs);
      if (!parsed.success) return invalid(key);
      const { hits } = await memory.query(
        'core.memory.search',
        { scope, query: parsed.data.query },
        { caller: executorCaller(call.chatId, MEMORY_GRANTS.read) },
      );
      if (hits.length === 0)
        return { text: `No memory found for "${parsed.data.query}".` };
      return {
        text: ['Memory search results:', '', ...hits.map(formatHit)].join('\n'),
      };
    }
    const parsed = readBotChatMemoryInputSchema.safeParse(rawArgs);
    if (!parsed.success) return invalid(key);
    const { scope: memoryScope, project, file } = parsed.data;
    const { content } = await memory.query(
      'core.memory.entry.get',
      memoryScope === 'project'
        ? { scope, memory: 'workspace', projectId: project, fileKey: file }
        : { scope, memory: memoryScope, fileKey: file },
      { caller: executorCaller(call.chatId, MEMORY_GRANTS.read) },
    );
    return { text: content };
  } catch (error) {
    return refusal(error);
  }
}
