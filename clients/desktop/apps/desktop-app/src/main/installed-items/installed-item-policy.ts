import {
  canonicalInstalledItemRef,
  installedItemKey,
  parseInstalledItemKey,
  type InstalledItemRef,
} from '@canopy/protocol/installed-items';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type { MarketplaceInfo } from '@canopy/execution-engine/types/plugins';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readPreferencesFile } from '../lib/preferences-store';
import { untilAborted } from '../lib/until-aborted';
import {
  loadMarketplacesCacheOnly,
  savedOrDefaultMarketplaces,
} from '../plugins/plugin-service';
import { readClaudeDisabledInstalledPlugins } from '@canopy/core-runtime/node/catalog/invocable-inventory-helpers';
import { ChatPluginsUncheckedError } from '@canopy/desktop-shared/node/claude/chat-plugins-unchecked-error';
import {
  isStructuralCodexMarketplaceFailure,
  listCodexPlugins,
} from '../plugins/codex-marketplace-service';
import { withOptionalCodex } from '../codex/codex-executable-availability';
import {
  codexNameOf,
  hasTrackedCodexLoadError,
  mayBeLoadErrorOf,
  trackedCodexMarketplaces,
} from './codex-load-errors';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface InstalledItemPolicyOptions {
  readonly askCodex?: boolean | 'if-it-answers' | 'in-time' | 'or-refuse';
  readonly forTurn?: boolean;
}

const OPTIONAL_CODEX_ANSWER_MS = 5_000;
const NEEDED_CODEX_ANSWER_MS = 15_000;

async function codexAnswerInTime<T>(
  answer: Promise<T>,
  limitMs: number,
): Promise<T> {
  const limit = AbortSignal.timeout(limitMs);
  return untilAborted(answer, limit).catch((error: unknown): never => {
    throw limit.aborted && error === limit.reason
      ? new Error("Codex didn't say in time which plugins are turned off.")
      : error;
  });
}

export async function readInstalledItemPolicy(
  preferences?: Pick<
    PreferencesData,
    | 'disabledInstalledItems'
    | 'parkedCodexPlugins'
    | 'pendingInstalledItemUninstalls'
  >,
  { askCodex = true, forTurn = false }: InstalledItemPolicyOptions = {},
): Promise<{
  isDisabled(ref: InstalledItemRef): boolean;
  isUnreadInClaude(ref: InstalledItemRef): boolean;
  canonical(ref: InstalledItemRef): InstalledItemRef;
  disabledPluginRefs: Array<{ marketplaceId: string; pluginName: string }>;
  hasDisabledKind(kind: 'plugin' | 'skill'): boolean;
}> {
  const current = preferences ?? (await readPreferencesFile());
  const keys = current.disabledInstalledItems ?? [];
  const parked = current.parkedCodexPlugins ?? [];
  const refs = [...keys, ...parked.map((entry) => entry.key)].flatMap((key) => {
    const ref = parseInstalledItemKey(key);
    return ref ? [ref] : [];
  });
  for (const pending of current.pendingInstalledItemUninstalls ?? []) {
    refs.push(
      ...pending.refs.filter(
        (ref) => ref.kind !== 'mcp-config' && ref.kind !== 'account-mcp',
      ),
    );
  }
  const claude = await readClaudeDisabledInstalledPlugins(
    process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'),
  );
  for (const id of claude.ids) {
    const separator = id.lastIndexOf('@');
    if (separator > 0 && separator < id.length - 1)
      refs.push({
        kind: 'plugin',
        marketplaceId: id.slice(separator + 1),
        pluginName: id.slice(0, separator).toLowerCase(),
      });
  }
  const catalog = await loadMarketplacesCacheOnly();
  let catalogAvailable = catalog.success && catalog.data !== undefined;
  const listed = catalogAvailable ? (catalog.data?.marketplaces ?? []) : [];
  const marketplaces =
    forTurn && catalogAvailable && listed.length === 0
      ? await savedOrDefaultMarketplaces()
      : listed;
  let codexUnread = false;
  const codex = !askCodex
    ? null
    : askCodex === 'if-it-answers'
      ? await codexAnswerInTime(
          readCodexDisabledPluginRefs(marketplaces),
          OPTIONAL_CODEX_ANSWER_MS,
        ).catch((error: unknown): null => {
          codexUnread = true;
          logMainProcessWarn(
            "[plugins] Codex didn't say which plugins are turned off, so a chat goes on without its default plugins",
            error,
          );
          return null;
        })
      : askCodex === true
        ? await readCodexDisabledPluginRefs(marketplaces)
        : await codexAnswerInTime(
            readCodexDisabledPluginRefs(marketplaces),
            NEEDED_CODEX_ANSWER_MS,
          ).catch((error: unknown): never => {
            if (askCodex !== 'or-refuse') throw error;
            logMainProcessWarn(
              "[plugins] Codex didn't say which plugins are turned off, so a chat with picked ones was refused",
              error,
            );
            throw new ChatPluginsUncheckedError();
          });
  if (codex) {
    refs.push(
      ...codex.map((ref): InstalledItemRef => ({ kind: 'plugin', ...ref })),
    );
    const latest = await loadMarketplacesCacheOnly();
    catalogAvailable = latest.success && latest.data !== undefined;
  }
  const pluginsUnread = claude.unreadable || codexUnread || !catalogAvailable;
  const canonical = (ref: InstalledItemRef): InstalledItemRef =>
    canonicalInstalledItemRef(ref, marketplaces);
  const disabled = new Set(refs.map((ref) => installedItemKey(canonical(ref))));
  const disabledPluginRefs = refs.flatMap((ref) => {
    const item = canonical(ref);
    return item.kind === 'plugin'
      ? [{ marketplaceId: item.marketplaceId, pluginName: item.pluginName }]
      : [];
  });
  return {
    canonical,
    disabledPluginRefs,
    hasDisabledKind: (kind): boolean =>
      (kind === 'plugin' && pluginsUnread) ||
      refs.some((ref) => ref.kind === kind),
    isDisabled: (ref): boolean =>
      (ref.kind === 'plugin' && pluginsUnread) ||
      disabled.has(installedItemKey(canonical(ref))),
    isUnreadInClaude: (ref): boolean =>
      ref.kind === 'plugin' &&
      claude.unreadable &&
      !disabled.has(installedItemKey(canonical(ref))),
  };
}

