import type { ClaudeModSurfaceCommandArgs } from '../extension-ui';

export type ClaudeModPluginStatus =
  | 'allowed'
  | 'changed'
  | 'not-allowed'
  | 'unavailable';

export interface ClaudeModPluginState {
  readonly pluginId: string;
  readonly status: ClaudeModPluginStatus;
  readonly contentDigest?: string;
  readonly details?: ClaudeModPluginDetailsTarget;
}

export interface ClaudeModPluginDetailsTarget {
  readonly marketplaceId: string;
  readonly pluginName: string;
}

export interface ClaudeModsChatContext {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly repoId?: string;
}

export interface ClaudeProjectServers {
  readonly pluginId: string;
  readonly folder: string;
  readonly project?: string;
  readonly contentDigest: string;
  readonly servers: readonly {
    readonly name: string;
    readonly command?: string;
    readonly helper?: string;
  }[];
  readonly runsHooks: boolean;
  readonly available: boolean;
  readonly answer: 'none' | 'changed' | 'allowed' | 'refused';
}

export interface AgentSettingsFile {
  readonly path: string;
  readonly fingerprint: string;
  readonly kind: 'new' | 'changed' | 'removed';
}

export interface AgentSettingsQuestion {
  readonly files: readonly AgentSettingsFile[];
  readonly unsearched: boolean;
  readonly project?: string;
  readonly waitingMessageId?: string;
}

export interface ClaudeModsState {
  readonly enabled: boolean;
  readonly modsDisabled: boolean;
  readonly authorityUnreadable: boolean;
  readonly plugin?: ClaudeModPluginState;
  readonly projectServers?: readonly ClaudeProjectServers[];
  readonly agentSettings?: AgentSettingsQuestion | null;
}

export interface ClaudeModsGetArgs {
  readonly pluginId?: string;
  readonly context?: ClaudeModsChatContext;
  readonly projectServers?: true;
  readonly agentSettings?: true;
}

export interface ClaudeProjectServersAnswer {
  readonly action: 'answer-project-servers';
  readonly pluginId: string;
  readonly contentDigest: string;
  readonly allowed: boolean;
  readonly context?: ClaudeModsChatContext;
  readonly folder?: string;
}

export const AGENT_SETTINGS_FILES_MAX = 200;
export const AGENT_SETTINGS_RULES_MAX = 10_000;

export interface AgentSettingsAnswer {
  readonly action: 'agree-agent-settings';
  readonly files: readonly Pick<AgentSettingsFile, 'path' | 'fingerprint'>[];
  readonly context?: ClaudeModsChatContext;
}

export type ClaudeModsUpdate =
  | AgentSettingsAnswer
  | {
      readonly action: 'allow';
      readonly pluginId: string;
      readonly contentDigest: string;
      readonly context?: ClaudeModsChatContext;
    }
  | {
      readonly action: 'disallow';
      readonly pluginId: string;
      readonly context?: ClaudeModsChatContext;
    }
  | { readonly action: 'set-mods-disabled'; readonly modsDisabled: boolean }
  | ClaudeProjectServersAnswer;

export type ClaudeModsUpdateErrorCode =
  | 'flag-off'
  | 'invalid-input'
  | 'plugin-not-found'
  | 'plugin-ambiguous'
  | 'not-a-mod'
  | 'plugin-unreadable'
  | 'digest-changed'
  | 'authority-unreadable'
  | 'save-failed'
  | 'save-outcome-unknown';

export type ClaudeModsUpdateResult =
  | { readonly ok: true; readonly state: ClaudeModsState }
  | { readonly ok: false; readonly code: ClaudeModsUpdateErrorCode };

const PLUGIN_ID_PATTERN = /^[^@\s/\\]{1,200}@[^@\s\\]{1,200}$/;
const CONTENT_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const CONTEXT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isClaudeModsPluginId(value: unknown): value is string {
  return typeof value === 'string' && PLUGIN_ID_PATTERN.test(value);
}

export function isClaudeModsContentDigest(value: unknown): value is string {
  return typeof value === 'string' && CONTENT_DIGEST_PATTERN.test(value);
}

