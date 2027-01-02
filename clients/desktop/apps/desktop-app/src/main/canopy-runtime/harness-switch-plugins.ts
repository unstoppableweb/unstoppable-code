import type { PluginProviderSupport } from '@canopy/protocol/plugins/catalog';
import { logMainProcessWarn } from '../lib/main-process-logging';

export type HarnessPluginSupport = ReadonlyMap<string, PluginProviderSupport>;

type Selections = Readonly<Record<string, unknown>>;

export function pluginKey(marketplaceId: string, pluginName: string): string {
  return `${marketplaceId}\u0000${pluginName.toLowerCase()}`;
}

export async function readHarnessPluginSupport(): Promise<HarnessPluginSupport | null> {
  try {
    const [
      { loadMarketplacesForPresentation, projectDaemonLoadedMarketplaces },
      { pluginCatalogReadValidator },
    ] = await Promise.all([
      import('../plugins/plugin-service'),
      import('../plugins/plugin-catalog-store'),
    ]);
    const isCatalogCurrent = pluginCatalogReadValidator();
    const cached = await loadMarketplacesForPresentation(undefined, true);
    if (!cached.success || !cached.data) return null;
    const scanned = await projectDaemonLoadedMarketplaces(
      cached.data,
      isCatalogCurrent,
    );
    if (!scanned.success)
      logMainProcessWarn(
        '[chat-continue] Could not scan the built-in plugins; the saved plugin list is used:',
        scanned.error,
      );
    const { marketplaces } =
      scanned.success && scanned.data ? scanned.data : cached.data;
    return new Map(
      marketplaces.flatMap(({ plugins }) =>
        plugins.map(
          ({
            marketplaceId,
            name,
            providerSupport,
          }): [string, PluginProviderSupport] => [
            pluginKey(marketplaceId, name),
            providerSupport,
          ],
        ),
      ),
    );
  } catch (error) {
    logMainProcessWarn(
      '[chat-continue] Could not read which plugins each harness runs:',
      error,
    );
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keyOf(value: unknown): string | undefined {
  return isRecord(value) &&
    typeof value.marketplaceId === 'string' &&
    typeof value.pluginName === 'string'
    ? pluginKey(value.marketplaceId, value.pluginName)
    : undefined;
}

export async function selectionsForHarness(
  selections: Selections,
  provider: unknown,
  readSupport: () => Promise<HarnessPluginSupport | null>,
): Promise<Selections | null> {
  const refs: readonly unknown[] = Array.isArray(selections.pluginRefs)
    ? selections.pluginRefs
    : [];
  if (refs.length === 0) return selections;
  const support = await readSupport();
  const removed = new Set<string>();
  for (const ref of refs) {
    const key = keyOf(ref);
    const known = key === undefined ? undefined : support?.get(key);
    if (key === undefined || known === undefined) return null;
    if (
      provider === 'codex' ? known.codex === 'none' : known.claude !== 'native'
    )
      removed.add(key);
  }
  if (removed.size === 0) return selections;
  const stays = (ref: unknown): boolean => {
    const key = keyOf(ref);
    return key === undefined || !removed.has(key);
  };
  const { mcpHttpAuthPreferences: preferences, ...rest } = selections;
  return {
    ...rest,
    pluginRefs: refs.filter(stays),
    ...(Array.isArray(preferences) && {
      mcpHttpAuthPreferences: preferences.filter(
        (preference: unknown) =>
          !isRecord(preference) || stays(preference.target),
      ),
    }),
  };
}
