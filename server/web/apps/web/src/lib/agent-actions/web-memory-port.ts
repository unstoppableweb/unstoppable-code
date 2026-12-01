import 'server-only';
import {
  AgentPortError,
  type AgentMemoryPort,
  type AgentMemorySearchHit,
} from '@canopy/agent-actions';
import {
  CORE_MEMORY_QUERY_DEFINITIONS as Q,
  CORE_MEMORY_INSTRUCTION_DEFINITIONS as I,
  type MemoryScopeKind,
} from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  observeCloudMemoryOperation,
  type CloudMemoryOperation,
} from '@/lib/memory-sync/cloud-memory-telemetry';
import { callWebCoreOperation } from '@/lib/web-core/in-process';
import { WebCoreError } from '@/lib/web-core/operations';
import { authorizedCloudReadAdmission } from '@/lib/memory-sync/cloud-read-admission';
import { authorizedCloudWriteScopes } from '@/lib/memory-sync/cloud-write-admission';
import { webAgentCoreSession } from './agent-core-session';
import type { WebAgentActionHost } from './host-context';

/** Discovery has the same policy as calls; errors withhold every memory tool. */
export async function webMemoryReadsAvailable(
  host: WebAgentActionHost,
): Promise<boolean> {
  try {
    await authorizedCloudReadAdmission(
      await webAgentCoreSession(host),
      host.scope,
    );
    return true;
  } catch {
    return false;
  }
}

export async function webMemoryWritesAvailable(
  host: WebAgentActionHost,
): Promise<boolean> {
  try {
    await authorizedCloudWriteScopes(
      await webAgentCoreSession(host),
      host.scope,
    );
    return true;
  } catch {
    return false;
  }
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WebCoreError)
      throw new AgentPortError(
        error.payload.kind === 'not_found' ? 'not_found' : 'missing_capability',
        error.payload.message,
      );
    throw new AgentPortError(
      'missing_capability',
      'Cloud memory is unavailable.',
    );
  }
}

/**
 * The web core never serves a Bot's memory (BOTS-25), so a `bot` result is
 * refused here instead of reaching a cloud chat's agent.
 */
function agentMemory(memory: MemoryScopeKind): 'user' | 'workspace' {
  if (memory === 'bot')
    throw new AgentPortError(
      'missing_capability',
      'Cloud memory is unavailable.',
    );
  return memory;
}

/** Observe the attempt around dispatch, including availability refusals. */
function memoryCall<T>(
  host: WebAgentActionHost,
  operation: CloudMemoryOperation,
  inputBytes: number,
  run: (session: WebCoreSession) => Promise<T>,
): Promise<T> {
  return guarded(async () => {
    const session = await webAgentCoreSession(host);
    return observeCloudMemoryOperation({
      operation,
      session,
      scope: host.scope,
      inputBytes,
      run: () => run(session),
    });
  });
}

/** Both engine paths use this port through the existing session MCP surface. */
export function createWebMemoryPort(): AgentMemoryPort<WebAgentActionHost> {
  return {
    // The web core authorizes before its durable receipt, on every retry.
    saveManagesIdempotency: true,
    save: (input, call) =>
      memoryCall(
        call.host,
        'save',
        Buffer.byteLength(input.text),
        async (session) => {
          const saved = await callWebCoreOperation(
            session,
            'core.memory.entry.append',
            {
              scope: call.host.scope,
              memory: input.memory,
              content: input.text,
              source: { provider: 'cloud', chatId: call.host.chat.chatId },
              _meta: { idempotencyKey: input.idempotencyKey },
            },
            I['core.memory.entry.append'].result,
          );
          return { memory: agentMemory(saved.memory), fileKey: saved.fileKey };
        },
      ),
    searchPage: (input, call) =>
      memoryCall(
        call.host,
        'search',
        Buffer.byteLength(input.query),
        (session) =>
          callWebCoreOperation(
            session,
            'core.memory.search',
            { ...input, scope: call.host.scope },
            Q['core.memory.search'].result,
          ),
      ),
    readPage: (input, call) =>
      memoryCall(call.host, 'read', 0, (session) =>
        callWebCoreOperation(
          session,
          'core.memory.entry.get',
          {
            scope: call.host.scope,
            memory: input.scope,
            fileKey: input.file,
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          },
          Q['core.memory.entry.get'].result,
        ),
      ),
    search: async (query, call) =>
      memoryCall(
        call.host,
        'search',
        Buffer.byteLength(query),
        async (session) => {
          const result = await callWebCoreOperation(
            session,
            'core.memory.search',
            { scope: call.host.scope, query },
            Q['core.memory.search'].result,
          );
          return result.hits.map(
            (hit): AgentMemorySearchHit => ({
              ...hit,
              memory: agentMemory(hit.memory),
            }),
          );
        },
      ),
    read: async (input, call) =>
      memoryCall(call.host, 'read', 0, async (session) => {
        const result = await callWebCoreOperation(
          session,
          'core.memory.entry.get',
          { ...input, scope: call.host.scope },
          Q['core.memory.entry.get'].result,
        );
        return result.content;
      }),
  };
}
