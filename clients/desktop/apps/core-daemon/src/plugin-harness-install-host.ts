import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  ensurePrivateLockDirectory,
  withOwnerLockFile,
} from '@canopy/core-platform/owner-lock-file';
import { CanopyOperationError } from '@canopy/core-runtime';
import { createHarnessInstallNodeDisk } from '@canopy/core-runtime/node/catalog/harness-install-node-disk';
import type { HarnessInstallStoreDisk } from '@canopy/core-runtime/node/catalog/harness-install-record-store';
import { forgetHarnessCopyFingerprints } from '@canopy/core-runtime/node/catalog/harness-copy-fingerprint';
import { isLegacyCodexChatPluginMarketplace } from '@canopy/core-runtime/node/catalog/plugin-cache-sources';
import {
  PLUGIN_HARNESS_INSTALLS_FILE,
  ItemHarnessInstallRefusal,
  ItemHarnessInstallsNewerError,
  createItemHarnessGenerations,
  createItemHarnessInstallStore,
  createItemHarnessStagers,
  forgetItemHarnessInstalls,
  installItemForHarnesses,
  linkItemCompanions,
  releaseItemCompanionLinks,
  resyncItemHarnessInstalls,
  retryItemHarnessInstall,
  type ItemHarnessInstallDeps,
} from '@canopy/core-runtime/node/catalog/plugin-harness-install';
import {
  PLUGIN_STAND_INS_FILE,
  createPluginStandInHooks,
  createPluginStandInStore,
} from '@canopy/core-runtime/node/catalog/plugin-stand-in-links';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import { getSkillSourceDirectoryName } from '@canopy/core-runtime/node/catalog/skill-source-directory';
import { readPluginCatalogUnobservedAsync } from '@canopy/execution-engine/node/plugins/catalog-read-health';
import {
  createFreshHarnessCopyReader,
  stagedItemFrom,
  type SkillFolders,
} from '@canopy/execution-engine/node/plugins/plugin-harness-staging';
import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  type CatalogPluginHarnessRecordsUpdateResult,
} from '@canopy/protocol/canopy-core';
import type {
  HarnessCompatibilityHarness,
  ItemHarnessInstalls,
  MarketplaceInfo,
} from '@canopy/protocol/plugins';
import { BUILT_IN_SKILL_SOURCE_ID } from '@canopy/protocol/skills';

/*
 * CAN-9911: One Add for every harness (CAN-6816), Try again and every other
 * write to `<data>/plugin-harness-installs.json` and `<data>/plugin-stand-ins.json`
 * on the daemon, their one writer. The daemon checks each harness against the
 * installed copy its session reads (this data root's plugin cache and skill
 * folders, read only), commits the record and the stand-in link, and keeps
 * the uninstall marks every commit checks. Electron main reads both files,
 * sends what only it can work out (the set-up checks over its harness probes,
 * the companion rule over its served catalog) with each request, and runs the
 * provider effects it alone may run (fetching and uninstalling copies, and
 * putting a removed copy back before Try again). Nothing here fetches, reads
 * a credential or reads an environment value.
 */

/** The shared record disk over this host's owner lock and folder flush. */
const daemonDisk: HarnessInstallStoreDisk = createHarnessInstallNodeDisk({
  ensurePrivateLockDirectory,
  withOwnerLockFile,
  flushDirectory,
});

/** The source ids that name the bundled skills (the skill store's rule). */
function builtinSkillSourceIds(brand: string | undefined): Set<string> {
  return new Set([
    BUILT_IN_SKILL_SOURCE_ID,
    'builtin',
    'builtin/app',
    ...(brand ? [`builtin:${brand}`, `builtin/${brand}`] : []),
  ]);
}

/** A refusal main shows as it is; nothing was written. */
function refusal(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_CATALOG_PLUGIN_WRITE_CODES.failed,
    message,
    retry: { kind: 'never' },
  });
}

/** The lock timeout the record disk throws; nothing was written then. */
const LOCK_BUSY = 'Another app process is saving these install records.';

/**
 * A stated refusal keeps its text; a newer record file and a busy write lock
 * say so; any other failure is stated without its detail (paths stay here).
 */
async function stated<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (
      error instanceof ItemHarnessInstallRefusal ||
      error instanceof ItemHarnessInstallsNewerError
    )
      throw refusal(error.message);
    if (error instanceof Error && error.message.startsWith(LOCK_BUSY))
      throw refusal(error.message);
    throw refusal('The install records could not be saved. Try again.');
  }
}

/** The portable record a reply carries. */
function wire(
  record: ItemHarnessInstalls,
): CatalogPluginHarnessRecordsUpdateResult['record'] {
  return record as unknown as CatalogPluginHarnessRecordsUpdateResult['record'];
}

export interface DaemonPluginHarnessInstallHostOptions {
  readonly dataRoot: string;
  readonly os: NodeJS.Platform;
  /** The brand's internal name, which a bundled skill's source id may carry. */
  readonly brand?: string;
  /** The bundled skills this daemon resolves; `undefined` when it has none. */
  readonly bundledSkillsDir: () => string | undefined;
  /** This daemon's preferences document (the Codex compatibility opt-outs). */
  readonly readPreferences: () => Promise<{
    readonly codexCompatDisabledPlugins?: readonly string[];
  }>;
  readonly disk?: HarnessInstallStoreDisk;
  readonly now?: () => string;
  readonly log?: (message: string) => void;
}

export function createDaemonPluginHarnessInstallHost(
  options: DaemonPluginHarnessInstallHostOptions,
): Pick<
  CoreCatalogPluginWriteHost,
  'installForHarnesses' | 'retryHarnessInstall'
