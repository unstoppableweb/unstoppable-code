import type {
  McpQuestion,
  McpQuestionAnswer,
} from '@canopy/agent-transcript/chat-state/types';
import type { CanopyInjectedToolKey } from '../../lib/canopy-injected-tools';
import type { ScriptStartedEvent } from '../../execution-types';
import type { LedgerToolsRuntime } from '../ledger-tools/runtime';
import type { z } from 'zod/v4';
import type { CanopyToolWatcherPort } from './watchers';
import type {
  getFileCommentsSchema,
  readPipelineYamlSchema,
  showFilesSchema,
} from './input-schemas';

export interface CanopyToolTextResult {
  text: string;
  isError?: boolean;
  imageDataUrl?: string;
}

export interface CanopyToolExecutorContext {
  toolUseId?: string;
  toolUseIdStable?: boolean;
  codexCallId?: string;
  signal?: AbortSignal;
  imageBudgetBytes?: number;
  invocationId?: string;
}

export interface GetScriptOutputInput {
  scriptId: string;
  repo?: string;
  maxLines?: number;
}

export interface GetGitPreferencesInput {
  type: 'branch-name' | 'pr-generation' | 'commit-message';
}

export interface SaveLocalMemoryInput {
  text: string;
  scope: 'user' | 'workspace';
  invocationId?: string;
}

export interface SearchLocalMemoryInput {
  query: string;
}

export interface ReadLocalMemoryInput {
  scope: 'user' | 'workspace';
  file: string;
}

export type ReadPipelineYamlInput = z.output<typeof readPipelineYamlSchema>;

export type ShowFilesInputFile = z.output<
  typeof showFilesSchema
>['files'][number];

export type GetFileCommentsInput = z.output<typeof getFileCommentsSchema>;

export interface CanopyToolScriptOutputSnapshot {
  found: boolean;
  scriptKey?: string;
  label?: string;
  invocation?: ScriptStartedEvent['invocation'];
  humanStatus?: string;
  lines: string[];
  error?: string;
}

export interface CanopyToolPipelineYamlResult {
  ok: boolean;
  text?: string;
  error?: string;
}

export interface CanopyToolShowFilesResult {
  opened: number;
  presentation?: string;
}

export type AcceptUserAnswer = () => Promise<(() => Promise<void>) | null>;

export type RequestUserAnswers = (
  questions: McpQuestion[],
  options?: { toolUseId?: string; signal?: AbortSignal },
  accept?: AcceptUserAnswer,
) => Promise<McpQuestionAnswer[]>;

export interface CanopyToolExecutorRuntime {
  requestUserAnswers?: RequestUserAnswers;
  loadScriptOutput?: (
    request: GetScriptOutputInput,
  ) => Promise<CanopyToolScriptOutputSnapshot>;
  readWatcherOutput?: (scriptId: string, maxLines: number) => Promise<string>;
  loadGitPreferences?: (request: GetGitPreferencesInput) => Promise<string>;
  saveLocalMemory?: (request: SaveLocalMemoryInput) => Promise<string>;
  searchLocalMemory?: (request: SearchLocalMemoryInput) => Promise<string>;
  readLocalMemory?: (request: ReadLocalMemoryInput) => Promise<string>;
  searchChats?: (request: { query: string; limit: number }) => Promise<string>;
  readChatExcerpt?: (request: { matchId: string }) => Promise<string>;
  loadPipelineYaml?: (
    request: ReadPipelineYamlInput,
  ) => Promise<CanopyToolPipelineYamlResult>;
  showFiles?: (
    files: ShowFilesInputFile[],
    options?: { signal?: AbortSignal },
  ) => Promise<CanopyToolShowFilesResult>;
  getFileComments?: (request: { threadId?: string }) => Promise<{
    ok: boolean;
    text: string;
    error?: string;
  }>;
  respondToFileComment?: (request: {
    threadId: string;
    body: string;
    resolve: boolean;
  }) => Promise<{
    ok: boolean;
    resolved: boolean;
    error?: string;
    store?: 'file' | 'review' | 'plan';
  }>;
  ledgerRuntime?: LedgerToolsRuntime;
  watchers?: CanopyToolWatcherPort;
}

export interface CanopyToolHostFamilies {
  execute(
    key: CanopyInjectedToolKey,
    rawArgs: unknown,
    context: CanopyToolExecutorContext | undefined,
  ): Promise<CanopyToolTextResult> | undefined;
}

export interface CanopyToolExecutorPorts {
  runtime: CanopyToolExecutorRuntime;
  hostFamilies?: CanopyToolHostFamilies;
}
