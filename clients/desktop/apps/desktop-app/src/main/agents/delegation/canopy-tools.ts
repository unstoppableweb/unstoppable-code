import { type ManagedDelegationSurface } from '@canopy/protocol/delegation';
import { type CanopyInjectedToolKey } from '@canopy/execution-engine/lib/canopy-injected-tools';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { type CanopyInjectedToolTextResult } from '../../canopy-tools/core';
import { buildDelegateDeferredToolsGuidance } from '../../canopy-tools/prompting';
import type { AgentInterfacePort } from '../agent-interface-port';
import { rootChatAddressPrompt } from '@canopy/desktop-shared/lib/chat-address-prompt';
import type { ProjectChatAddress } from '@canopy/desktop-shared/lib/project-discovery';
import type { BotChatAddress } from '@canopy/desktop-shared/lib/bot-discovery';
import type { DelegateDeferredToolsSource } from './delegate-deferred-tools';

export const DELEGATE_SCRIPT_ACTION_TYPES = [
  'worktree.list_scripts',
  'worktree.run_script',
] as const;

const DELEGATE_WATCHER_TOOLS: ReadonlySet<CanopyInjectedToolKey> =
  new Set<CanopyInjectedToolKey>([
    'search_watchers',
    'setup_watchers',
    'watch_github_items',
    'watch_command',
    'schedule_wakeup',
    'delete_watchers',
  ]);

export interface DelegateCanopyToolScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly delegationId: string;
  readonly surface?: ManagedDelegationSurface;
  readonly delegationDescription?: string;
  readonly delegationDepth?: number;
  readonly provider:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode';
  readonly isolated: boolean;
  readonly parentCwd: string;
  readonly executionCwd: string;
  readonly codeGraphAvailable: boolean;
  readonly deferredTools?: DelegateDeferredToolsSource;
  readonly interfaces: () => AgentInterfacePort;
  readonly authorizeCommand: (
    command: string,
    callId: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
}

export interface DelegateCanopyTool {
  readonly key: CanopyInjectedToolKey;
  readonly name: string;
  readonly codexName: string;
  readonly description: string;
  readonly inputSchema: JsonValue;
  readonly readOnly: boolean;
}

export type DelegateCanopyToolAuthorizer = (
  tool: string,
  readOnly: boolean,
  callId: string,
  signal?: AbortSignal,
) => Promise<boolean>;

export interface DelegateCanopyToolCallContext {
  readonly callId: string;
  readonly signal?: AbortSignal;
}

export interface DelegateCanopyTools {
  readonly tools: readonly DelegateCanopyTool[];
  readonly isolated: boolean;
  readonly rootAddress: ProjectChatAddress | BotChatAddress;
  readonly surface: ManagedDelegationSurface;
  toolForClaudeName(name: string): DelegateCanopyTool | undefined;
  toolForCodexName(name: string): DelegateCanopyTool | undefined;
  authorize(
    tool: DelegateCanopyTool,
    context: DelegateCanopyToolCallContext,
  ): Promise<boolean>;
  run(
    tool: DelegateCanopyTool,
    input: unknown,
    context: DelegateCanopyToolCallContext,
  ): Promise<CanopyInjectedToolTextResult>;
  execute(
    tool: DelegateCanopyTool,
    input: unknown,
    context: DelegateCanopyToolCallContext,
  ): Promise<CanopyInjectedToolTextResult>;
}

export function delegateAppToolGuidance(
  appTools: DelegateCanopyTools | undefined,
  harness:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode',
): string {
  if (!appTools?.tools.length) return '';
  if (appTools.surface !== 'worktree-chat') {
    const keys = new Set(appTools.tools.map((tool) => tool.key));
    const capabilities = [
      keys.has('save_memory') ||
      keys.has('search_memory') ||
      keys.has('read_memory')
        ? 'saved memory'
        : undefined,
      keys.has('get_script_output') ? 'WatchCommand output' : undefined,
      keys.has('read_pipeline_yaml') ? 'pipeline definitions' : undefined,
      keys.has('get_file_comments') ? 'file and plan comments' : undefined,
    ].filter((capability): capability is string => capability !== undefined);
    const watches = appTools.tools.some((tool) =>
      DELEGATE_WATCHER_TOOLS.has(tool.key),
    );
    const hasDeferredTools = appTools.tools.some(
      (tool): boolean =>
        tool.key === 'search_deferred_tools' ||
        tool.key === 'load_deferred_tools',
    );
    return `\nApp tools from the parent project are available: ${appTools.tools.map((tool) => (harness === 'codex' ? tool.codexName : tool.name)).join(', ')}. Use them for this project's ${capabilities.join(', ')}.${watches ? ' Watchers and wakeups you create notify this delegated task, never the parent chat; a notification resumes your active run, so end your run after registering one instead of waiting.' : ''} Each call follows the parent's approval policy. ${rootChatAddressPrompt(appTools.rootAddress)}${hasDeferredTools ? ` ${buildDelegateDeferredToolsGuidance(harness === 'antigravity' || harness === 'cursor' || harness === 'copilot' || harness === 'opencode' ? 'claude' : harness)}` : ''}`;
  }
  const names = appTools.tools.map((tool) =>
    harness === 'codex' ? tool.codexName : tool.name,
  );
  const runsScripts = appTools.tools.some(
    (tool) => tool.key === 'dispatch_action',
  );
  const watches = appTools.tools.some((tool) =>
    DELEGATE_WATCHER_TOOLS.has(tool.key),
  );
  const hasDeferredTools = appTools.tools.some(
    (tool): boolean =>
      tool.key === 'search_deferred_tools' ||
      tool.key === 'load_deferred_tools',
  );
  return `\nApp tools from the parent project are available: ${names.join(', ')}. Use them for this project's saved memory, script output, pipeline definitions, review comments, and code graph${runsScripts ? ", and to list or run the parent worktree's configured scripts" : ''}.${appTools.isolated ? " Script output, review comments, and the code graph describe the parent's worktree, which can differ from this checkout." : ''}${watches ? ' Watchers and wakeups you create notify this delegated task, not the parent chat: a notification resumes you by steering your active run or starting a follow-up run, so end your run after registering one instead of waiting.' : ''} Each call follows the parent's approval policy. ${rootChatAddressPrompt(appTools.rootAddress)}${hasDeferredTools ? ` ${buildDelegateDeferredToolsGuidance(harness === 'antigravity' || harness === 'cursor' || harness === 'copilot' || harness === 'opencode' ? 'claude' : harness)}` : ''}`;
}
