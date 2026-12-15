/**
 * Ports of the daemon-resident Canopy tool executor (CAN-9911 A8).
 *
 * The executor runs one Canopy-injected tool call over these ports and
 * nothing else: it reaches no Electron object, window, desktop runtime or
 * desktop tool definition. Each host binds them for one call. Electron main
 * binds every family it serves today; core-daemon binds only the families
 * resident there, and every other family fails closed as unavailable. A port
 * is never a request/response callback into Electron main.
 */
import type {
  McpQuestion,
  McpQuestionAnswer,
} from '@canopy/agent-transcript/chat-state/types';
import type { CanopyInjectedToolKey } from '../../lib/canopy-injected-tools';
import type { ScriptStartedEvent } from '../../execution-types';
import type { LedgerToolsRuntime } from '../ledger-tools/runtime';
import type { z } from 'zod/v4';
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
  /** `toolUseId` is the provider's own id for the call, not a transport stand-in. */
  toolUseIdStable?: boolean;
  codexCallId?: string;
  signal?: AbortSignal;
  imageBudgetBytes?: number;
  /**
   * The exact provider invocation identity (a Claude tool_use ID or a Codex
   * thread/turn/call ID), stable across retries and replays of one call.
   * Ledger commands derive their idempotency key from it.
   */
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
  /** The provider's call identity; the save's idempotency key derives from it. */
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

/** The fields of a persisted script output the executor reports. */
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

/** The fields of a ShowFiles presentation result the executor reads. */
export interface CanopyToolShowFilesResult {
  opened: number;
  presentation?: string;
}

/**
 * The per-call callbacks of the resident families. Every member is optional:
 * a host that cannot serve a family leaves it out and the tool reports that
 * it is unavailable in this chat.
 */
export interface CanopyToolExecutorRuntime {
  requestUserAnswers?: (
    questions: McpQuestion[],
    options?: { toolUseId?: string; signal?: AbortSignal },
  ) => Promise<McpQuestionAnswer[]>;
  loadScriptOutput?: (
    request: GetScriptOutputInput,
  ) => Promise<CanopyToolScriptOutputSnapshot>;
  /**
   * Reads a `watcher:` script id's output for the chat's durable watcher
   * destination; absent when the chat has none.
   */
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
    /** Which store the resolved thread lives in, when the reply succeeds. */
    store?: 'file' | 'review' | 'plan';
  }>;
  /**
   * The session's Ledger tools, present only when the session passed the
   * Ledger exposure gate at start. Absent, the Ledger tools answer that the
   * Ledger is unavailable.
   */
  ledgerRuntime?: LedgerToolsRuntime;
}

/**
 * Families that are not resident in the executor yet. A host that serves
 * one returns its result; returning `undefined` (or binding no port) leaves
 * the tool unavailable. Electron main binds every family it serves today;
 * core-daemon binds none until each family's runtime is daemon-resident.
 */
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
