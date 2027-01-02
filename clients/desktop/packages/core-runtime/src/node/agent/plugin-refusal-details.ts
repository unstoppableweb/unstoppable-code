export interface PluginRef {
  readonly marketplaceId: string;
  readonly pluginName: string;
}

export interface PluginRefusal {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly messageId?: string;
  readonly sentBy: string;
  readonly savedAs?: string;
  readonly resumes?: string;
  readonly resumedSavedAs?: string;
  readonly plugins?: readonly string[];
  readonly picks?: readonly PluginRef[];
  readonly reasons: readonly string[];
}

export const pluginIdOf = ({ marketplaceId, pluginName }: PluginRef): string =>
  `${pluginName}@${marketplaceId}`;

const withoutNames = (reason: string): string =>
  reason.replace(/"[^"]*"/g, '"…"');

export function pluginRefusalDetails({
  projectId,
  worktreeId,
  chatId,
  messageId,
  sentBy,
  savedAs,
  resumes,
  resumedSavedAs,
  plugins = [],
  picks = [],
  reasons,
}: PluginRefusal): Readonly<Record<string, string | readonly string[]>> {
  const named = picks
    .filter(({ pluginName }) =>
      reasons.some((reason) => reason.includes(`"${pluginName}"`)),
    )
    .map(pluginIdOf);
  return {
    projectId,
    worktreeId,
    chatId,
    ...(messageId !== undefined && { messageId }),
    sentBy,
    ...(savedAs !== undefined && { savedAs }),
    ...(resumes !== undefined && { resumes }),
    ...(resumedSavedAs !== undefined && { resumedSavedAs }),
    plugins: Array.from(new Set([...plugins, ...named])),
    reasons: Array.from(new Set(reasons.map(withoutNames))),
  };
}
