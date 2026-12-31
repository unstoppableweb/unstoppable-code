export type InvocableInventoryProvider =
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'cursor'
  | 'copilot'
  | 'antigravity'
  | 'opencode';

export type InvocableInventoryKind =
  | 'skill'
  | 'plugin_skill'
  | 'plugin_command'
  | 'inherited_skill'
  | 'inherited_command';

export type InvocableInventoryEnableRef =
  | { kind: 'skill'; sourceId: string; skillName: string }
  | { kind: 'plugin'; marketplaceId: string; pluginName: string }
  | { kind: 'none' };

export interface InvocableInventoryEntry {
  id: string;
  provider: InvocableInventoryProvider;
  kind: InvocableInventoryKind;
  name: string;
  displayName: string;
  description: string;
  insertText: string;
  invocationKey: string;
  enableRef: InvocableInventoryEnableRef;
  sourceName?: string;
  requiresCodexCompatPrepare?: boolean;
  sourceLabel?: string;
}
