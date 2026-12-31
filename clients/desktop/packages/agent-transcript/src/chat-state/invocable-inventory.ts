/**
 * Provider universe for the invocable inventory. Ollama reuses the Claude
 * `/`-style projection (there is no Ollama plugin facet). Cursor rows insert
 * the id the chat's private `~/.cursor` root holds for that skill or command
 * (see `@canopy/desktop-shared/lib/cursor-capabilities`).
 */
export type InvocableInventoryProvider =
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'cursor'
  | 'copilot'
  | 'antigravity'
  | 'opencode';

/** The kind of invocable an inventory row represents. */
export type InvocableInventoryKind =
  | 'skill'
  | 'plugin_skill'
  | 'plugin_command'
  /** A skill from the user's own home folders; Cursor only, always on. */
  | 'inherited_skill'
  /** A command file from the user's own home folders; Cursor only, always on. */
  | 'inherited_command';

/**
 * Reference used to enable the underlying skill/plugin when an
 * "available but not enabled" row is selected. The element shapes match
 * {@link ChatTabPluginSelections.skillRefs} / `pluginRefs` exactly so the
 * frontend can merge a ref without reshaping. `none` means there is nothing
 * to enable: the row is always on for its provider and only inserts its text.
 */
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
  /**
   * For Codex Claude-compatibility plugin_command rows: the ORIGINAL Claude
   * command name. Compatibility projects Claude commands into Codex *skills*
   * with a GENERATED name, so resolveSelection re-derives that name from
   * sourceName via the projection and validates it against
   * codexCompatibility.details.skills. Unset for Claude/Ollama rows,
   * Codex-native rows, and Codex-compat plugin *skills* (those keep their
   * original name).
   */
  sourceName?: string;
  requiresCodexCompatPrepare?: boolean;
  sourceLabel?: string;
}
