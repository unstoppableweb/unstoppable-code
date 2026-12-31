export function uniqueCodexCapabilityPlugins<
  T extends { readonly pluginName: string },
>(plugins: readonly T[], warnings: string[] = []): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const plugin of plugins) {
    const key = plugin.pluginName.toLowerCase();
    if (seen.has(key)) {
      warnings.push(
        `Skipping duplicate Codex compatibility plugin "${plugin.pluginName}".`,
      );
      continue;
    }
    seen.add(key);
    result.push(plugin);
  }
  return result;
}
