import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  access,
  mkdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  cleanupCodeGraphBaseStaging,
  getCodeGraphBaseVariantDir,
  installCodeGraphBaseGeneration,
  prepareCodeGraphBaseStaging,
  readPublishedCodeGraphBase,
  type CodeGraphBaseIdentity,
  type ValidatedCodeGraphBase,
} from '@canopy/code-graph/base-graph';
import {
  CODE_GRAPH_CUSTOM_LANGUAGES_CONFIG_MAX_BYTES,
  CODE_GRAPH_CUSTOM_LANGUAGES_CONFIG_RELATIVE_PATH,
  CODE_GRAPH_CUSTOM_TAGS_MAX_BYTES,
  CODE_GRAPH_CUSTOM_WASM_MAX_BYTES,
  CODE_GRAPH_NO_CUSTOM_LANGUAGES_FINGERPRINT,
  customLanguagesConfigPath,
  fingerprintCustomLanguageInputs,
  parseCustomLanguagesConfig,
  readBoundedCodeGraphCustomLanguageFile,
  validateCustomLanguageEntries,
} from '@canopy/code-graph/languages/custom-config';
import { CodeGraphIoError } from '@canopy/code-graph/io-failure';
import {
  codeGraphBaseBuildKey as codeGraphBaseRunnerKey,
  codeGraphRepoShadowDir,
  codeGraphRepoShadowKey,
} from '@canopy/code-graph/host/base-seed';
import {
  CodeGraphWorkerBuildError,
  type CodeGraphBuildScheduler,
} from '@canopy/code-graph/host/build-scheduler';
import type { CodeGraphWorkerBuildResponse } from '@canopy/code-graph/host/build-protocol';
import type { CodeGraphReadScheduler } from '@canopy/code-graph/host/read-scheduler';
import type { CodeGraphBaseIdentityReadResult } from '@canopy/code-graph/host/read-protocol';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import {
  codeGraphBuildRefusal,
  codeGraphScopeNotFoundError,
} from '@canopy/core-runtime/node/code-graph';
import type { WorkerGitRepoShadowHost } from '@canopy/core-runtime/node/git';
import type { CodeGraphWorkspaceRepository } from '@canopy/core-runtime/node/code-graph/workspace-sources';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  REPO_SHADOW_PIN_RENEW_MS,
  WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS,
  type WorkerCodeGraphBuildParams,
  type WorkerCodeGraphBuildResult,
  type WorkerGitRecordedRepositoryScope as RepoShadowScope,
} from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';

// CAN-9905 S1: the workspace base graphs build here, each under an in-process
// pin of the daemon's repo shadow (CAN-9912). Electron main keeps the cadence
// (CAN-5619) and sends `worker.codeGraph.build`.

export interface CodeGraphWorkspaceBasePorts {
  readonly dataRoot: string;
  readonly resourcesDir: string;
  readonly builds: CodeGraphBuildScheduler;
  readonly reads: Pick<CodeGraphReadScheduler, 'run'>;
  /** The daemon's shadow writer; absent where it composes none. */
  readonly shadow: () => WorkerGitRepoShadowHost | undefined;
  available(this: void, workspaceId: string): boolean;
  canonicalRepoRoot(this: void, configured: string): Promise<string>;
  /** The workspace's repositories from its trusted manifest; null: no bases. */
  repositories(
    this: void,
    workspaceId: string,
  ): Promise<readonly CodeGraphWorkspaceRepository[] | null>;
}

type CodeGraphBuildDiagnosticDetail = Record<string, unknown>;
/** A failed base build's classes and stage, never a path or message. */
function recordCodeGraphBuildDiagnostic(record: {
  detail: CodeGraphBuildDiagnosticDetail;
}): void {
  if (record.detail.outcome === 'failure')
    process.stderr.write(
      `${JSON.stringify({ level: 'warn', message: 'code graph base build failed', details: record.detail })}\n`,
    );
}

let ports: CodeGraphWorkspaceBasePorts | null = null;

export function configureCodeGraphWorkspaceBases(
  next: CodeGraphWorkspaceBasePorts | null,
): void {
  ports = next;
  stopped = next === null;
}

function port(): CodeGraphWorkspaceBasePorts {
  if (ports === null) throw new Error(CODE_GRAPH_UNAVAILABLE_MESSAGE);
  return ports;
}

export const CODE_GRAPH_UNAVAILABLE_MESSAGE =
  'Code graph generation is unavailable.';
const isCodeGraphAvailableForWorkspace = (workspaceId: string): boolean =>
  ports?.available(workspaceId) === true;
const getDataDir = (): string => port().dataRoot;
const resolveWorkspaceReferenceRepoPath = (
  configured: string,
): Promise<string> => port().canonicalRepoRoot(configured);
type StartupEvent = {
  event: 'repo-started' | 'worker-started';
  mode?: 'cold' | 'incremental';
};
// Relayed to Electron main's startup recorder with the answer (CAN-9905 Q10).
const startupEvents = new AsyncLocalStorage<StartupEvent[]>();
function recordRealisticStartupPerformanceEvent(
  event: string,
  details: { mode?: 'cold' | 'incremental' } & Record<string, unknown>,
): void {
  startupEvents.getStore()?.push({
    event: event.endsWith('repo-started') ? 'repo-started' : 'worker-started',
    ...(details.mode && { mode: details.mode }),
  });
}
const runCodeGraphWorkerRead: CodeGraphReadScheduler['run'] = (input) =>
  port().reads.run(input);
const cancelBuild = (key: string): Promise<void> => port().builds.cancel(key);

const variantLocks = new Map<string, Promise<unknown>>();

function withCodeGraphBaseVariantLock<T>(
  variantDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = variantLocks.get(variantDir) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  variantLocks.set(variantDir, settled);
  void settled.finally(() => {
    if (variantLocks.get(variantDir) === settled)
      variantLocks.delete(variantDir);
  });
  return run;
}

async function retireCodeGraphBaseVariantsIn(shadowDir: string): Promise<void> {
  const prefix = `${shadowDir}${path.sep}`;
  await Promise.all(
    Array.from(variantLocks.entries())
      .filter(([variantDir]) => variantDir.startsWith(prefix))
      .map(([, lock]) => lock.catch(() => undefined)),
  );
}

const PIN_HOLDER = {
  clientInstanceId: 'core-daemon:code-graph',
  transportLeaseId: 'in-process',
};

