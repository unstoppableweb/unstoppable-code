/** Browser-safe identities; membership here alone never authorizes share mapping. */
export const PUBLIC_SYSTEM_IDS: Readonly<Record<string, string>> = {
  'claude-plugins-official': 'claude-plugins-official',
  'anthropic-skills': 'anthropic-skills',
  'openai-plugins': 'openai-curated',
};

export function isPublicCatalogPluginKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(value) &&
    value !== '.' &&
    value !== '..'
  );
}