> &
  Required<Pick<CoreCatalogPluginWriteHost, 'updateHarnessRecords'>> {
  const disk = options.disk ?? daemonDisk;
  const now = options.now ?? ((): string => new Date().toISOString());
  const log =
    options.log ??
    ((message: string): void => {
      process.stderr.write(`[plugin-harness-installs] ${message}\n`);
    });
  const recordPath = join(options.dataRoot, PLUGIN_HARNESS_INSTALLS_FILE);
  const linkPath = join(options.dataRoot, PLUGIN_STAND_INS_FILE);
  const store = createItemHarnessInstallStore(() => recordPath, disk);
  const standIns = createPluginStandInHooks(
    { store: createPluginStandInStore(() => linkPath, disk), now },
    log,
  );
  const generations = createItemHarnessGenerations(now);
  const builtinIds = builtinSkillSourceIds(options.brand);
  const skills: SkillFolders = {
    skillsRoot: join(options.dataRoot, 'skills'),
    get bundledSkillsRoot() {
      return options.bundledSkillsDir();
    },
    isBuiltinSourceId: (sourceId) => builtinIds.has(sourceId),
    skillDir: (sourceId, skillName) =>
      join(
        options.dataRoot,
        'skills',
        getSkillSourceDirectoryName(sourceId, options.os),
        skillName,
      ),
  };
  // The rows main's cache-only read serves: the current catalog without the
  // legacy Codex chat marketplace, with the Codex compatibility opt-outs.
  // Unreadable is not empty: no item is found then.
  const catalog = async (): Promise<readonly MarketplaceInfo[] | undefined> => {
    const read = await readPluginCatalogUnobservedAsync(
      join(options.dataRoot, 'plugins-cache.json'),
    );
    if (read.state === 'absent') return [];
    if (read.state !== 'valid') return undefined;
    const preferences = await options.readPreferences();
    const disabled = new Set(preferences.codexCompatDisabledPlugins ?? []);
    return read.data.marketplaces
      .filter((marketplace) => !isLegacyCodexChatPluginMarketplace(marketplace))
      .map((marketplace) => ({
        ...marketplace,
        plugins: marketplace.plugins.map((plugin) => ({
          ...plugin,
          codexCompatDisabled: disabled.has(
            `${marketplace.id}/${plugin.name.toLowerCase()}`,
          ),
        })),
      }));
  };
  const deps: ItemHarnessInstallDeps = {
    store,
    generations,
    loadItem: (item) => stagedItemFrom(item, catalog, skills),
    stagers: createItemHarnessStagers(),
    now,
    standIns,
  };
  const forOperation = (): ItemHarnessInstallDeps => ({
    ...deps,
    describeCopy: createFreshHarnessCopyReader(),
  });
  const served = (
    harnesses: readonly HarnessCompatibilityHarness[] | undefined,
  ): ReadonlySet<HarnessCompatibilityHarness> | undefined =>
    harnesses === undefined ? undefined : new Set(harnesses);

  return {
    installForHarnesses: (request) =>
      stated(async () => {
        const record = await installItemForHarnesses(
          forOperation(),
          {
            item: request.item,
            harnesses: request.harnesses,
            ...(request.pendingHarnesses !== undefined
              ? { pendingHarnesses: request.pendingHarnesses }
              : {}),
            ...(request.mode !== undefined ? { mode: request.mode } : {}),
            ...(request.standIn !== undefined
              ? { standIn: request.standIn }
              : {}),
          },
          served(request.companionServed),
          request.startedAt,
        );
        return { record: record === null ? null : (wire(record) ?? null) };
      }),
    retryHarnessInstall: (request) =>
      stated(async () => {
        const record = await retryItemHarnessInstall(
          forOperation(),
          { item: request.item, harness: request.harness },
          served(request.companionServed),
          request.startedAt,
        );
        return {
          record: wire(record) as NonNullable<
            CatalogPluginHarnessRecordsUpdateResult['record']
          >,
        };
      }),
    updateHarnessRecords: ({ change }) =>
      stated(async (): Promise<CatalogPluginHarnessRecordsUpdateResult> => {
        switch (change.kind) {
          case 'resync': {
            // Rows served next read the updated copies, not a digest from
            // before the update.
            forgetHarnessCopyFingerprints();
            const operation = forOperation();
            let synced = 0;
            for (const entry of change.items) {
              try {
                const outcome = await resyncItemHarnessInstalls(
                  operation,
                  entry.item,
                  served(entry.companionServed),
                );
                if (outcome.kind === 'synced') synced += 1;
              } catch (error) {
                // One item's failure leaves its record as it is; the row
                // shows any copy left out of date with Try again.
                log(
                  `Could not update an install record: ${error instanceof Error ? error.name : 'unknown'}`,
                );
              }
            }
            return { synced };
          }
          case 'releaseLinks':
            await releaseItemCompanionLinks(store, change.item);
            return {};
          case 'linkCompanions': {
            const record = await linkItemCompanions(
              store,
              change.item,
              change.companions,
              change.startedAt === undefined
                ? undefined
                : { generations, startedAt: change.startedAt },
            );
            return { record: record === undefined ? null : wire(record) };
          }
          case 'forget': {
            const removed = await forgetItemHarnessInstalls(
              { store, generations, standIns },
              change.item,
              change.keep === 'all' ? 'all' : new Set(change.keep),
            );
            if (!removed)
              log(
                'Install record or link cleanup is incomplete. Retry the uninstall.',
              );
            return { removed };
          }
        }
      }),
  };
}
