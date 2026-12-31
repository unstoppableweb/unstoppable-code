export const PLUGIN_MENTION_KIND = 'plugin';

const PLUGIN_MENTION_SCHEME = 'plugin://';

export interface PluginMentionRef {
  marketplaceId: string;
  pluginName: string;
}

export interface PluginMentionReference {
  displayPath: string;
  absolutePath: string;
  kind?: string;
}

export function buildPluginMentionAbsolutePath(ref: PluginMentionRef): string {
  return `${PLUGIN_MENTION_SCHEME}${encodeURIComponent(ref.marketplaceId)}/${encodeURIComponent(ref.pluginName)}`;
}

export function parsePluginMentionAbsolutePath(
  absolutePath: string,
): PluginMentionRef | null {
  if (!absolutePath.startsWith(PLUGIN_MENTION_SCHEME)) return null;
  const rest = absolutePath.slice(PLUGIN_MENTION_SCHEME.length);
  const separator = rest.indexOf('/');
  if (separator <= 0 || separator === rest.length - 1) return null;
  try {
    return {
      marketplaceId: decodeURIComponent(rest.slice(0, separator)),
      pluginName: decodeURIComponent(rest.slice(separator + 1)),
    };
  } catch {
    return null;
  }
}

export function isPluginMentionReference(
  reference: PluginMentionReference,
): boolean {
  return reference.kind === PLUGIN_MENTION_KIND;
}

export function partitionPluginMentions<T extends PluginMentionReference>(
  references: readonly T[],
): { fileReferences: T[]; pluginMentions: T[] } {
  const fileReferences: T[] = [];
  const pluginMentions: T[] = [];
  for (const reference of references) {
    if (isPluginMentionReference(reference)) {
      pluginMentions.push(reference);
    } else {
      fileReferences.push(reference);
    }
  }
  return { fileReferences, pluginMentions };
}

function pluginMentionKey(ref: PluginMentionRef): string {
  return buildPluginMentionAbsolutePath(ref);
}

export function collectMentionedPluginRefs(
  references: readonly PluginMentionReference[],
): PluginMentionRef[] {
  const seen = new Set<string>();
  const refs: PluginMentionRef[] = [];
  for (const reference of references) {
    if (!isPluginMentionReference(reference)) continue;
    const ref = parsePluginMentionAbsolutePath(reference.absolutePath);
    if (!ref) continue;
    const key = pluginMentionKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  return refs;
}

export function missingMentionedPluginRefs(
  references: readonly PluginMentionReference[],
  enabledRefs: readonly PluginMentionRef[],
): PluginMentionRef[] {
  const enabled = new Set(enabledRefs.map(pluginMentionKey));
  return collectMentionedPluginRefs(references).filter(
    (ref) => !enabled.has(pluginMentionKey(ref)),
  );
}
