import { runSerializedPluginMutation } from './plugin-mutation-queue';
import * as fs from 'fs';
import * as path from 'path';
import type {
  InstallBuiltInPluginRequest,
  InstallBuiltInPluginResult,
  PluginInfo,
  PluginProvider,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type { AgentProviderAuthStatus } from '@canopy/desktop-shared/types';
import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import { writeFileAtomicallySync } from '@canopy/execution-engine/node/lib/atomic-file';
import {
  damagedCopyPath,
  pruneDamagedCopiesSync,
} from '@canopy/execution-engine/node/lib/damaged-copies';
import { isE2eBuild } from '../lib/e2e-gate';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { getProviderPluginBackfillStateFilePath } from '../lib/paths';

export interface ProviderPluginBackfillCandidate {
  marketplaceId: string;
  pluginName: string;
}

function otherProvider(provider: PluginProvider): PluginProvider {
  return provider === 'claude' ? 'codex' : 'claude';
}

function isManagedPlugin(plugin: PluginInfo): boolean {
  return plugin.builtIn === true || plugin.curated === true;
}

export function planProviderPluginBackfill(
  cache: PluginsCache,
  provider: PluginProvider,
): ProviderPluginBackfillCandidate[] {
  const other = otherProvider(provider);
  const plan: ProviderPluginBackfillCandidate[] = [];
  for (const marketplace of cache.marketplaces) {
    for (const plugin of marketplace.plugins) {
      if (!isManagedPlugin(plugin)) continue;
      const status = plugin.globalInstallStatus;
      const mine = status?.[provider];
      const theirs = status?.[other];
      if (
        !mine?.available ||
        mine.installed ||
        theirs?.installed !== true ||
        theirs.enabled === false
      )
        continue;
      plan.push({
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.name,
      });
    }
  }
  return plan;
}

export interface ProviderPluginBackfillFailure extends ProviderPluginBackfillCandidate {
  error: string;
}

export interface ProviderPluginBackfillRecord {
  fingerprint: string;
  completedAt: string;
  failures: ProviderPluginBackfillFailure[];
}

export const PROVIDER_PLUGIN_BACKFILL_STATE_VERSION = 1;

export interface ProviderPluginBackfillState {
  version: typeof PROVIDER_PLUGIN_BACKFILL_STATE_VERSION;
  providers: Partial<Record<PluginProvider, ProviderPluginBackfillRecord[]>>;
}

const MAX_BACKFILL_RECORDS_PER_PROVIDER = 8;

function emptyProviderPluginBackfillState(): ProviderPluginBackfillState {
  return { version: PROVIDER_PLUGIN_BACKFILL_STATE_VERSION, providers: {} };
}

export type ProviderPluginBackfillStateStatus =
  | 'ok'
  | 'missing'
  | 'damaged'
  | 'newer'
  | 'unreadable';

export interface ProviderPluginBackfillStateRead {
  status: ProviderPluginBackfillStateStatus;
  state: ProviderPluginBackfillState;
}

export interface ProviderPluginBackfillDependencies {
  loadCache: () => Promise<PluginsCache | null>;
  installPlugin: (
    request: InstallBuiltInPluginRequest,
  ) => Promise<IPCResult<InstallBuiltInPluginResult>>;
  codexInstallOpen?: () => boolean;
  readState: () => ProviderPluginBackfillStateRead;
  writeState: (state: ProviderPluginBackfillState) => void;
  recordInstallError: (
    candidate: ProviderPluginBackfillCandidate,
    provider: PluginProvider,
    error: string,
  ) => Promise<void>;
  refreshInventory: (reason: string) => void;
  now?: () => Date;
}

export type ProviderPluginBackfillDeferral =
  | 'no-marketplace-data'
  | 'install-status-unreadable'
  | 'state-unreadable'
  | 'state-unwritable';

const DEFERRAL_TEXT: Record<ProviderPluginBackfillDeferral, string> = {
  'no-marketplace-data': 'no marketplace data to plan from',
  'install-status-unreadable': "a provider's install state could not be read",
  'state-unreadable':
    'the backfill state is from a newer version or could not be read',
  'state-unwritable': 'the backfill state could not be written',
};

export interface ProviderPluginBackfillReport {
  provider: PluginProvider;
  status: 'skipped' | 'completed' | 'deferred';
  deferred?: ProviderPluginBackfillDeferral;
  installed: ProviderPluginBackfillCandidate[];
  failed: ProviderPluginBackfillFailure[];
  stateWriteError?: string;
}

function hasUnreadableInstallStatus(
  cache: PluginsCache,
  provider: PluginProvider,
): boolean {
  const other = otherProvider(provider);
  return cache.marketplaces.some((marketplace) =>
    marketplace.plugins.some((plugin) => {
      if (!isManagedPlugin(plugin)) return false;
      const status = plugin.globalInstallStatus;
      return (
        status?.[provider]?.error !== undefined ||
        status?.[other]?.error !== undefined
      );
    }),
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function installFailureText(
  result: IPCResult<InstallBuiltInPluginResult>,
  provider: PluginProvider,
): string | null {
  const outcome = result.data?.providerOutcomes[provider];
  if (outcome?.installed === true) return null;
  return outcome?.error ?? result.error ?? 'Install did not complete.';
}

function deferred(
  provider: PluginProvider,
  reason: ProviderPluginBackfillDeferral,
): ProviderPluginBackfillReport {
  return {
    provider,
    status: 'deferred',
    deferred: reason,
    installed: [],
    failed: [],
  };
}

export async function runProviderPluginBackfill(
  provider: PluginProvider,
  fingerprint: string,
  deps: ProviderPluginBackfillDependencies,
): Promise<ProviderPluginBackfillReport> {
  return runSerializedPluginMutation(() =>
    backfillProvider(provider, fingerprint, deps),
  );
}

async function backfillProvider(
  provider: PluginProvider,
  fingerprint: string,
  deps: ProviderPluginBackfillDependencies,
): Promise<ProviderPluginBackfillReport> {
  const read = deps.readState();
  if (read.status === 'newer' || read.status === 'unreadable')
    return deferred(provider, 'state-unreadable');
  const state = read.state;
  if (
    state.providers[provider]?.some(
      (record) => record.fingerprint === fingerprint,
    )
  ) {
    return { provider, status: 'skipped', installed: [], failed: [] };
  }
  if (deps.codexInstallOpen?.())
    return deferred(provider, 'install-status-unreadable');
  const cache = await deps.loadCache();
  if (!cache) return deferred(provider, 'no-marketplace-data');
  if (hasUnreadableInstallStatus(cache, provider))
    return deferred(provider, 'install-status-unreadable');
  const plan = planProviderPluginBackfill(cache, provider);
  if (plan.length > 0) {
    try {
      deps.writeState(deps.readState().state);
    } catch {
      return deferred(provider, 'state-unwritable');
    }
  }
  const installed: ProviderPluginBackfillCandidate[] = [];
  const failed: ProviderPluginBackfillFailure[] = [];
  for (const candidate of plan) {
    let error: string | null;
    try {
      const result = await deps.installPlugin({
        marketplaceId: candidate.marketplaceId,
        pluginName: candidate.pluginName,
        providers: [provider],
      });
      error = installFailureText(result, provider);
    } catch (cause) {
      error = errorText(cause);
    }
    if (error === null) installed.push(candidate);
    else failed.push({ ...candidate, error });
  }
  for (const { marketplaceId, pluginName, error } of failed) {
    try {
      await deps.recordInstallError(
        { marketplaceId, pluginName },
        provider,
        error,
      );
    } catch {}
  }
  const now = deps.now ?? ((): Date => new Date());
  const current = deps.readState().state;
  const records = (current.providers[provider] ?? []).filter(
    (record) => record.fingerprint !== fingerprint,
  );
  const completed: ProviderPluginBackfillRecord = {
    fingerprint,
    completedAt: now().toISOString(),
    failures: failed,
  };
  records.push(completed);
  let writeError: { cause: unknown } | null = null;
  try {
    deps.writeState({
      version: PROVIDER_PLUGIN_BACKFILL_STATE_VERSION,
      providers: {
        ...current.providers,
        [provider]: records.slice(-MAX_BACKFILL_RECORDS_PER_PROVIDER),
      },
    });
  } catch (cause) {
    writeError = { cause };
  }
  if (installed.length > 0)
    deps.refreshInventory(`provider-plugin-backfill:${provider}`);
  if (writeError) {
    const stored = deps.readState().state.providers[provider] ?? [];
    const recorded = stored.some(
      (record) =>
        record.fingerprint === fingerprint &&
        record.completedAt === completed.completedAt,
    );
    if (!recorded) throw writeError.cause;
    return {
      provider,
      status: 'completed',
      installed,
      failed,
      stateWriteError: errorText(writeError.cause),
    };
  }
  return { provider, status: 'completed', installed, failed };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFailure(value: unknown): value is ProviderPluginBackfillFailure {
  return (
    isRecord(value) &&
    typeof value.marketplaceId === 'string' &&
    typeof value.pluginName === 'string' &&
    typeof value.error === 'string'
  );
}

function isBackfillRecord(
  value: unknown,
): value is ProviderPluginBackfillRecord {
  return (
    isRecord(value) &&
    typeof value.fingerprint === 'string' &&
    typeof value.completedAt === 'string' &&
    Array.isArray(value.failures) &&
    value.failures.every(isFailure)
  );
}

const BACKFILL_PROVIDERS: readonly PluginProvider[] = ['claude', 'codex'];

function errorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}

export function readProviderPluginBackfillState(
  filePath: string = getProviderPluginBackfillStateFilePath(),
): ProviderPluginBackfillStateRead {
  const empty = (
    status: ProviderPluginBackfillStateStatus,
  ): ProviderPluginBackfillStateRead => ({
    status,
    state: emptyProviderPluginBackfillState(),
  });
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    return empty(errorCode(error) === 'ENOENT' ? 'missing' : 'unreadable');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return empty('damaged');
  }
  if (!isRecord(raw) || typeof raw.version !== 'number')
    return empty('damaged');
  if (raw.version > PROVIDER_PLUGIN_BACKFILL_STATE_VERSION)
    return empty('newer');
  if (
    raw.version !== PROVIDER_PLUGIN_BACKFILL_STATE_VERSION ||
    !isRecord(raw.providers)
  )
    return empty('damaged');
  return backfillStateFromProviders(raw.providers);
}

function backfillStateFromProviders(
  providers: Record<string, unknown>,
): ProviderPluginBackfillStateRead {
  const state = emptyProviderPluginBackfillState();
  let damaged = false;
  for (const provider of BACKFILL_PROVIDERS) {
    const records = providers[provider];
    if (records === undefined) continue;
    if (!Array.isArray(records)) {
      damaged = true;
      continue;
    }
    const valid = records.filter(isBackfillRecord);
    if (valid.length !== records.length) damaged = true;
    state.providers[provider] = valid;
  }
  return { status: damaged ? 'damaged' : 'ok', state };
}

export function writeProviderPluginBackfillState(
  state: ProviderPluginBackfillState,
): void {
  const filePath = getProviderPluginBackfillStateFilePath();
  const current = readProviderPluginBackfillState(filePath);
  if (current.status === 'newer' || current.status === 'unreadable')
    throw new Error(
      `Refusing to replace a ${current.status} provider plugin backfill state file.`,
    );
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const aside = current.status === 'damaged' ? damagedCopyPath(filePath) : null;
  if (aside) {
    fs.copyFileSync(filePath, aside);
    pruneDamagedCopiesSync(filePath);
  }
  writeFileAtomicallySync(filePath, JSON.stringify(state, null, 2), {
    encoding: 'utf8',
    durable: true,
  });
  if (aside) {
    logMainProcessWarn(
      `provider-plugin-backfill: copied a damaged state file aside as ${path.basename(aside)}`,
    );
  }
}

async function liveDependencies(): Promise<ProviderPluginBackfillDependencies> {
  const service = await import('./plugin-service');
  const { installImportedBuiltIn } = await import('./plugin-import-install');
  const inventory = await import('./invocable-inventory-service');
  const { codexInstallOpen } = await import('./codex-marketplace-service');
  return {
    loadCache: async (): Promise<PluginsCache | null> => {
      const marketplaces = await service.scanManagedMarketplacesFresh();
      if (marketplaces.length === 0) return null;
      return {
        version: 2,
        lastRefreshed: new Date().toISOString(),
        marketplaces,
      };
    },
    installPlugin: (request) =>
      installImportedBuiltIn(request, () =>
        service.installBuiltInPlugin(request),
      ),
    codexInstallOpen,
    readState: () => readProviderPluginBackfillState(),
    writeState: (state) => writeProviderPluginBackfillState(state),
    recordInstallError: (candidate, provider, error) =>
      service.recordBuiltInPluginInstallError(candidate, provider, error),
    refreshInventory: (reason) =>
      inventory.refreshInvocableInventoryAfterMutation(reason),
  };
}

export interface ProviderSignInEvent {
  provider: PluginProvider;
  fingerprint: string;
  status: AgentProviderAuthStatus;
}

export interface StartProviderPluginBackfillOptions {
  subscribe: (listener: (event: ProviderSignInEvent) => void) => () => void;
}

export const E2E_PROVIDER_PLUGIN_BACKFILL_ENV_SUFFIX =
  'E2E_PROVIDER_PLUGIN_BACKFILL';

export function startProviderPluginBackfill(
  options: StartProviderPluginBackfillOptions,
): () => void {
  if (
    isE2eBuild() &&
    getBrandEnv(process.env, E2E_PROVIDER_PLUGIN_BACKFILL_ENV_SUFFIX) !== '1'
  ) {
    return (): void => undefined;
  }
  const run = async (
    provider: PluginProvider,
    fingerprint: string,
  ): Promise<ProviderPluginBackfillReport> =>
    runProviderPluginBackfill(provider, fingerprint, await liveDependencies());
  return options.subscribe((event) => {
    void run(event.provider, event.fingerprint)
      .then((report) => {
        if (report.status === 'skipped') return;
        if (report.status === 'deferred') {
          logMainProcessWarn(
            `provider-plugin-backfill: ${event.provider} backfill deferred; ${DEFERRAL_TEXT[report.deferred ?? 'no-marketplace-data']}`,
          );
          return;
        }
        if (report.stateWriteError !== undefined)
          logMainProcessWarn(
            `provider-plugin-backfill: ${event.provider} backfill recorded, but its state write reported an error`,
            report.stateWriteError,
          );
        if (report.installed.length === 0 && report.failed.length === 0) return;
        logMainProcessInfo(
          `provider-plugin-backfill: ${event.provider} received ${report.installed.length} plugin(s), ${report.failed.length} failed`,
          { installed: report.installed, failed: report.failed },
        );
      })
      .catch((error: unknown) => {
        logMainProcessWarn(
          `provider-plugin-backfill: ${event.provider} backfill failed`,
          errorText(error),
        );
      });
  });
}