const REASON_AFTER_APP_TOOK_IT_OUT_OF_CODEX =
  /was not returned by plugin\/list/;

const hasCodexPlugins = ({ plugins }: MarketplaceInfo): boolean =>
  plugins.some((plugin) => plugin.facets?.codex);

function codexScanFailed(marketplace: MarketplaceInfo): boolean {
  const { error, structurallyInvalidAtRevision } =
    marketplace.providerStatus.codex;
  return (
    error !== undefined &&
    !error
      .split('; ')
      .every(
        (reason) =>
          isStructuralCodexMarketplaceFailure(reason) ||
          (structurallyInvalidAtRevision !== undefined &&
            REASON_AFTER_APP_TOOK_IT_OUT_OF_CODEX.test(reason)),
      ) &&
    !hasCodexPlugins(marketplace)
  );
}

export async function codexDisabledPluginRefsIfItAnswers(
  marketplaces: readonly MarketplaceInfo[],
): Promise<Array<{ marketplaceId: string; pluginName: string }> | 'unread'> {
  try {
    return (
      (await codexAnswerInTime(
        readCodexDisabledPluginRefs(marketplaces),
        OPTIONAL_CODEX_ANSWER_MS,
      )) ?? []
    );
  } catch (error) {
    logMainProcessWarn(
      "[plugins] Codex didn't say which plugins are turned off, so the catalog shows them all as turned off",
      error,
    );
    return 'unread';
  }
}

export async function readCodexDisabledPluginRefs(
  marketplaces: readonly MarketplaceInfo[],
): Promise<Array<{ marketplaceId: string; pluginName: string }> | null> {
  const unscanned = marketplaces.filter(codexScanFailed);
  const codexMarketplaces = [
    ...marketplaces.filter(hasCodexPlugins),
    ...unscanned,
  ];
  if (codexMarketplaces.length === 0) return null;
  const codex = await withOptionalCodex(listCodexPlugins);
  if (!codex) return null;
  if (
    hasTrackedCodexLoadError(
      codex.marketplaceLoadErrors,
      trackedCodexMarketplaces(codexMarketplaces, codex.marketplaces),
    ) ||
    unscanned.some(
      (marketplace) =>
        !codex.marketplaces.some(
          ({ name }) => name === codexNameOf(marketplace),
        ) &&
        codex.marketplaceLoadErrors.some((failure) =>
          mayBeLoadErrorOf(marketplace, failure, marketplaces),
        ),
    )
  )
    throw new Error('Codex installed plugin state is unavailable.');
  const refs: Array<{ marketplaceId: string; pluginName: string }> = [];
  for (const marketplace of codexMarketplaces) {
    const provider = marketplace.providerStatus.codex;
    const matches = codex.marketplaces.filter((entry) =>
      provider.marketplacePath
        ? entry.path === provider.marketplacePath
        : entry.name === codexNameOf(marketplace),
    );
    if (matches.length > 1)
      throw new Error('Codex marketplace identity is ambiguous.');
    for (const plugin of marketplace.plugins) {
      if (
        matches[0]?.plugins.some(
          (native) =>
            native.installed &&
            !native.enabled &&
            native.name.toLowerCase() === plugin.name.toLowerCase(),
        )
      )
        refs.push({
          marketplaceId: marketplace.id,
          pluginName: plugin.name.toLowerCase(),
        });
    }
  }
  return refs;
}
