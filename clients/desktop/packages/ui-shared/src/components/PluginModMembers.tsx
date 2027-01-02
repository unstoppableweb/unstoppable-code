import type { JSX } from 'react';

export interface PluginModMember {
  readonly module: string;
  readonly hooksFile: string;
}

export interface PluginModRow extends PluginModMember {
  readonly key: string;
}

export const PLUGIN_MOD_NOTICE =
  "A mod runs code inside Claude Code. It runs in Claude chats only and can't approve tool calls in this app.";

export function pluginModRows(
  mods: readonly PluginModMember[] | undefined,
): PluginModRow[] {
  return (mods ?? []).map((mod, index) => ({
    key: `${mod.hooksFile}:${mod.module}:${String(index)}`,
    module: mod.module,
    hooksFile: mod.hooksFile,
  }));
}

export function PluginModNotice(): JSX.Element {
  return (
    <p className="text-xs fg-secondary" data-testid="plugin-mod-notice">
      {PLUGIN_MOD_NOTICE}
    </p>
  );
}