/** Runs `fn` under an in-process pin, renewed until it settles (CAN-9912). */
async function withRepoShadowLease<T>(
  scope: RepoShadowScope,
  options: { readonly force: boolean; readonly signal: AbortSignal },
  fn: (lease: {
    checkoutPath: string;
    headSha: string;
    assertLive(this: void): void;
  }) => Promise<T>,
): Promise<T> {
  const shadow = port().shadow();
  const manager = shadow?.manager;
  if (shadow === undefined || manager === undefined)
    throw new Error(CODE_GRAPH_UNAVAILABLE_MESSAGE);
  const context: CanopyHandlerContext = {
    requestId: randomUUID(),
    caller: {
      principalId: 'core',
      clientInstanceId: PIN_HOLDER.clientInstanceId,
      authorityId: 'local',
      interfaceKind: 'daemon',
      grants: [],
    },
    metadata: {},
    signal: options.signal,
  };
  const repoRoot = await shadow.resolveRepository(scope, context, false);
  const grant = await manager.acquirePin(repoRoot, shadow.git(context), {
    holder: PIN_HOLDER,
    force: options.force,
    signal: options.signal,
  });
  const renewal = setInterval(() => {
    try {
      manager.renewPin(grant.leaseId, PIN_HOLDER);
    } catch {
      clearInterval(renewal);
    }
  }, REPO_SHADOW_PIN_RENEW_MS);
  renewal.unref?.();
  try {
    return await fn({
      checkoutPath: grant.checkoutPath,
      headSha: grant.headSha,
      assertLive: () => {
        if (!manager.pinIsLive(grant.leaseId, PIN_HOLDER))
          throw new Error(
            'The repository shadow is no longer held for this build.',
          );
      },
    });
  } finally {
    clearInterval(renewal);
    manager.releasePin(grant.leaseId, PIN_HOLDER);
  }
}

export interface DesiredBaseRepository {
  repoId: string;
  repoPath: string;
}

export interface DesiredBaseWorkspace {
  workspaceId: string;
  customLanguageRepoPath: string | null;
  repositories: DesiredBaseRepository[];
}

export interface CodeGraphBaseMaintenanceOutcome {
  repoId: string;
  ok: boolean;
  message?: string;
}

const SNAPSHOT_COMPLETE_FILE = '.complete';
const desiredWorkspaces = new Map<string, DesiredBaseWorkspace>();
const preparedCustomLanguageFingerprints = new Map<string, string>();
const activeCustomLanguageSnapshotMaterializations = new Map<
  string,
  Promise<string>
>();
const activeBaseKeysByRepo = new Map<string, Set<string>>();
const activeMaintenance = new Map<
  string,
  Promise<CodeGraphBaseMaintenanceOutcome>
>();
const activeMaintenanceOwners = new Map<string, Set<string>>();
const baseSummaryRepairAttempts = new Map<
  string,
  Promise<CodeGraphBaseMaintenanceOutcome>
>();
const baseSummaryRepairVariants = new Map<
  string,
  Promise<CodeGraphBaseMaintenanceOutcome>
>();
const baseSummaryRepairVariantOwners = new Map<string, Set<string>>();
const baseSummaryRepairCooldownUntil = new Map<string, number>();
const BASE_SUMMARY_REPAIR_COOLDOWN_MS = 5 * 60 * 1_000;
interface ActiveShadowPreparation {
  ownerWorkspaceIds: Set<string>;
  controller: AbortController;
}

function codeGraphBaseBuildPriority(
  forceRefresh: boolean,
): 'agent' | 'maintenance' {
  return forceRefresh ? 'agent' : 'maintenance';
}
const activeShadowPreparationControllers = new Map<
  string,
  ActiveShadowPreparation
>();
const retiringRepoRoots = new Set<string>();
let stopped = true;

function roundMs(value: number): number {
  return Math.round(Math.max(0, value) * 10) / 10;
}

function snapshotRoot(fingerprint: string): string {
  return path.join(getDataDir(), 'code-graph-language-snapshots', fingerprint);
}

function workspaceFingerprintPath(workspaceId: string): string {
  const workspaceKey = createHash('sha256').update(workspaceId).digest('hex');
  return path.join(
    getDataDir(),
    'code-graph-workspace-fingerprints',
    workspaceKey,
  );
}

async function persistPreparedCustomLanguageFingerprint(
  workspaceId: string,
  fingerprint: string,
): Promise<void> {
  const fingerprintPath = workspaceFingerprintPath(workspaceId);
  await mkdir(path.dirname(fingerprintPath), { recursive: true });
  const staged = `${fingerprintPath}.${randomUUID()}.tmp`;
  await writeFile(staged, fingerprint);
  await renameWithRetry(staged, fingerprintPath).catch(async (error) => {
    await rm(staged, { force: true });
    throw error;
  });
  preparedCustomLanguageFingerprints.set(workspaceId, fingerprint);
}

async function snapshotExists(root: string): Promise<boolean> {
  try {
    await access(path.join(root, SNAPSHOT_COMPLETE_FILE));
    return true;
  } catch {
    return false;
  }
}

function materializeCustomLanguageSnapshot(
  sourceRoot: string | null,
  fingerprint: string,
  beforeSwitch?: () => void,
): Promise<string> {
  const active = activeCustomLanguageSnapshotMaterializations.get(fingerprint);
  if (active !== undefined) {
    return active;
  }
  const materialization = performCustomLanguageSnapshotMaterialization(
    sourceRoot,
    fingerprint,
    beforeSwitch,
  );
  activeCustomLanguageSnapshotMaterializations.set(
    fingerprint,
    materialization,
  );
  const clearActiveMaterialization = (): void => {
    if (
      activeCustomLanguageSnapshotMaterializations.get(fingerprint) ===
      materialization
    ) {
      activeCustomLanguageSnapshotMaterializations.delete(fingerprint);
    }
  };
  void materialization.then(
    clearActiveMaterialization,
    clearActiveMaterialization,
  );
  return materialization;
}