export function claudeModPluginId(
  pluginName: string,
  marketplaceId: string,
): string {
  return `${pluginName}@${marketplaceId}`;
}

function isContextId(value: unknown): value is string {
  return typeof value === 'string' && CONTEXT_ID_PATTERN.test(value);
}

function parseChatContext(
  value: unknown,
): ClaudeModsChatContext | undefined | null {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    !isContextId(value.projectId) ||
    !isContextId(value.worktreeId) ||
    !isContextId(value.chatId)
  ) {
    return null;
  }
  if (value.repoId !== undefined && !isContextId(value.repoId)) return null;
  return {
    projectId: value.projectId,
    worktreeId: value.worktreeId,
    chatId: value.chatId,
    ...(value.repoId !== undefined ? { repoId: value.repoId } : {}),
  };
}

function parseAgreedFiles(
  value: unknown,
): AgentSettingsAnswer['files'] | undefined {
  if (!Array.isArray(value)) return undefined;
  const files = (value as readonly unknown[]).flatMap((each) =>
    isRecord(each) &&
    typeof each.path === 'string' &&
    typeof each.fingerprint === 'string'
      ? [{ path: each.path, fingerprint: each.fingerprint }]
      : [],
  );
  return files.length === value.length &&
    files.length > 0 &&
    files.length <= AGENT_SETTINGS_FILES_MAX
    ? files
    : undefined;
}

export function parseClaudeModsGetArgs(
  value: unknown,
): ClaudeModsGetArgs | null {
  if (!isRecord(value)) return null;
  const context = parseChatContext(value.context);
  if (context === null) return null;
  if (value.agentSettings === true)
    return context ? { agentSettings: true, context } : null;
  if (value.projectServers === true)
    return { projectServers: true, ...(context ? { context } : {}) };
  if (value.pluginId === undefined) return context ? { context } : {};
  return isClaudeModsPluginId(value.pluginId)
    ? { pluginId: value.pluginId, ...(context ? { context } : {}) }
    : null;
}

export function parseClaudeModsUpdate(value: unknown): ClaudeModsUpdate | null {
  if (!isRecord(value)) return null;
  const context = parseChatContext(value.context);
  if (context === null) return null;
  if (
    value.action === 'allow' &&
    isClaudeModsPluginId(value.pluginId) &&
    isClaudeModsContentDigest(value.contentDigest)
  ) {
    return {
      action: 'allow',
      pluginId: value.pluginId,
      contentDigest: value.contentDigest,
      ...(context ? { context } : {}),
    };
  }
  if (value.action === 'disallow' && isClaudeModsPluginId(value.pluginId)) {
    return {
      action: 'disallow',
      pluginId: value.pluginId,
      ...(context ? { context } : {}),
    };
  }
  if (value.action === 'agree-agent-settings') {
    const files = parseAgreedFiles(value.files);
    return context && files ? { action: value.action, files, context } : null;
  }
  if (
    value.action === 'answer-project-servers' &&
    isClaudeModsPluginId(value.pluginId) &&
    isClaudeModsContentDigest(value.contentDigest) &&
    typeof value.allowed === 'boolean'
  ) {
    const { action, pluginId, contentDigest, allowed, folder } = value;
    if (context && folder === undefined)
      return { action, pluginId, contentDigest, allowed, context };
    return !context && typeof folder === 'string' && folder !== ''
      ? { action, pluginId, contentDigest, allowed, folder }
      : null;
  }
  if (
    value.action === 'set-mods-disabled' &&
    typeof value.modsDisabled === 'boolean'
  ) {
    return { action: 'set-mods-disabled', modsDisabled: value.modsDisabled };
  }
  return null;
}

export interface ClaudeModsQueryMap {
  'claudeMods.get': {
    args: ClaudeModsGetArgs;
    result: ClaudeModsState;
  };
}

export interface ClaudeModsCommandMap {
  'claudeMods.update': {
    args: ClaudeModsUpdate;
    result: ClaudeModsUpdateResult;
  };
  'claudeMods.surfaceCommand': {
    args: ClaudeModSurfaceCommandArgs;
    result: void;
  };
}
