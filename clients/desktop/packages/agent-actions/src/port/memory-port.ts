import type {
  MemorySearchResult,
  MemoryEntryGetResult,
} from '@canopy/protocol/canopy-core';
import {
  agentActionIdempotencyKey,
  runIdempotentWrite,
} from '../action-support';
import type { AgentActionReceiptStore } from '../receipts';
import type { AgentActionCall } from '../surface/family';
import type { AgentActionToolResult } from '../tools/definition';
import type {
  AgentMemoryScope,
  ReadMemoryInput,
  SaveMemoryInput,
  SearchMemoryInput,
} from '../tools/memory';
import { AgentPortError } from './environment-port';

export interface AgentMemorySearchHit {
  memory: AgentMemoryScope;
  fileKey: string;
  heading: string | null;
  snippet: string;
}

export interface AgentMemoryPort<H> {
  saveManagesIdempotency?: true;
  searchPage?(
    input: SearchMemoryInput,
    call: AgentActionCall<H>,
  ): Promise<MemorySearchResult>;
  readPage?(
    input: ReadMemoryInput,
    call: AgentActionCall<H>,
  ): Promise<MemoryEntryGetResult>;
  save(
    input: {
      memory: AgentMemoryScope;
      text: string;
      idempotencyKey: string;
    },
    call: AgentActionCall<H>,
  ): Promise<{ memory: AgentMemoryScope; fileKey: string }>;
  search(
    query: string,
    call: AgentActionCall<H>,
  ): Promise<readonly AgentMemorySearchHit[]>;
  read(
    input: { memory: AgentMemoryScope; fileKey: string },
    call: AgentActionCall<H>,
  ): Promise<string>;
}

export interface AgentActionMemoryTools<H> {
  save(
    input: SaveMemoryInput,
    call: AgentActionCall<H>,
  ): Promise<AgentActionToolResult>;
  search(
    input: SearchMemoryInput,
    call: AgentActionCall<H>,
  ): Promise<AgentActionToolResult>;
  read(
    input: ReadMemoryInput,
    call: AgentActionCall<H>,
  ): Promise<AgentActionToolResult>;
}

function refusal(error: unknown, fallback: string): AgentActionToolResult {
  return {
    text: error instanceof AgentPortError ? error.message : fallback,
    isError: true,
  };
}

function formatHit(hit: AgentMemorySearchHit, index: number): string {
  const context = hit.heading ? ` > ${hit.heading}` : '';
  return `${index + 1}. [${hit.memory}] ${hit.fileKey}${context}\n${hit.snippet}`;
}

export function createMemoryTools<H>(options: {
  port: AgentMemoryPort<H>;
  receipts: AgentActionReceiptStore<H>;
}): AgentActionMemoryTools<H> {
  const { port, receipts } = options;
  return {
    save: async (input, call) => {
      const idempotencyKey = agentActionIdempotencyKey(
        'save_memory',
        call,
        input,
      );
      try {
        const write = async (): Promise<AgentActionToolResult> => {
          const saved = await port.save(
            { memory: input.scope, text: input.text, idempotencyKey },
            call,
          );
          return { text: `Saved ${saved.memory} memory to ${saved.fileKey}` };
        };
        if (port.saveManagesIdempotency) return await write();
        return await runIdempotentWrite({
          receipts,
          limits: null,
          kind: 'save_memory',
          call,
          idempotencyKey,
          payload: input,
          prepare: () =>
            Promise.resolve({
              ok: true,
              parentDepth: 0,
              write,
            }),
        });
      } catch (error) {
        return refusal(error, 'Memory could not be saved. Try again.');
      }
    },
    search: async (input, call) => {
      try {
        if (port.searchPage)
          return { text: JSON.stringify(await port.searchPage(input, call)) };
        const hits = await port.search(input.query, call);
        if (hits.length === 0) {
          return { text: `No memory found for "${input.query}".` };
        }
        return {
          text: ['Memory search results:', '', ...hits.map(formatHit)].join(
            '\n',
          ),
        };
      } catch (error) {
        return refusal(error, 'Memory could not be searched. Try again.');
      }
    },
    read: async (input, call) => {
      try {
        if (port.readPage)
          return { text: JSON.stringify(await port.readPage(input, call)) };
        return {
          text: await port.read(
            { memory: input.scope, fileKey: input.file },
            call,
          ),
        };
      } catch (error) {
        return refusal(error, 'Memory could not be read. Try again.');
      }
    },
  };
}
