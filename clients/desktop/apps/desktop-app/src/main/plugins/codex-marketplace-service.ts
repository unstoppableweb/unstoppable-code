import { createHash, randomUUID } from 'node:crypto';
import { codexInstallRoute } from './codex-install-route';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getCodexRuntimeService } from '../codex/runtime-service';
import {
  CodexNotInstalledError,
  withInstalledCodex,
} from '../codex/codex-executable-availability';
import { resolveCodexHomeWithoutSpawn } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  CodexAppServerJsonRpcError,
  isCodexAppServerRequestTimeoutError,
  type CodexRuntimeAdmin,
} from '@canopy/execution-engine/node/codex-runtime';
import { isPathInside } from '../lib/path-safety';
import { getCodexSharedMarketplacesDir } from '../lib/paths';
import { codexMarketplaceRootFromPath } from './codex-marketplace-paths';
import type { MarketplaceAddParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/MarketplaceAddParams';
import type { MarketplaceRemoveParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/MarketplaceRemoveParams';
import type { MarketplaceUpgradeParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/MarketplaceUpgradeParams';
import type { PluginInstallParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginInstallParams';
import type { PluginInstallResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginInstallResponse';
import type { PluginInstalledParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginInstalledParams';
import type { PluginInstalledResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginInstalledResponse';
import type { PluginListParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginListParams';
import type { PluginListResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginListResponse';
import type { PluginMarketplaceEntry } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginMarketplaceEntry';
import type { PluginSource } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginSource';
import type { PluginSummary } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginSummary';
import { curatedCodexRefreshHash } from './curated-plugin-display';
import { notePluginCatalogEffects } from './plugin-catalog-store';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import {
  readPluginCopyProviderEvidence,
  readPluginCopyJson,
  isPluginCopyInstallMetadata,
  isPluginCopyEvidenceRecord,
  taintPluginCopyEvidence,
} from './plugin-copy-provider-evidence';

export interface CodexMarketplaceOperationResult {
  accepted: boolean;
  marketplaceName?: string;
  installedRoot?: string;
  alreadySatisfied?: boolean;
  codexProcess?: number;
  error?: string;
  structurallyInvalidAtRevision?: string;
  structuralRevisionFallback?: string;
  structuralFailureRevision?: string;
}

export interface CodexMarketplaceInstallMetadata {
  source: string;
  revision?: string;
}

export interface CodexInstalledPluginLocation {
  pluginName: string;
  marketplaceName: string;
  installRoot: string;
}

export interface ResolveCodexPluginInstallRootsOptions {
  listedMarketplace?: PluginMarketplaceEntry;
  installedRoot?: string;
}

const MARKETPLACE_OPERATION_TIMEOUT_MS = 60_000;

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs / 1000}s.`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timeout);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function withConnection<T>(
  action: (admin: CodexRuntimeAdmin) => Promise<T>,
): Promise<T> {
  return withInstalledCodex(() =>
    withTimeout(
      action(getCodexRuntimeService().admin()),
      MARKETPLACE_OPERATION_TIMEOUT_MS,
      'Codex marketplace operation',
    ),
  );
}

function withConnectionOnSend<T>(
  onSend: (processNumber: number) => void,
  action: (admin: CodexRuntimeAdmin) => Promise<T>,
): Promise<T> {
  return withConnection((admin) =>
    action({
      ...admin,
      request: (method, params, profile) =>
        admin.request(method, params, profile, { beforeSend: onSend }),
    }),
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAlreadyAddedError(message: string): boolean {
  return /already (added|exists|installed|registered)/i.test(message);
}

function normalizeCodexMarketplaceSource(source: string): string {
  const trimmed = source.trim();
  const sshGitHubMatch = trimmed.match(
    /^git@github\.com:([^/]+\/.+?)(?:\.git)?$/i,
  );
  if (sshGitHubMatch) {
    return `github:${sshGitHubMatch[1].replace(/\.git$/i, '').toLowerCase()}`;
  }

  try {
    const url = new URL(trimmed);
    const pathname = url.pathname
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '');
    if (url.hostname.toLowerCase() === 'github.com') {
      return `github:${pathname.toLowerCase()}`;
    }
    url.pathname = `/${pathname}`;
    url.hash = '';
    url.search = '';
    return url.toString().replace(/\/$/, '').toLowerCase();
  } catch {
    return trimmed
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .toLowerCase();
  }
}

export async function readCodexMarketplaceInstallMetadata(
  marketplaceName: string,
): Promise<CodexMarketplaceInstallMetadata | null> {
  const codexHome = await resolveCodexHomeWithoutSpawn().catch(
    (error: unknown) => {
      taintPluginCopyEvidence();
      throw error;
    },
  );
  const installMetadataPath = path.join(
    codexHome,
    '.tmp',
    'marketplaces',
    marketplaceName,
    '.codex-marketplace-install.json',
  );
  const evidence = await readPluginCopyJson(
    installMetadataPath,
    isPluginCopyInstallMetadata,
  );
  const parsed = evidence.state === 'present' ? evidence.value : null;
  if (!isPluginCopyEvidenceRecord(parsed) || typeof parsed.source !== 'string')
    return null;
  return {
    source: parsed.source,
    ...(typeof parsed.revision === 'string'
      ? { revision: parsed.revision }
      : {}),
  };
}

export function isStructuralCodexMarketplaceFailure(
  message: string | undefined,
): boolean {
  return (
    !!message &&
    /((?:did not contain|missing)[^\n]*\.codex-plugin\/plugin\.json|no Codex plugins (?:were )?detected|did not report any plugins)/i.test(
      message,
    )
  );
}

function isSameMarketplaceSource(left: string, right: string): boolean {
  return (
    normalizeCodexMarketplaceSource(left) ===
    normalizeCodexMarketplaceSource(right)
  );
}

function alreadyAddedMarketplaceName(message: string): string | undefined {
  const match = message.match(/marketplace\s+['"]([^'"]+)['"]\s+is already/i);
  return match?.[1];
}

function isNotFoundError(message: string): boolean {
  return /(not found|unknown marketplace|not installed|no marketplace|not configured or installed)/i.test(
    message,
  );
}

export async function addCodexMarketplace(
  source: string,
  options: {
    repairEquivalentSourceConflict?: boolean;
    repairMissingLocalSourceConflict?: (input: {
      marketplaceName: string;
      existingSource: string;
    }) => boolean;
  } = {
    repairEquivalentSourceConflict: true,
  },
): Promise<CodexMarketplaceOperationResult> {
  let codexProcess: number | undefined;
  const recordProcess = (processNumber: number): void => {
    codexProcess = processNumber;
  };
  try {
    const response = await withConnectionOnSend(recordProcess, (connection) =>
      connection.request('marketplace/add', {
        source,
      } satisfies MarketplaceAddParams),
    );
    return {
      accepted: true,
      codexProcess,
      marketplaceName: response.marketplaceName,
      installedRoot: response.installedRoot,
      alreadySatisfied: response.alreadyAdded,
    };
  } catch (error) {
    const message = errorMessage(error);
    const alreadySatisfied =
      error instanceof CodexAppServerJsonRpcError &&
      isAlreadyAddedError(message);
    const marketplaceName = alreadySatisfied
      ? alreadyAddedMarketplaceName(message)
      : undefined;
    if (alreadySatisfied && marketplaceName) {
      const existingSource = (
        await readCodexMarketplaceInstallMetadata(marketplaceName)
      )?.source;
      const sameSource =
        existingSource && isSameMarketplaceSource(source, existingSource);
      const missingLocalSource =
        !!existingSource &&
        path.isAbsolute(existingSource) &&
        !fs.existsSync(existingSource);
      const canRepairMissingLocalSource =
        missingLocalSource &&
        options.repairMissingLocalSourceConflict?.({
          marketplaceName,
          existingSource,
        }) === true;
      if (
        (sameSource && options.repairEquivalentSourceConflict !== false) ||
        (!sameSource && canRepairMissingLocalSource)
      ) {
        const removeResult = await removeCodexMarketplace(marketplaceName);
        if (!removeResult.accepted) return removeResult;
        return addCodexMarketplace(source, {
          repairEquivalentSourceConflict: false,
        });
      }
      if (!sameSource || /different source/i.test(message)) {
        return {
          accepted: false,
          marketplaceName,
          error: message,
        };
      }
    }
    return {
      accepted: alreadySatisfied,
      codexProcess,
      marketplaceName,
      alreadySatisfied: alreadySatisfied ? true : undefined,
      error: message,
    };
  }
}

export async function upgradeCodexMarketplace(
  marketplaceName?: string,
): Promise<CodexMarketplaceOperationResult> {
  try {
    const response = await withConnection((connection) =>
      connection.request('marketplace/upgrade', {
        marketplaceName: marketplaceName ?? null,
      } satisfies MarketplaceUpgradeParams),
    );
    const upgraded = marketplaceName
      ? response.selectedMarketplaces.includes(marketplaceName)
      : response.errors.length === 0;
    const error = response.errors
      .map((entry) => JSON.stringify(entry))
      .join('; ');
    return {
      accepted: upgraded && response.errors.length === 0,
      marketplaceName,
      installedRoot:
        upgraded && (!marketplaceName || response.upgradedRoots.length === 1)
          ? response.upgradedRoots[0]
          : undefined,
      error: error || undefined,
    };
  } catch (error) {
    return { accepted: false, marketplaceName, error: errorMessage(error) };
  }
}

export async function removeCodexMarketplace(
  marketplaceName: string,
): Promise<CodexMarketplaceOperationResult> {
  try {
    const response = await withConnection((connection) =>
      connection.request('marketplace/remove', {
        marketplaceName,
      } satisfies MarketplaceRemoveParams),
    );
    return {
      accepted: true,
      marketplaceName: response.marketplaceName,
      installedRoot: response.installedRoot ?? undefined,
    };
  } catch (error) {
    const message = errorMessage(error);
    const alreadyRemoved =
      error instanceof CodexAppServerJsonRpcError && isNotFoundError(message);
    return {
      accepted: alreadyRemoved,
      marketplaceName,
      alreadySatisfied: alreadyRemoved ? true : undefined,
      error: message,
    };
  }
}

export async function listCodexPlugins(): Promise<PluginListResponse> {
  return (await checkCodexPlugins()).listing;
}

export async function checkCodexPlugins(): Promise<{
  listing: PluginListResponse;
  codexProcess: CheckedProcess | undefined;
}> {
  let codexProcess: number | undefined;
  const recordProcess = (processNumber: number): void => {
    codexProcess = processNumber;
  };
  const listing = await readPluginCopyProviderEvidence('plugin/list', () =>
    withConnectionOnSend(recordProcess, (connection) =>
      connection.request('plugin/list', {
        cwds: null,
        marketplaceKinds: ['local'],
      } satisfies PluginListParams),
    ),
  );
  return {
    listing,
    codexProcess:
      codexInstallRoute() && codexProcess !== undefined
        ? { listing }
        : codexProcess,
  };
}

type CheckedProcess = number | { listing: PluginListResponse };
const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export type CodexPluginInstallOutcome =
  | { kind: 'dropped'; error: Error }
  | { kind: 'answered'; response?: PluginInstallResponse }
  | { kind: 'failed'; error: CodexAppServerJsonRpcError }
  | { kind: 'unknown'; error: Error };

const INSTALL_ANSWER_LIMIT_MS = 30_000;

const installsInFlight = new Set<string>();

let installFenceChain: Promise<void> = Promise.resolve();
function syncCodexInstallFence(): void {
  const open = installsInFlight.size > 0;
  installFenceChain = installFenceChain.then(async () => {
    try {
      const root = getCodexSharedMarketplacesDir();
      const marker = path.join(root, `.codex-install-open-${process.pid}`);
      if (open) {
        await fs.promises.mkdir(root, { recursive: true });
        await fs.promises.writeFile(marker, `${process.pid}\n`, 'utf8');
      } else {
        await fs.promises.rm(marker, { force: true });
      }
    } catch {}
  });
}

export const codexInstallOpen = (): boolean => installsInFlight.size > 0;

export function codexPluginInstallConflict(pluginName: string): Error | null {
  return installsInFlight.has(pluginName.toLowerCase())
    ? new Error('Codex is still adding this plugin. Try again in a moment.')
    : null;
}

async function announceLateInstallEnd(): Promise<void> {
  notePluginCatalogEffects();
  const { notifyInstalledItemsChanged } =
    await import('../installed-items/installed-item-events');
  notifyInstalledItemsChanged();
}

async function sameMarketplace(
  market: PluginMarketplaceEntry,
  params: PluginInstallParams,
): Promise<boolean> {
  const requested = params.marketplacePath;
  if (!requested)
    return market.path === null && market.name === params.remoteMarketplaceName;
  if (typeof market.path !== 'string' || !market.path) return false;
  if (market.path === requested) return true;
  if (
    /^[A-Za-z]:[\\/]/.test(requested) &&
    path.win32.relative(requested, market.path) === ''
  )
    return true;
  const listedRoot = codexMarketplaceRootFromPath(market.path);
  const requestedRoot = codexMarketplaceRootFromPath(requested);
  if (
    !listedRoot ||
    !requestedRoot ||
    !path.isAbsolute(listedRoot) ||
    !path.isAbsolute(requestedRoot)
  )
    return false;
  const [listed, wanted] = await Promise.all(
    [listedRoot, requestedRoot].map((root) =>
      fs.promises.realpath(root).catch(() => undefined),
    ),
  );
  return !!listed && !!wanted && path.relative(listed, wanted) === '';
}

async function checkedInstallTarget(
  params: PluginInstallParams,
  checked: CheckedProcess,
): Promise<{ marketplace: string; listing: string } | undefined> {
  const source =
    typeof checked === 'number' ? await listCodexPlugins() : checked.listing;
  let match: { marketplace: string; listing: string } | undefined;
  for (const market of source.marketplaces) {
    if (!market || !Array.isArray(market.plugins)) continue;
    const rows = market.plugins.filter(
      (row) => row?.name === params.pluginName,
    );
    if (!rows.length || !(await sameMarketplace(market, params))) continue;
    if (match || rows.length !== 1) return;
    match = {
      marketplace: digest(market.path ?? market.name),
      listing: digest([market.name, rows[0]]),
    };
  }
  return match;
}

async function installOnDaemon(
  route: NonNullable<ReturnType<typeof codexInstallRoute>>,
  params: PluginInstallParams,
  checked: CheckedProcess | undefined,
  validateCurrent?: () => Promise<void>,
): Promise<CodexPluginInstallOutcome> {
  const name = params.pluginName.toLowerCase();
  const attemptId = randomUUID();
  const sendBefore = Date.now() + MARKETPLACE_OPERATION_TIMEOUT_MS;
  const dropped = (error: Error): CodexPluginInstallOutcome => ({
    kind: 'dropped',
    error,
  });
  const stale = new Error("Codex restarted, so this wasn't added. Try again.");
  if (checked === undefined) return dropped(stale);
  let target: Awaited<ReturnType<typeof checkedInstallTarget>>;
  try {
    target = await withTimeout(
      checkedInstallTarget(params, checked).then(async (identity) => {
        if (identity) await validateCurrent?.();
        return identity;
      }),
      MARKETPLACE_OPERATION_TIMEOUT_MS,
      'Codex marketplace operation',
    );
  } catch (error) {
    return dropped(new Error(errorMessage(error)));
  }
  if (!target) return dropped(stale);
  const conflict = codexPluginInstallConflict(name);
  if (conflict || Date.now() >= sendBefore) return dropped(conflict ?? stale);
  installsInFlight.add(name);
  const unknown = new Error('Codex may still be adding this plugin.');
  let pending = false;
  try {
    const result = await route({
      kind: 'install',
      pluginName: params.pluginName,
      ...target,
      attemptId,
      sendBefore,
    });
    if (result.kind === 'answered') return result;
    if (result.kind === 'dropped')
      return dropped(
        result.reason === 'busy'
          ? new Error(
              'Codex is still adding this plugin. Try again in a moment.',
            )
          : stale,
      );
    if (result.kind === 'failed')
      return {
        kind: 'failed',
        error: new CodexAppServerJsonRpcError(
          'plugin/install',
          'Codex refused the request.',
          result.code,
          undefined,
        ),
      };
    pending = result.pending;
  } catch {
    pending = true;
  } finally {
    if (!pending) installsInFlight.delete(name);
  }
  if (pending) {
    void route({ kind: 'settle', attemptId })
      .catch(() => undefined)
      .then(async () => {
        installsInFlight.delete(name);
        await announceLateInstallEnd();
      })
      .catch(() => undefined);
  }
  return { kind: 'unknown', error: unknown };
}

export function installCodexPlugin(
  params: PluginInstallParams,
  checkedProcess: CheckedProcess | undefined,
  validateCurrent?: () => Promise<void>,
): Promise<CodexPluginInstallOutcome> {
  const name = params.pluginName.toLowerCase();
  const conflict = codexPluginInstallConflict(name);
  if (conflict) return Promise.resolve({ kind: 'dropped', error: conflict });
  const route = codexInstallRoute();
  if (route)
    return installOnDaemon(route, params, checkedProcess, validateCurrent);
  return new Promise((resolve) => {
    let state: 'waiting' | 'sent' | 'unanswered' | 'over' = 'waiting';
    const unanswered: CodexPluginInstallOutcome = {
      kind: 'unknown',
      error: new Error('Codex may still be adding this plugin.'),
    };
    const finish = (outcome: CodexPluginInstallOutcome): void => {
      if (state === 'over') return;
      const late = state === 'unanswered';
      if (state !== 'waiting') {
        installsInFlight.delete(name);
        syncCodexInstallFence();
      }
      state = 'over';
      clearTimeout(timer);
      resolve(outcome);
      if (late) void announceLateInstallEnd().catch(() => undefined);
    };
    let timer = setTimeout(() => {
      fail(new Error("Codex wasn't ready, so this wasn't added. Try again."));
    }, MARKETPLACE_OPERATION_TIMEOUT_MS);
    const beforeSend = (processNumber: number): void => {
      if (state !== 'waiting') throw new Error('The install is over.');
      const sendConflict = codexPluginInstallConflict(name);
      if (sendConflict) throw sendConflict;
      if (processNumber !== checkedProcess)
        throw new Error("Codex restarted, so this wasn't added. Try again.");
      state = 'sent';
      installsInFlight.add(name);
      syncCodexInstallFence();
      clearTimeout(timer);
      timer = setTimeout(() => {
        state = 'unanswered';
        resolve(unanswered);
      }, INSTALL_ANSWER_LIMIT_MS);
    };
    const fail = (error: unknown): void => {
      if (state !== 'waiting' && isCodexAppServerRequestTimeoutError(error))
        return;
      const cause = error instanceof Error ? error : new Error(String(error));
      if (state === 'waiting') finish({ kind: 'dropped', error: cause });
      else if (error instanceof CodexAppServerJsonRpcError)
        finish({ kind: 'failed', error });
      else finish({ kind: 'unknown', error: cause });
    };
    withInstalledCodex(async () => {
      await validateCurrent?.();
      return getCodexRuntimeService()
        .admin()
        .request('plugin/install', params, undefined, {
          beforeSend,
          onLateResponse: () => finish(unanswered),
        });
    }).then((response) => finish({ kind: 'answered', response }), fail);
  });
}

export async function readCuratedCodexInstalledRoots(
  marketplaceName: string,
  plugins: ReadonlyArray<Pick<PluginSummary, 'id' | 'name'>>,
): Promise<Map<string, string>> {
  const roots = new Map<string, string>();
  if (!plugins.length || path.basename(marketplaceName) !== marketplaceName)
    return roots;
  const state = await readCuratedCodexState(async (codexHome) => ({
    codexHome,
    result: await withConnection((connection) =>
      connection.request('skills/list', {
        cwds: [codexHome],
        forceReload: true,
      }),
    ),
  }));
  if (!state) return roots;
  const { codexHome, result } = state;
  if (result.data.some((entry) => entry.errors.length > 0)) return roots;
  const canonicalHome = await fs.promises.realpath(codexHome);
  const cacheRoot = path.join(canonicalHome, 'plugins', 'cache');
  const skills = result.data.flatMap((entry) => entry.skills);
  for (const plugin of plugins) {
    if (!isCuratedCatalogKey(plugin.name)) continue;
    const parent = await fs.promises
      .realpath(
        path.join(codexHome, 'plugins', 'cache', marketplaceName, plugin.name),
      )
      .catch(() => null);
    if (!parent || !isPathInside(cacheRoot, parent)) continue;
    const candidates = new Set<string>();
    let invalid = false;
    for (const skill of skills.filter(
      (entry) => entry.pluginId === plugin.id,
    )) {
      const file = await fs.promises.realpath(skill.path).catch(() => null);
      if (!file || !isPathInside(parent, file)) {
        invalid = true;
        break;
      }
      const segments = path.relative(parent, file).split(path.sep);
      if (segments.length < 2 || !segments[0]) {
        invalid = true;
        break;
      }
      candidates.add(path.join(parent, segments[0]));
    }
    if (!invalid && candidates.size === 1) {
      const [candidate] = candidates;
      if (candidate) roots.set(plugin.name, candidate);
    }
  }
  return roots;
}

async function readCuratedCodexState<T>(
  read: (codexHome: string) => Promise<T>,
): Promise<T | null> {
  try {
    const { codexHome } = await withInstalledCodex(() =>
      getCodexRuntimeService().getCanonicalState(),
    );
    return await read(codexHome);
  } catch (error) {
    if (error instanceof CodexNotInstalledError) return null;
    throw error;
  }
}

const curatedRefreshAttempts = new Map<string, string>();

export async function refreshCuratedCodexPlugins(
  marketplaceName: string,
  sourceRoot: string,
): Promise<boolean> {
  let refreshed = false;
  const state = await readCuratedCodexState(async (codexHome) => ({
    codexHome,
    ...(await checkCodexPlugins()),
  }));
  if (!state) return false;
  const { codexHome, listing, codexProcess } = state;
  if (listing.marketplaceLoadErrors.length) return false;
  const marketplaces = listing.marketplaces.filter(
    (row) => row.name === marketplaceName,
  );
  if (marketplaces.length !== 1) return false;
  const marketplace = marketplaces[0];
  if (!marketplace) return false;
  const listedRoot = codexMarketplaceRootFromPath(marketplace.path);
  const expectedRoot = await fs.promises.realpath(sourceRoot);
  if (!listedRoot || (await fs.promises.realpath(listedRoot)) !== expectedRoot)
    return false;
  const plugins = marketplace.plugins.filter(
    (plugin) =>
      plugin.installed &&
      plugin.enabled &&
      isCuratedCatalogKey(plugin.name) &&
      plugin.id === `${plugin.name}@${marketplaceName}`,
  );
  const roots = await readCuratedCodexInstalledRoots(marketplaceName, plugins);
  for (const plugin of plugins) {
    const installedRoot = roots.get(plugin.name);
    if (!installedRoot || plugin.source.type !== 'local') continue;
    const stagedRoot = path.join(expectedRoot, plugin.name);
    const actualSource = await fs.promises
      .realpath(path.resolve(expectedRoot, plugin.source.path))
      .catch(() => null);
    if (actualSource !== stagedRoot) continue;
    const hash = await curatedCodexRefreshHash(
      stagedRoot,
      installedRoot,
      plugin.name,
    );
    const attemptKey = `${codexHome}:${plugin.id}`;
    if (!hash || curatedRefreshAttempts.get(attemptKey) === hash) continue;
    if (
      !curatedRefreshAttempts.has(attemptKey) &&
      curatedRefreshAttempts.size >= 256
    )
      continue;
    curatedRefreshAttempts.set(attemptKey, hash);
    const outcome = await installCodexPlugin(
      {
        marketplacePath: codexMarketplaceManifestPath(expectedRoot),
        remoteMarketplaceName: null,
        pluginName: plugin.name,
      },
      codexProcess,
    );
    if (outcome.kind === 'answered') {
      refreshed = true;
      continue;
    }
    if (outcome.kind === 'dropped') curatedRefreshAttempts.delete(attemptKey);
    process.stderr.write(
      `[plugins] Curated Codex refresh failed for ${plugin.name}: ${outcome.error.message}\n`,
    );
  }
  return refreshed;
}

export async function uninstallCodexPlugin(
  pluginId: string,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  const route = codexInstallRoute();
  if (route) {
    const sendBefore = Date.now() + MARKETPLACE_OPERATION_TIMEOUT_MS;
    await validateCurrent?.();
    const outcome = await route({
      kind: 'uninstall',
      pluginId,
      attemptId: randomUUID(),
      sendBefore,
    });
    if (outcome.kind !== 'answered')
      throw new Error('Codex did not confirm the plugin removal.');
    return;
  }
  await withConnection(async (connection) => {
    await validateCurrent?.();
    return connection.request('plugin/uninstall', { pluginId });
  });
}

function sourceKind(source: PluginSource): PluginSource['type'] {
  return source.type;
}

export function codexMarketplaceManifestPath(root: string): string {
  return path.join(root, '.agents', 'plugins', 'marketplace.json');
}

function mergePluginSummaries(input: {
  listedMarketplace?: PluginMarketplaceEntry;
  installedMarketplace?: PluginMarketplaceEntry;
}): PluginSummary[] {
  const byName = new Map<string, PluginSummary>();
  for (const plugin of input.listedMarketplace?.plugins ?? []) {
    byName.set(plugin.name.toLowerCase(), plugin);
  }
  for (const plugin of input.installedMarketplace?.plugins ?? []) {
    byName.set(plugin.name.toLowerCase(), plugin);
  }
  return Array.from(byName.values());
}

function resolveLocalPluginRoot(input: {
  sourcePath: string;
  marketplaceRoot: string | null;
}): string | null {
  if (!input.marketplaceRoot) {
    return null;
  }
  const marketplaceRoot = path.resolve(input.marketplaceRoot);
  const resolved = path.isAbsolute(input.sourcePath)
    ? path.normalize(input.sourcePath)
    : path.resolve(marketplaceRoot, input.sourcePath);
  if (!isPathInside(marketplaceRoot, resolved)) {
    return null;
  }
  return resolved;
}

export async function resolveCodexPluginInstallRoots(
  marketplaceName: string,
  options: ResolveCodexPluginInstallRootsOptions = {},
): Promise<{
  locations: CodexInstalledPluginLocation[];
  unresolved: Array<{
    pluginName: string;
    sourceKind: 'git' | 'remote' | 'local-missing' | 'local-incomplete';
    reason: string;
  }>;
  marketplaceLoadErrors: PluginInstalledResponse['marketplaceLoadErrors'];
}> {
  const response = await readPluginCopyProviderEvidence(
    'plugin/installed',
    () =>
      withConnection((connection) =>
        connection.request('plugin/installed', {
          cwds: null,
          installSuggestionPluginNames: null,
        } satisfies PluginInstalledParams),
      ),
  );
  const entry = response.marketplaces.find(
    (marketplace) => marketplace.name === marketplaceName,
  );
  if (!entry && !options.listedMarketplace) {
    return {
      locations: [],
      unresolved: [
        {
          pluginName: marketplaceName,
          sourceKind: 'local-missing',
          reason: `Codex marketplace "${marketplaceName}" was not returned by plugin/list or plugin/installed.`,
        },
      ],
      marketplaceLoadErrors: response.marketplaceLoadErrors,
    };
  }

  const marketplaceRoot =
    codexMarketplaceRootFromPath(
      entry?.path ?? options.listedMarketplace?.path,
    ) ??
    (options.installedRoot && path.isAbsolute(options.installedRoot)
      ? options.installedRoot
      : null);
  const plugins = mergePluginSummaries({
    listedMarketplace: options.listedMarketplace,
    installedMarketplace: entry,
  });
  const locations: CodexInstalledPluginLocation[] = [];
  const unresolved: Array<{
    pluginName: string;
    sourceKind: 'git' | 'remote' | 'local-missing' | 'local-incomplete';
    reason: string;
  }> = [];

  if (plugins.length === 0) {
    const marketplaceRootPresent =
      !!marketplaceRoot && fs.existsSync(marketplaceRoot);
    unresolved.push(
      marketplaceRootPresent
        ? {
            pluginName: marketplaceName,
            sourceKind: 'local-missing',
            reason: `Codex marketplace "${marketplaceName}" did not report any plugins.`,
          }
        : {
            pluginName: marketplaceName,
            sourceKind: 'local-incomplete',
            reason: `Codex marketplace "${marketplaceName}" has no checkout at ${marketplaceRoot ?? 'an unresolved path'} yet; the marketplace checkout looks incomplete.`,
          },
    );
  }

  for (const plugin of plugins) {
    const kind = sourceKind(plugin.source);
    if (plugin.source.type === 'local') {
      const installRoot = resolveLocalPluginRoot({
        sourcePath: plugin.source.path,
        marketplaceRoot,
      });
      if (!installRoot) {
        unresolved.push({
          pluginName: plugin.name,
          sourceKind: 'local-missing',
          reason: `Local Codex plugin "${plugin.name}" reported path "${plugin.source.path}", but it could not be resolved inside the marketplace root.`,
        });
        continue;
      }
      const manifestPath = path.join(
        installRoot,
        '.codex-plugin',
        'plugin.json',
      );
      if (fs.existsSync(manifestPath)) {
        locations.push({
          pluginName: plugin.name,
          marketplaceName:
            entry?.name ?? options.listedMarketplace?.name ?? marketplaceName,
          installRoot,
        });
      } else if (fs.existsSync(installRoot)) {
        unresolved.push({
          pluginName: plugin.name,
          sourceKind: 'local-missing',
          reason: `Local Codex plugin "${plugin.name}" did not contain .codex-plugin/plugin.json at ${installRoot}.`,
        });
      } else {
        unresolved.push({
          pluginName: plugin.name,
          sourceKind: 'local-incomplete',
          reason: `Local Codex plugin "${plugin.name}" has no checkout at ${installRoot} yet; the marketplace checkout looks incomplete.`,
        });
      }
      continue;
    }

    unresolved.push({
      pluginName: plugin.name,
      sourceKind: plugin.source.type === 'git' ? 'git' : 'remote',
      reason: `Codex plugin "${plugin.name}" uses ${kind} source; the app-server protocol does not expose a materialized install path for this source type yet.`,
    });
  }

  return {
    locations,
    unresolved,
    marketplaceLoadErrors: response.marketplaceLoadErrors,
  };
}