async function performCustomLanguageSnapshotMaterialization(
  sourceRoot: string | null,
  fingerprint: string,
  beforeSwitch?: () => void,
): Promise<string> {
  const destination = snapshotRoot(fingerprint);
  if (await snapshotExists(destination)) {
    return destination;
  }
  const staging = `${destination}.staging-${randomUUID()}`;
  await mkdir(staging, { recursive: true });
  try {
    if (sourceRoot !== null) {
      const sourceConfigPath = customLanguagesConfigPath(sourceRoot);
      const realSourceRoot = await realpath(sourceRoot).catch(() =>
        path.resolve(sourceRoot),
      );
      const expectedConfigPath = path.join(
        realSourceRoot,
        ...CODE_GRAPH_CUSTOM_LANGUAGES_CONFIG_RELATIVE_PATH.split('/'),
      );
      const configRead = await readBoundedCodeGraphCustomLanguageFile(
        sourceConfigPath,
        expectedConfigPath,
        CODE_GRAPH_CUSTOM_LANGUAGES_CONFIG_MAX_BYTES,
      );
      if (configRead.kind === 'present') {
        const configBytes = configRead.bytes;
        const destinationConfigPath = customLanguagesConfigPath(staging);
        await mkdir(path.dirname(destinationConfigPath), { recursive: true });
        await writeFile(destinationConfigPath, configBytes);
        const parsed = parseCustomLanguagesConfig(configBytes.toString('utf8'));
        if (parsed.ok) {
          const configDir = path.dirname(sourceConfigPath);
          const realConfigDir = path.dirname(expectedConfigPath);
          const destinationConfigDir = path.dirname(destinationConfigPath);
          const { entries } = validateCustomLanguageEntries(parsed.rawEntries);
          const referencedPaths = new Map<string, number>();
          for (const entry of entries) {
            referencedPaths.set(
              entry.wasmFile,
              Math.max(
                referencedPaths.get(entry.wasmFile) ?? 0,
                CODE_GRAPH_CUSTOM_WASM_MAX_BYTES,
              ),
            );
            for (const tagsFile of entry.tagsFiles) {
              referencedPaths.set(
                tagsFile,
                Math.max(
                  referencedPaths.get(tagsFile) ?? 0,
                  CODE_GRAPH_CUSTOM_TAGS_MAX_BYTES,
                ),
              );
            }
          }
          const orderedPaths = Array.from(referencedPaths.entries()).sort(
            ([a], [b]) => a.localeCompare(b),
          );
          for (const [relativePath, maxBytes] of orderedPaths) {
            const fileRead = await readBoundedCodeGraphCustomLanguageFile(
              path.resolve(configDir, relativePath),
              path.resolve(realConfigDir, relativePath),
              maxBytes,
            );
            if (fileRead.kind !== 'present') {
              continue;
            }
            const destinationPath = path.resolve(
              destinationConfigDir,
              relativePath,
            );
            await mkdir(path.dirname(destinationPath), { recursive: true });
            await writeFile(destinationPath, fileRead.bytes);
          }
        }
      }
    }
    const capturedFingerprint = await fingerprintCustomLanguageInputs(staging);
    if (capturedFingerprint.value !== fingerprint) {
      throw new Error(
        'Custom-language snapshot fingerprint changed while copying.',
      );
    }
    await writeFile(path.join(staging, SNAPSHOT_COMPLETE_FILE), fingerprint);
    await mkdir(path.dirname(destination), { recursive: true });
    // CAN-9912: an expired shadow pin never switches a snapshot in.
    beforeSwitch?.();
    await rename(staging, destination).catch(async (error: unknown) => {
      if (await snapshotExists(destination)) {
        return;
      }
      // A process can be interrupted after creating an older snapshot but
      // before writing its completion marker. Such a directory is never a
      // valid destination and prevents the atomic rename on macOS. Remove it
      // and retry; if another writer wins that race, accept its complete copy.
      await rm(destination, { recursive: true, force: true });
      await rename(staging, destination).catch(
        async (retryError: unknown): Promise<void> => {
          if (!(await snapshotExists(destination))) {
            throw retryError ?? error;
          }
        },
      );
    });
    return destination;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function prepareWorkspaceCustomLanguages(
  workspace: DesiredBaseWorkspace,
  options?: { forceRefresh?: boolean },
): Promise<{ fingerprint: string; snapshotPath: string } | null> {
  if (!isCodeGraphAvailableForWorkspace(workspace.workspaceId)) {
    return null;
  }
  if (workspace.customLanguageRepoPath === null) {
    const prepared = {
      fingerprint: CODE_GRAPH_NO_CUSTOM_LANGUAGES_FINGERPRINT,
      snapshotPath: await materializeCustomLanguageSnapshot(
        null,
        CODE_GRAPH_NO_CUSTOM_LANGUAGES_FINGERPRINT,
      ),
    };
    await persistPreparedCustomLanguageFingerprint(
      workspace.workspaceId,
      prepared.fingerprint,
    );
    return prepared;
  }
  const preparationKey = `custom-languages:${workspace.workspaceId}:${randomUUID()}`;
  const controller = new AbortController();
  try {
    activeShadowPreparationControllers.set(preparationKey, {
      ownerWorkspaceIds: new Set([workspace.workspaceId]),
      controller,
    });
    // The workspace's own repository, leased from the daemon's shadow
    // owner for the whole fingerprint and snapshot (CAN-9912).
    const prepared = await withRepoShadowLease(
      { workspaceId: workspace.workspaceId },
      { force: options?.forceRefresh === true, signal: controller.signal },
      async (lease) => {
        if (
          stopped ||
          !isCodeGraphAvailableForWorkspace(workspace.workspaceId)
        ) {
          return null;
        }
        const fingerprint = await fingerprintCustomLanguageInputs(
          lease.checkoutPath,
        );
        const snapshotPath = await materializeCustomLanguageSnapshot(
          lease.checkoutPath,
          fingerprint.value,
          lease.assertLive,
        );
        // The fingerprint switch is fenced and persisted under the pin too.
        lease.assertLive();
        await persistPreparedCustomLanguageFingerprint(
          workspace.workspaceId,
          fingerprint.value,
        );
        return { fingerprint: fingerprint.value, snapshotPath };
      },
    );
    return prepared;
  } catch {
    return null;
  } finally {
    if (
      activeShadowPreparationControllers.get(preparationKey)?.controller ===
      controller
    ) {
      activeShadowPreparationControllers.delete(preparationKey);
    }
  }
}

/**
 * The recorded identity a base's shadow lease names: a workspace that records
 * this repository under this id, preferring one that names the same path.
 */
function leaseScope(
  repository: DesiredBaseRepository,
  ownerWorkspaceIds: readonly string[],
): RepoShadowScope {
  const workspaceId =
    ownerWorkspaceIds.find((id) =>
      desiredWorkspaces
        .get(id)
        ?.repositories.some(
          (candidate) =>
            candidate.repoId === repository.repoId &&
            candidate.repoPath === repository.repoPath,
        ),
    ) ?? ownerWorkspaceIds[0];
  return repository.repoId === WORKSPACE_ROOT_REPO_ID
    ? { workspaceId }
    : { workspaceId, repoId: repository.repoId };
}

function trackActiveBaseKey(repoRoot: string, key: string): void {
  const keys = activeBaseKeysByRepo.get(repoRoot) ?? new Set<string>();
  keys.add(key);
  activeBaseKeysByRepo.set(repoRoot, keys);
}

function untrackActiveBaseKey(repoRoot: string, key: string): void {
  const keys = activeBaseKeysByRepo.get(repoRoot);
  keys?.delete(key);
  if (keys?.size === 0) {
    activeBaseKeysByRepo.delete(repoRoot);
  }
}

function availableOwnerWorkspaceIds(workspaceIds: readonly string[]): string[] {
  return Array.from(
    new Set(
      workspaceIds
        .map((id) => id.trim())
        .filter(Boolean)
        .filter(isCodeGraphAvailableForWorkspace),
    ),
  );
}

async function workspaceOwnersForRepositoryVariant(
  repository: DesiredBaseRepository,
  customLanguagesFingerprint: string,
  canonicalRepoRoot: string,
): Promise<string[]> {
  const owners: string[] = [];
  for (const workspace of Array.from(desiredWorkspaces.values())) {
    if (
      preparedCustomLanguageFingerprints.get(workspace.workspaceId) !==
        customLanguagesFingerprint ||
      !isCodeGraphAvailableForWorkspace(workspace.workspaceId)
    ) {
      continue;
    }
    for (const candidate of workspace.repositories) {
      if (candidate.repoId !== repository.repoId) continue;
      const candidateCanonicalRoot =
        candidate.repoPath === repository.repoPath
          ? canonicalRepoRoot
          : await resolveWorkspaceReferenceRepoPath(candidate.repoPath).catch(
              () => null,
            );
      if (candidateCanonicalRoot === canonicalRepoRoot) {
        owners.push(workspace.workspaceId);
        break;
      }
    }
  }
  return availableOwnerWorkspaceIds(owners);
}

/**
 * The current generation from its manifest, once the read worker confirms its
 * database carries that identity. Main never opens the database, but a
 * generation it cannot vouch for must not be skipped as current or copied into
 * the next build, where finalization would reject every incremental rebuild.
 * A rejected generation yields null, so maintenance rebuilds from scratch.
 */
/** Readonly admission decision only: never opens a writer or validates graph facts. */
async function publishedSummaryRepairState(
  runnerKey: string,
  dbPath: string,
  diagnosticOwner?: string,
): Promise<'ready' | 'pending' | 'unavailable'> {
  try {
    const summary = await runCodeGraphWorkerRead({
      key: runnerKey,
      kind: 'base-validation',
      ...(diagnosticOwner === undefined
        ? {}
        : { diagnosticOwner: { projectId: diagnosticOwner, worktreeId: '' } }),
      request: { dbPath, task: { kind: 'readonly-summary' } },
    });
    if (!summary.ok || summary.result.kind !== 'readonly-summary')
      return 'unavailable';
    const projection = summary.result.value;
    return projection.state === 'ready' || projection.state === 'pending'
      ? projection.state
      : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

async function readUsableCodeGraphBase(
  runnerKey: string,
  variantDir: string,
  identity: CodeGraphBaseIdentity,
  diagnosticOwner: string | undefined,
): Promise<ValidatedCodeGraphBase | null> {
  const published = await readPublishedCodeGraphBase({
    variantDir,
    identity,
    validation: 'manifest-only',
  });
  if (published === null) {
    return null;
  }
  const diagnostic =
    diagnosticOwner === undefined
      ? undefined
      : { projectId: diagnosticOwner, worktreeId: '' };
  const response = await runCodeGraphWorkerRead({
    key: runnerKey,
    kind: 'base-validation',
    ...(diagnostic === undefined ? {} : { diagnosticOwner: diagnostic }),
    request: {
      dbPath: published.dbPath,
      task: {
        kind: 'base-identity',
        identity,
        gitHead: published.manifest.gitHead,
      },
    },
  });
  if (!response.ok) {
    throw new Error(response.message);
  }
  if (response.result.kind !== 'base-identity') {
    throw new Error('Code-graph read worker returned an unexpected result.');
  }
  const identityRead: CodeGraphBaseIdentityReadResult = response.result.value;
  if (identityRead.state === 'readable') {
    const matches = identityRead.matches;
    return matches.schema &&
      matches.extractor &&
      matches.canonicalRoot &&
      matches.customLanguagesFingerprint &&
      matches.repoId &&
      matches.gitHead &&
      matches.completed
      ? published
      : null;
  }
  if (identityRead.state === 'missing') return null;

  // Preserve the existing full validator as a fallback when the metadata-only
  // probe cannot safely decide (e.g. older or damaged schemas).
  const fallback = await runCodeGraphWorkerRead({
    key: runnerKey,
    kind: 'base-validation',
    ...(diagnostic === undefined ? {} : { diagnosticOwner: diagnostic }),
    request: {
      dbPath: published.dbPath,
      task: {
        kind: 'validate-base',
        identity,
        gitHead: published.manifest.gitHead,
      },
    },
  });
  if (!fallback.ok) throw new Error(fallback.message);
  if (fallback.result.kind !== 'validate-base') {
    throw new Error('Code-graph read worker returned an unexpected result.');
  }
  return fallback.result.value ? published : null;
}

async function maintainBase(
  repository: DesiredBaseRepository,
  customLanguages: { fingerprint: string; snapshotPath: string },
  options?: {
    ownerWorkspaceIds?: readonly string[];
    forceRefresh?: boolean;
    summaryProjectionRepair?: true;
  },
): Promise<CodeGraphBaseMaintenanceOutcome> {
  const requestedOwnerWorkspaceIds =
    options?.ownerWorkspaceIds ??
    Array.from(desiredWorkspaces.values())
      .filter((workspace) =>
        workspace.repositories.some(
          (candidate) =>
            candidate.repoId === repository.repoId &&
            candidate.repoPath === repository.repoPath,
        ),
      )
      .map((workspace) => workspace.workspaceId);
  const canonicalRepoRoot = await resolveWorkspaceReferenceRepoPath(
    repository.repoPath,
  );
  const ownerWorkspaceIds = availableOwnerWorkspaceIds([
    ...requestedOwnerWorkspaceIds.filter((workspaceId) =>
      desiredWorkspaces.has(workspaceId),
    ),
    ...(await workspaceOwnersForRepositoryVariant(
      repository,
      customLanguages.fingerprint,
      canonicalRepoRoot,
    )),
  ]);
  if (ownerWorkspaceIds.length === 0) {
    return {
      repoId: repository.repoId,
      ok: false,
      message: CODE_GRAPH_UNAVAILABLE_MESSAGE,
    };
  }
  if (stopped || retiringRepoRoots.has(canonicalRepoRoot)) {
    return {
      repoId: repository.repoId,
      ok: false,
      message: 'Code graph maintenance is no longer required.',
    };
  }
  const runnerKey = codeGraphBaseRunnerKey(canonicalRepoRoot, {
    repoId: repository.repoId,
    customLanguagesFingerprint: customLanguages.fingerprint,
  });
  const existing = activeMaintenance.get(runnerKey);
  if (existing !== undefined) {
    const owners = activeMaintenanceOwners.get(runnerKey) ?? new Set<string>();
    for (const owner of ownerWorkspaceIds) owners.add(owner);
    activeMaintenanceOwners.set(runnerKey, owners);
    port().builds.updateBuildOwners(
      runnerKey,
      Array.from(owners).filter(isCodeGraphAvailableForWorkspace),
    );
    return await existing;
  }
  const activeOwners = new Set(ownerWorkspaceIds);
  activeMaintenanceOwners.set(runnerKey, activeOwners);
  const shadowPreparationController = new AbortController();
  activeShadowPreparationControllers.set(runnerKey, {
    ownerWorkspaceIds: activeOwners,
    controller: shadowPreparationController,
  });
  const enabledOwners = (): string[] =>
    availableOwnerWorkspaceIds(Array.from(activeOwners));
  trackActiveBaseKey(canonicalRepoRoot, runnerKey);
  recordRealisticStartupPerformanceEvent(
    'startup:code-graph-base:repo-started',
    {
      ownerCount: ownerWorkspaceIds.length,
      forced: options?.forceRefresh === true,
    },
  );

  const maintenance = withRepoShadowLease(
    leaseScope(repository, ownerWorkspaceIds),
    {
      force: options?.forceRefresh === true,
      signal: shadowPreparationController.signal,
    },
    async (lease) => {
      if (
        stopped ||
        retiringRepoRoots.has(canonicalRepoRoot) ||
        enabledOwners().length === 0
      ) {
        return {
          repoId: repository.repoId,
          ok: false,
          message: CODE_GRAPH_UNAVAILABLE_MESSAGE,
        };
      }
      const identity = {
        repoId: repository.repoId,
        canonicalRepoRoot,
        customLanguagesFingerprint: customLanguages.fingerprint,
      };
      const variantDir = getCodeGraphBaseVariantDir(
        codeGraphRepoShadowDir(getDataDir(), canonicalRepoRoot),
        identity,
      );
      const gitHead = lease.headSha;
      // Main reads the manifest; the read worker checks the generation's
      // identifying rows before it is trusted as current or as a seed.
      let published = await withCodeGraphBaseVariantLock(
        variantDir,
        async () => {
          await cleanupCodeGraphBaseStaging(variantDir);
          return readUsableCodeGraphBase(
            runnerKey,
            variantDir,
            identity,
            enabledOwners()[0],
          );
        },
      );
      if (
        options?.summaryProjectionRepair === true &&
        published !== null &&
        published.manifest.gitHead === gitHead
      ) {
        const state = await publishedSummaryRepairState(
          runnerKey,
          published.dbPath,
          enabledOwners()[0],
        );
        if (
          stopped ||
          retiringRepoRoots.has(canonicalRepoRoot) ||
          enabledOwners().length === 0
        ) {
          return {
            repoId: repository.repoId,
            ok: false,
            message: CODE_GRAPH_UNAVAILABLE_MESSAGE,
          };
        }
        if (state === 'ready') return { repoId: repository.repoId, ok: true };
        if (state === 'unavailable') {
          return {
            repoId: repository.repoId,
            ok: false,
            message: 'The retained code-graph summary could not be verified.',
          };
        }
        // Only a confirmed pending projection reaches staging. Published bytes
        // remain readonly and all ordinary activeMaintenance/variant fences apply.
      }
      if (
        published?.manifest.gitHead === gitHead &&
        options?.summaryProjectionRepair !== true
      ) {
        return { repoId: repository.repoId, ok: true };
      }
      const mode = published === null ? 'cold' : 'incremental';
      recordRealisticStartupPerformanceEvent(
        'startup:code-graph-base:worker-started',
        { mode },
      );
      const trigger =
        options?.summaryProjectionRepair === true
          ? 'summary-projection-repair'
          : options?.forceRefresh
            ? 'manual-shadow-refresh'
            : 'shadow-maintenance';
      const buildStartedAt = performance.now();
      let buildAttemptId: string | undefined;
      const recordBaseBuild = (
        outcome: 'success' | 'failure',
        extra: Partial<CodeGraphBuildDiagnosticDetail> = {},
      ): void => {
        // Local diagnostic for this base build.
        recordCodeGraphBuildDiagnostic({
          detail: {
            scope: 'base',
            trigger,
            outcome,
            ...(buildAttemptId === undefined
              ? {}
              : { attemptId: buildAttemptId }),
            repoId: repository.repoId,
            totalMs: roundMs(performance.now() - buildStartedAt),
            ...extra,
          },
        });
      };
      // Cloning the published generation into staging is this build's copy.
      let seedCopyMs = 0;
      const staging = await withCodeGraphBaseVariantLock(
        variantDir,
        async () => {
          const copyStartedAt = performance.now();
          try {
            return await prepareCodeGraphBaseStaging({
              variantDir,
              sourceDbPath: published?.dbPath,
            });
          } finally {
            seedCopyMs = performance.now() - copyStartedAt;
          }
        },
      ).catch(() => {
        recordBaseBuild('failure', { failureStage: 'seed-preparation' });
        return null;
      });
      if (staging === null) {
        return {
          repoId: repository.repoId,
          ok: false,
          message: 'Failed to prepare the published graph for updating.',
        };
      }
      let failureStage: 'worker-build' | 'publication' = 'worker-build';
      // The worker's closed class and errno; its message stays in process.
      let workerFailure: Partial<CodeGraphBuildDiagnosticDetail> = {};
      try {
        if (enabledOwners().length === 0) {
          throw new CodeGraphWorkerBuildError(
            'unavailable',
            CODE_GRAPH_UNAVAILABLE_MESSAGE,
          );
        }
        const buildHandle = port().builds.beginBuild(
          runnerKey,
          {
            dbPath: staging.dbPath,
            worktreeRootPath: lease.checkoutPath,
            customLanguagesRootPath: customLanguages.snapshotPath,
            resourcesDir: port().resourcesDir,
            repositories: [
              { repoId: repository.repoId, rootPath: lease.checkoutPath },
            ],
            options: {},
            baseFinalization: {
              identity,
              gitHead,
              ...(options?.summaryProjectionRepair === true
                ? { repairSummaryProjection: true }
                : {}),
            },
            timings: { seedCopyMs: roundMs(seedCopyMs) },
          },
          {
            priority: codeGraphBaseBuildPriority(
              options?.forceRefresh === true,
            ),
            metadata: {
              scope: 'workspace-shadow',
              workspaceIds: enabledOwners(),
              repositoryId: repository.repoId,
              label: path.basename(repository.repoPath),
              trigger,
            },
          },
        );
        buildAttemptId = buildHandle.attemptId ?? undefined;
        let response: CodeGraphWorkerBuildResponse;
        try {
          response = await buildHandle.promise;
        } finally {
          buildAttemptId = buildHandle.attemptId ?? undefined;
        }
        if (!response.ok) {
          workerFailure = {
            ...(response.failureClass === undefined
              ? {}
              : { failureClass: response.failureClass }),
            ...(response.errno === undefined ? {} : { errno: response.errno }),
          };
          throw new Error(response.message);
        }
        if (response.baseFinalized !== true) {
          throw new Error(
            'The code graph worker did not finalize the base for publication.',
          );
        }
        if (enabledOwners().length === 0) {
          throw new CodeGraphWorkerBuildError(
            'unavailable',
            CODE_GRAPH_UNAVAILABLE_MESSAGE,
          );
        }
        failureStage = 'publication';
        let installMs = 0;
        published = await withCodeGraphBaseVariantLock(variantDir, async () => {
          if (enabledOwners().length === 0) {
            throw new CodeGraphWorkerBuildError(
              'unavailable',
              CODE_GRAPH_UNAVAILABLE_MESSAGE,
            );
          }
          // The worker already recorded metadata, truncated the WAL, and ran
          // the full integrity check; this only renames and swaps manifests.
          const installStartedAt = performance.now();
          try {
            return await installCodeGraphBaseGeneration({
              variantDir,
              stagingDir: staging.stagingDir,
              identity,
              gitHead,
              flushRequiresWriteHandle: process.platform === 'win32',
              // CAN-9912: an expired shadow pin never publishes a base.
              beforeSwitch: lease.assertLive,
            });
          } finally {
            installMs = performance.now() - installStartedAt;
          }
        });
        recordBaseBuild('success', {
          filesScanned: response.result.filesScanned,
          filesParsed: response.result.filesParsed,
          installMs: roundMs(installMs),
        });
        return { repoId: repository.repoId, ok: true };
      } catch (error) {
        const ioDetail: Partial<CodeGraphBuildDiagnosticDetail> =
          error instanceof CodeGraphIoError
            ? {
                failureClass: error.failureClass,
                ...(error.code === undefined ? {} : { errno: error.code }),
              }
            : workerFailure;
        if (
          error instanceof CodeGraphIoError &&
          error.kind === 'durability-unverified'
        ) {
          // Published and current, but its switch is not known durable; its
          // staging is already the generation. A crash that loses the switch
          // leaves the prior generation, which the next cycle rebuilds.
          recordBaseBuild('failure', {
            failureStage: 'publication-durability',
            ...ioDetail,
          });
          return { repoId: repository.repoId, ok: true };
        }
        await rm(staging.stagingDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
        recordBaseBuild('failure', { failureStage, ...ioDetail });
        return {
          repoId: repository.repoId,
          ok: false,
          message:
            error instanceof CodeGraphWorkerBuildError &&
            error.reason === 'unavailable'
              ? CODE_GRAPH_UNAVAILABLE_MESSAGE
              : error instanceof Error
                ? error.message
                : String(error),
        };
      }
    },
  ).catch((error: unknown) => {
    return {
      repoId: repository.repoId,
      ok: false,
      message: shadowPreparationController.signal.aborted
        ? CODE_GRAPH_UNAVAILABLE_MESSAGE
        : error instanceof Error
          ? error.message
          : String(error),
    };
  });
  activeMaintenance.set(runnerKey, maintenance);
  try {
    return await maintenance;
  } finally {
    untrackActiveBaseKey(canonicalRepoRoot, runnerKey);
    if (activeMaintenance.get(runnerKey) === maintenance) {
      activeMaintenance.delete(runnerKey);
      activeMaintenanceOwners.delete(runnerKey);
      activeShadowPreparationControllers.delete(runnerKey);
    }
  }
}

/** The workspace's bases as its trusted manifest names them, kept as desired. */
async function noteWorkspace(workspaceId: string): Promise<boolean> {
  const repositories = await port().repositories(workspaceId);
  if (repositories === null) {
    desiredWorkspaces.delete(workspaceId);
    preparedCustomLanguageFingerprints.delete(workspaceId);
    await rm(workspaceFingerprintPath(workspaceId), { force: true });
    return false;
  }
  const kept = repositories.flatMap(({ repoId, repoPath }) =>
    repoPath === null ? [] : [{ repoId, repoPath }],
  );
  desiredWorkspaces.set(workspaceId, {
    workspaceId,
    customLanguageRepoPath:
      kept.find(({ repoId }) => repoId === WORKSPACE_ROOT_REPO_ID)?.repoPath ??
      null,
    repositories: kept,
  });
  return true;
}

function baseOutcome(
  outcome: CodeGraphBaseMaintenanceOutcome,
): 'built' | 'failed' | 'timed_out' | 'unavailable' {
  if (outcome.ok) return 'built';
  if (outcome.message === CODE_GRAPH_UNAVAILABLE_MESSAGE) return 'unavailable';
  if (/timeout|timed out|exceeded .* ms/i.test(outcome.message ?? ''))
    return 'timed_out';
  return 'failed';
}

/** `worker.codeGraph.build` of a workspace's bases, with its startup events. */
export async function buildCodeGraphWorkspaceBases(
  scope: Extract<
    WorkerCodeGraphBuildParams['graphScope'],
    { kind: 'workspace_base' }
  >,
): Promise<WorkerCodeGraphBuildResult> {
  const { workspaceId, background } = scope;
  const events: StartupEvent[] = [];
  let outcomes: CodeGraphBaseMaintenanceOutcome[];
  try {
    if (!(await noteWorkspace(workspaceId)))
      throw codeGraphScopeNotFoundError();
    outcomes = await startupEvents.run(events, async () =>
      background?.trigger === 'summary-repair'
        ? [
            await requestCodeGraphBaseSummaryRepair(
              workspaceId,
              background.repoId,
            ),
          ]
        : maintainCodeGraphBasesForWorkspace(
            workspaceId,
            background === undefined
              ? { forceRefresh: true }
              : { maintenance: true },
          ),
    );
  } catch (error) {
    throw codeGraphBuildRefusal(error);
  }
  return {
    kind: 'workspace_base',
    repositories: outcomes.map((outcome) => ({
      repositoryId: outcome.repoId,
      outcome: baseOutcome(outcome),
    })),
    ...(events.length > 0 && {
      startupEvents: events.slice(0, WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS),
    }),
  };
}

/**
 * Refreshes every base the workspace needs. `forceRefresh` rebuilds now in
 * the agent class; `maintenance` is the periodic cycle's pass, which rebuilds
 * a base only when its shadow moved, one repository at a time, in the
 * maintenance class.
 */
export async function maintainCodeGraphBasesForWorkspace(
  workspaceId: string,
  options: { forceRefresh: true } | { maintenance: true },
): Promise<CodeGraphBaseMaintenanceOutcome[]> {
  if (!isCodeGraphAvailableForWorkspace(workspaceId)) {
    return [
      {
        repoId: WORKSPACE_ROOT_REPO_ID,
        ok: false,
        message: CODE_GRAPH_UNAVAILABLE_MESSAGE,
      },
    ];
  }
  const workspace = desiredWorkspaces.get(workspaceId);
  if (workspace === undefined) {
    return [
      {
        repoId: WORKSPACE_ROOT_REPO_ID,
        ok: false,
        message: 'Project not found.',
      },
    ];
  }
  const forceRefresh = 'forceRefresh' in options;
  const customLanguages = await prepareWorkspaceCustomLanguages(
    workspace,
    forceRefresh ? { forceRefresh } : undefined,
  );
  if (customLanguages === null) {
    return workspace.repositories.map((repository) => ({
      repoId: repository.repoId,
      ok: false,
      message: isCodeGraphAvailableForWorkspace(workspaceId)
        ? 'Failed to prepare custom-language configuration.'
        : CODE_GRAPH_UNAVAILABLE_MESSAGE,
    }));
  }
  if (!forceRefresh) {
    const outcomes: CodeGraphBaseMaintenanceOutcome[] = [];
    for (const repository of workspace.repositories) {
      outcomes.push(
        stopped || !isCodeGraphAvailableForWorkspace(workspaceId)
          ? {
              repoId: repository.repoId,
              ok: false,
              message: CODE_GRAPH_UNAVAILABLE_MESSAGE,
            }
          : await maintainBase(repository, customLanguages, {
              ownerWorkspaceIds: [workspaceId],
            }),
      );
    }
    return outcomes;
  }
  return Promise.all(
    workspace.repositories.map((repository) =>
      maintainBase(repository, customLanguages, {
        ownerWorkspaceIds: [workspaceId],
        forceRefresh: true,
      }),
    ),
  );
}

/**
 * Schedules a hidden projection repair for one immutable published base.
 * `maintainBase` rebuilds a private staging generation and atomically
 * installs it; the published generation is never opened for writing.
 */
export function requestCodeGraphBaseSummaryRepair(
  workspaceId: string,
  repoId: string,
): Promise<CodeGraphBaseMaintenanceOutcome> {
  const requestKey = `${workspaceId}/${repoId}`;
  const active = baseSummaryRepairAttempts.get(requestKey);
  if (active !== undefined) return active;
  if (!isCodeGraphAvailableForWorkspace(workspaceId)) {
    return Promise.resolve({
      repoId,
      ok: false,
      message: CODE_GRAPH_UNAVAILABLE_MESSAGE,
    });
  }
  const repair = (async (): Promise<CodeGraphBaseMaintenanceOutcome> => {
    const workspace = desiredWorkspaces.get(workspaceId);
    const repository = workspace?.repositories.find(
      (candidate) => candidate.repoId === repoId,
    );
    if (workspace === undefined || repository === undefined) {
      return { repoId, ok: false, message: 'Project repository not found.' };
    }
    if (stopped || !isCodeGraphAvailableForWorkspace(workspaceId)) {
      return {
        repoId,
        ok: false,
        message: CODE_GRAPH_UNAVAILABLE_MESSAGE,
      };
    }
    const customLanguages = await prepareWorkspaceCustomLanguages(workspace);
    if (customLanguages === null) {
      return {
        repoId,
        ok: false,
        message: isCodeGraphAvailableForWorkspace(workspaceId)
          ? 'Failed to prepare custom-language configuration.'
          : CODE_GRAPH_UNAVAILABLE_MESSAGE,
      };
    }
    const canonicalRepoRoot = await resolveWorkspaceReferenceRepoPath(
      repository.repoPath,
    );
    const runnerKey = codeGraphBaseRunnerKey(canonicalRepoRoot, {
      repoId,
      customLanguagesFingerprint: customLanguages.fingerprint,
    });
    if (retiringRepoRoots.has(canonicalRepoRoot))
      return { repoId, ok: false, message: CODE_GRAPH_UNAVAILABLE_MESSAGE };
    const activeVariant = baseSummaryRepairVariants.get(runnerKey);
    if (activeVariant !== undefined) {
      baseSummaryRepairVariantOwners.get(runnerKey)?.add(workspaceId);
      const activeOwners = activeMaintenanceOwners.get(runnerKey);
      if (activeOwners !== undefined) {
        activeOwners.add(workspaceId);
        port().builds.updateBuildOwners(
          runnerKey,
          Array.from(activeOwners).filter(isCodeGraphAvailableForWorkspace),
        );
      }
      return await activeVariant;
    }
    const cooldownUntil = baseSummaryRepairCooldownUntil.get(runnerKey) ?? 0;
    if (cooldownUntil > Date.now())
      return {
        repoId,
        ok: false,
        message: 'A code-graph base summary repair recently failed.',
      };
    baseSummaryRepairCooldownUntil.delete(runnerKey);
    const repairOwners = new Set([workspaceId]);
    baseSummaryRepairVariantOwners.set(runnerKey, repairOwners);
    const variant = (async (): Promise<CodeGraphBaseMaintenanceOutcome> => {
      const currentMaintenance = activeMaintenance.get(runnerKey);
      if (currentMaintenance !== undefined) {
        const currentOutcome = await currentMaintenance;
        if (!currentOutcome.ok) return currentOutcome;
      }
      if (
        stopped ||
        !Array.from(repairOwners).some(isCodeGraphAvailableForWorkspace) ||
        retiringRepoRoots.has(canonicalRepoRoot)
      ) {
        return { repoId, ok: false, message: CODE_GRAPH_UNAVAILABLE_MESSAGE };
      }
      return maintainBase(repository, customLanguages, {
        ownerWorkspaceIds: Array.from(repairOwners).filter(
          isCodeGraphAvailableForWorkspace,
        ),
        summaryProjectionRepair: true,
      });
    })();
    baseSummaryRepairVariants.set(runnerKey, variant);
    const finishVariant = (failed: boolean): void => {
      if (failed)
        baseSummaryRepairCooldownUntil.set(
          runnerKey,
          Date.now() + BASE_SUMMARY_REPAIR_COOLDOWN_MS,
        );
      if (baseSummaryRepairVariants.get(runnerKey) === variant) {
        baseSummaryRepairVariants.delete(runnerKey);
        baseSummaryRepairVariantOwners.delete(runnerKey);
      }
    };
    void variant.then(
      (outcome) => finishVariant(!outcome.ok),
      () => finishVariant(true),
    );
    return await variant;
  })();
  baseSummaryRepairAttempts.set(requestKey, repair);
  const finishRequest = (): void => {
    if (baseSummaryRepairAttempts.get(requestKey) === repair)
      baseSummaryRepairAttempts.delete(requestKey);
  };
  void repair.then(finishRequest, finishRequest);
  return repair;
}

export function reconcileCodeGraphBaseAvailability(): Promise<void> {
  if (stopped) {
    return Promise.resolve();
  }
  activeShadowPreparationControllers.forEach((preparation): void => {
    if (
      !Array.from(preparation.ownerWorkspaceIds).some(
        isCodeGraphAvailableForWorkspace,
      )
    ) {
      preparation.controller.abort();
    }
  });
  return Promise.resolve();
}

export async function retireCodeGraphBasesForRepo(
  repoRoot: string,
): Promise<() => void> {
  retiringRepoRoots.add(repoRoot);
  const keys = Array.from(activeBaseKeysByRepo.get(repoRoot) ?? []);
  await Promise.all(keys.map((key) => cancelBuild(key)));
  const maintenancePromises = keys.flatMap((key) => {
    const maintenance = activeMaintenance.get(key);
    return maintenance === undefined
      ? []
      : [maintenance.catch(() => undefined)];
  });
  await Promise.all(maintenancePromises);
  await retireCodeGraphBaseVariantsIn(
    codeGraphRepoShadowDir(getDataDir(), repoRoot),
  );
  return () => {
    retiringRepoRoots.delete(repoRoot);
  };
}

/**
 * After the shadow manager reaps a shadow's checkout, retires and removes
 * the Code Graph bases beside it, built from the shadow (CAN-9912).
 */
export async function retireCodeGraphBasesForShadowKeys(
  keys: readonly string[],
): Promise<void> {
  if (ports === null) return;
  const roots = new Map<string, string>();
  for (const root of activeBaseKeysByRepo.keys())
    roots.set(codeGraphRepoShadowKey(root), root);
  for (const key of keys) {
    if (!/^[0-9a-f]{16}$/.test(key)) continue;
    const dir = path.join(getDataDir(), 'repo-shadows', key);
    const root = roots.get(key);
    let release = (): void => undefined;
    if (root) release = await retireCodeGraphBasesForRepo(root);
    else await retireCodeGraphBaseVariantsIn(dir);
    try {
      await rm(path.join(dir, 'code-graph'), { recursive: true, force: true });
      await rmdir(dir).catch(() => undefined);
    } finally {
      release();
    }
  }
  // A deleted workspace's entry and language fingerprint go too.
  for (const workspaceId of Array.from(desiredWorkspaces.keys()))
    await noteWorkspace(workspaceId).catch(() => true);
}

export async function shutdownCodeGraphWorkspaceBases(): Promise<void> {
  stopped = true;
  // Abort network-bound shadow preparation before awaiting any maintenance
  // promise that may itself be blocked on that Git subprocess.
  activeShadowPreparationControllers.forEach((preparation): void => {
    preparation.controller.abort();
  });
  const keys = Array.from(activeMaintenance.keys());
  await Promise.all(keys.map((key) => cancelBuild(key)));
  await Promise.all(
    Array.from(activeMaintenance.values()).map((promise) =>
      promise.catch(() => undefined),
    ),
  );
  await Promise.all(
    Array.from(baseSummaryRepairAttempts.values(), (promise) =>
      promise.catch(() => undefined),
    ),
  );
  desiredWorkspaces.clear();
  preparedCustomLanguageFingerprints.clear();
  activeMaintenance.clear();
  activeMaintenanceOwners.clear();
  baseSummaryRepairAttempts.clear();
  baseSummaryRepairVariants.clear();
  baseSummaryRepairVariantOwners.clear();
  baseSummaryRepairCooldownUntil.clear();
  activeShadowPreparationControllers.clear();
  activeBaseKeysByRepo.clear();
  retiringRepoRoots.clear();
  configureCodeGraphWorkspaceBases(null);
}
