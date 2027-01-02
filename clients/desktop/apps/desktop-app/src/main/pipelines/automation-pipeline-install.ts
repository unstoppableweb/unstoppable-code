import type { CommittedMarkerClear } from '@canopy/core-runtime/node/pipeline/store';
import { workflowInstallEvent } from './workflow-install-provenance';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import {
  hashPipelinePackageYaml,
  leasePipelinePackage,
} from '@canopy/desktop-shared/node';
import { AUTOMATION_PIPELINE_LOCAL_CHANGES_MESSAGE } from '@canopy/desktop-shared/lib/automation-install';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { StoredPipelineInfo } from '@canopy/execution-engine/pipelines/store-read';
import type {
  AutomationCapabilityPackageRequest,
  AutomationExistingPipelineInstall,
  AutomationInstalledFromMetadata,
  InstallAutomationPipelinesRequest,
  InstallAutomationPipelinesResponse,
  PreviewAutomationPipelinesRequest,
  PreviewAutomationPipelinesResponse,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type {
  Pipeline,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { PipelineDefinitionInstall } from '@canopy/core-runtime/node/pipeline';
import { SHARED_AUTOMATION_ACTION_PIPELINE_KEY } from '@canopy/protocol/automations';
import { normalizePipelineAssets } from '@canopy/pipeline-interop/assets';
import {
  AUTOMATION_PIPELINE_TREE_ENTRY_PATH,
  buildPackagedPipelineId,
  parsePackagedPipelineId,
  type PipelinePackageManifestV1,
  type PipelinePackageResource,
} from '@canopy/protocol/pipelines';
import { getPipelinePackagesDir } from '../lib/paths';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { validateId } from '../lib/validation';
import { assertStoredPipelineContext } from './pipeline-install-context';
import {
  beginPipelineInstallIntent,
  isPipelineDefinitionClaimed,
  type PipelineInstallIntent,
} from './pipeline-install-intents';
import {
  hasCurrentRequiredPipelineAssets,
  installPipelineAssets,
  previewPipelineAssetChanges,
} from './pipeline-asset-install';
import { pipelineInstallAsCapabilityRecord } from './pipeline-package-install-store';
import { upsertPackageInstallInDaemon } from '../lib/daemon-pipeline-package-route';
import {
  canInheritUserPipelineState,
  inheritUserPipelineState,
  readPipelineLocalMetadata,
  WORKFLOW_STATE_UNAVAILABLE,
} from './pipeline-local-metadata-store';
import {
  getUserPipelineOwner,
  selectedOwnerContext,
} from './pipeline-owner-policy';
import {
  cacheAutomationCapabilityPackage,
  downloadAutomationCapabilityPackage,
  findReusableUnlinkedPipeline,
  listPackageInstalls,
  recordInstalledPipelineOwner,
} from './pipeline-package-service';
import * as localPipelineService from './pipeline-service';
import { copyRevisionPreferences } from './revision-preferences';
import { writeInstalledDefinition } from './installed-definition-writes';
import { possibleStoredSchedulePipelineId } from '../automations/workflow-schedules';

interface PackagedPipelineResource {
  key: string;
  pipelineContentHash: string;
  displayName: string;
  sha256: string;
  assets: PipelinePackageResource[];
}

interface PackagedPipelineDocument extends PackagedPipelineResource {
  rawPipeline: string;
  pipeline: Pipeline;
}

export interface AutomationPipelineInstallOptions {
  recordedPipelineIds?: ReadonlySet<string>;
  installedFrom?: AutomationInstalledFromMetadata;
  otherScheduledPipelineIds?: ReadonlySet<string>;
}

export function pipelinesOtherSchedulesRun(
  activities: readonly ScheduledActivity[],
  exceptAutomationId: string | undefined,
): Set<string> {
  const scheduled = new Set<string>();
  for (const activity of activities) {
    if (activity.id === exceptAutomationId) continue;
    const id = possibleStoredSchedulePipelineId(activity);
    if (id !== undefined) scheduled.add(id);
  }
  return scheduled;
}

export function pipelinesRecordedByAutomations(
  activities: readonly ScheduledActivity[],
): Set<string> {
  const recorded = new Set<string>();
  for (const activity of activities) {
    const installedFrom = activity.installedFrom;
    if (!installedFrom) continue;
    if (installedFrom.bundledPipelineLocalId !== undefined) {
      recorded.add(installedFrom.bundledPipelineLocalId);
    }
    for (const dependency of installedFrom.pipelineDependencies ?? []) {
      recorded.add(dependency.localPipelineId);
    }
  }
  return recorded;
}

const stagedAssetRevisions = new Map<string, number>();

export function rememberStagedAutomationAssets(
  id: string,
  revision: number | undefined,
): void {
  if (revision === undefined) return;
  stagedAssetRevisions.set(id, revision);
  if (stagedAssetRevisions.size > 256) {
    const oldest = stagedAssetRevisions.keys().next().value;
    if (oldest !== undefined) stagedAssetRevisions.delete(oldest);
  }
}

export function stagedAutomationAssetRevision(id: string): number | undefined {
  return stagedAssetRevisions.get(id);
}

export function forgetStagedAutomationAssets(id: string): void {
  stagedAssetRevisions.delete(id);
}

const stagingInlineRevisions = new Set<string>();

export const INLINE_REVISION_STAGING_MESSAGE =
  'This workflow is still being set up. Try again in a moment.';

export const INLINE_REVISION_INTERRUPTED_MESSAGE =
  "This workflow's update didn't finish, so it doesn't run. Delete it, then update the automation again.";

export function beginInlineRevisionStaging(id: string): void {
  stagingInlineRevisions.add(id);
}

export function endInlineRevisionStaging(id: string): void {
  stagingInlineRevisions.delete(id);
}

export function isInlineRevisionStaging(id: string): boolean {
  return stagingInlineRevisions.has(id);
}

export function inlineRevisionRunRefusal(
  pipelineId: string,
): string | undefined {
  if (isInlineRevisionStaging(pipelineId))
    return INLINE_REVISION_STAGING_MESSAGE;
  const metadata = readPipelineLocalMetadata({
    type: 'stored',
    source: 'user',
    value: pipelineId,
  });
  if (metadata.installStaging === true)
    return INLINE_REVISION_INTERRUPTED_MESSAGE;
  return undefined;
}

type PipelineInstallPlan =
  | { outcome: 'kept'; localPipelineId: string; alreadyInstalled?: true }
  | { outcome: 'reused'; localPipelineId: string; rewrite: boolean }
  | { outcome: 'created'; previousPipelineId?: string };

function invalidPackage(detail: string): Error {
  return new Error(
    `The workflow package is invalid (${detail}). Ask the author to share it again.`,
  );
}

function packagedPipelineResources(
  manifest: PipelinePackageManifestV1,
): PackagedPipelineResource[] {
  const pipelines = new Map<string, PackagedPipelineResource>();
  for (const resource of manifest.resources) {
    if (resource.kind !== 'automation_pipeline') continue;
    const key = resource.pipelineKey;
    const pipelineContentHash = resource.pipelineContentHash;
    const [tree] = resource.trees;
    const [entry] = tree?.entries ?? [];
    if (
      key === undefined ||
      pipelineContentHash === undefined ||
      resource.trees.length !== 1 ||
      tree?.entries.length !== 1 ||
      entry?.path !== AUTOMATION_PIPELINE_TREE_ENTRY_PATH ||
      pipelines.has(key)
    ) {
      throw invalidPackage(`pipeline ${resource.id}`);
    }
    if (entry.sha256 !== pipelineContentHash) {
      throw invalidPackage(`"${resource.displayName}" doesn't match its hash`);
    }
    pipelines.set(key, {
      key,
      pipelineContentHash,
      displayName: resource.displayName,
      sha256: entry.sha256,
      assets: [],
    });
  }
  for (const resource of manifest.resources) {
    if (resource.kind !== 'file_asset') continue;
    const owner =
      resource.pipelineKey === undefined
        ? undefined
        : pipelines.get(resource.pipelineKey);
    if (!owner) throw invalidPackage(`file ${resource.id}`);
    owner.assets.push(resource);
  }
  return Array.from(pipelines.values());
}

function currentPipelineHash(localPipelineId: string): string | undefined {
  const raw = localPipelineService.getPipelineText(localPipelineId);
  return raw.success && raw.data !== undefined
    ? hashPipelinePackageYaml(raw.data)
    : undefined;
}

function assertStoredAsShared(
  localPipelineId: string,
  document: PackagedPipelineDocument,
): void {
  if (currentPipelineHash(localPipelineId) !== document.pipelineContentHash)
    throw new Error(
      `"${document.displayName}" could not be saved exactly as shared. Try installing again.`,
    );
}

async function keptPipelineAssetsCurrent(
  localPipelineId: string,
  resources: PackagedPipelineDocument['assets'],
): Promise<boolean> {
  if (!(await hasCurrentRequiredPipelineAssets({ localPipelineId, resources })))
    return false;
  return !(
    await previewPipelineAssetChanges({ localPipelineId, resources })
  ).some(
    (change) =>
      change.added.length > 0 ||
      change.updated.length > 0 ||
      change.overwritten.length > 0,
  );
}

async function readPackagedPipeline(
  packagePath: string,
  resource: PackagedPipelineResource,
): Promise<PackagedPipelineDocument> {
  const bytes = await readFile(
    path.join(packagePath, 'blobs', resource.sha256),
  );
  let rawPipeline: string;
  try {
    rawPipeline = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw invalidPackage(`"${resource.displayName}" isn't text`);
  }
  if (hashPipelinePackageYaml(rawPipeline) !== resource.pipelineContentHash) {
    throw invalidPackage(`"${resource.displayName}" doesn't match its hash`);
  }
  let pipeline: Pipeline;
  try {
    pipeline = parsePipelineText(rawPipeline);
  } catch {
    throw invalidPackage(`"${resource.displayName}" isn't a valid pipeline`);
  }
  return { ...resource, rawPipeline, pipeline };
}

interface PlannedAutomationPipelines {
  packageDigest: string;
  packagePath: string;
  documents: PackagedPipelineDocument[];
  plans: PipelineInstallPlan[];
  revisionOwner?: string;
}

async function planAutomationPipelines(
  request: AutomationCapabilityPackageRequest & {
    existingPipelines?: AutomationExistingPipelineInstall[];
  },
  options: AutomationPipelineInstallOptions,
  beforeDecide?: (
    documents: readonly PackagedPipelineDocument[],
    packageDigest: string,
  ) => Promise<void>,
  { preview = false }: { preview?: boolean } = {},
): Promise<PlannedAutomationPipelines> {
  const download = await downloadAutomationCapabilityPackage(request);
  const resources = packagedPipelineResources(download.manifest);
  const resourceByKey = new Map(
    resources.map((resource) => [resource.key, resource]),
  );
  const recordedByKey = new Map<
    string,
    { localPipelineId: string; expectedContentHash: string }
  >();
  const existingRevisionKeys = new Set<string>();
  const { installedFrom } = options;
  const existingPipelines = installedFrom
    ? (installedFrom.pipelineDependencies ?? []).map((dependency) => ({
        key: dependency.key,
        localPipelineId: dependency.localPipelineId,
        expectedContentHash: dependency.pipelineContentHash,
      }))
    : (request.existingPipelines ?? []);
  if (installedFrom?.bundledPipelineLocalId !== undefined) {
    const expectedContentHash =
      installedFrom.bundledPipelineContentHash ??
      resourceByKey.get(SHARED_AUTOMATION_ACTION_PIPELINE_KEY)
        ?.pipelineContentHash;
    if (expectedContentHash !== undefined) {
      existingPipelines.push({
        key: SHARED_AUTOMATION_ACTION_PIPELINE_KEY,
        localPipelineId: installedFrom.bundledPipelineLocalId,
        expectedContentHash,
      });
    }
  }
  const revisionOwner =
    installedFrom === undefined ? undefined : await selectedOwnerContext();
  for (const existing of existingPipelines) {
    validateId(existing.localPipelineId, 'pipeline id');
    if (!resourceByKey.has(existing.key)) continue;
    recordedByKey.set(existing.key, existing);
  }
  const assertRecordedUnedited = (): void => {
    for (const [key, recorded] of Array.from(recordedByKey)) {
      const current = currentPipelineHash(recorded.localPipelineId);
      if (
        current !== undefined &&
        current !== recorded.expectedContentHash &&
        current !== resourceByKey.get(key)?.pipelineContentHash
      ) {
        throw new Error(AUTOMATION_PIPELINE_LOCAL_CHANGES_MESSAGE);
      }
    }
  };
  assertRecordedUnedited();
  for (const [key, recorded] of Array.from(recordedByKey)) {
    const current = currentPipelineHash(recorded.localPipelineId);
    if (revisionOwner === undefined || current === undefined) continue;
    await assertStoredPipelineContext(recorded.localPipelineId);
    const unowned =
      preview &&
      readPipelineLocalMetadata({
        type: 'stored',
        source: 'user',
        value: recorded.localPipelineId,
      }).owner === undefined;
    if (!preview) await getUserPipelineOwner(recorded.localPipelineId);
    if (
      !unowned &&
      !canInheritUserPipelineState(recorded.localPipelineId, revisionOwner)
    )
      throw new Error(WORKFLOW_STATE_UNAVAILABLE);
    existingRevisionKeys.add(key);
  }
  const packagePath = await cacheAutomationCapabilityPackage(download);
  const documents: PackagedPipelineDocument[] = [];
  for (const resource of resources) {
    documents.push(await readPackagedPipeline(packagePath, resource));
  }
  if (beforeDecide) {
    await beforeDecide(documents, download.digest);
    assertRecordedUnedited();
  }

  const installs = await listPackageInstalls();
  const assigned = new Set<string>();
  const plans: PipelineInstallPlan[] = [];
  for (const document of documents) {
    const recorded = recordedByKey.get(document.key);
    const canKeep =
      revisionOwner !== undefined &&
      recorded !== undefined &&
      existingRevisionKeys.has(document.key) &&
      !assigned.has(recorded.localPipelineId) &&
      !isPipelineDefinitionClaimed(recorded.localPipelineId) &&
      currentPipelineHash(recorded.localPipelineId) ===
        document.pipelineContentHash &&
      installs.some(
        (install) =>
          install.localPipelineId === recorded.localPipelineId &&
          install.distributionMode !== 'definition_only' &&
          install.packageDigest === download.digest &&
          install.pipelineContentHash === document.pipelineContentHash,
      ) &&
      (await keptPipelineAssetsCurrent(
        recorded.localPipelineId,
        document.assets,
      ));
    if (canKeep) {
      assigned.add(recorded.localPipelineId);
      plans.push({
        outcome: 'kept',
        localPipelineId: recorded.localPipelineId,
        alreadyInstalled: true,
      });
      continue;
    }
    const plan: PipelineInstallPlan =
      revisionOwner !== undefined &&
      !(
        recorded !== undefined &&
        options.otherScheduledPipelineIds?.has(recorded.localPipelineId)
      )
        ? {
            outcome: 'created',
            ...(recorded && existingRevisionKeys.has(document.key)
              ? { previousPipelineId: recorded.localPipelineId }
              : {}),
          }
        : await planPipelineInstall(
            document,
            recorded,
            installs,
            download.digest,
            assigned,
            options.recordedPipelineIds ?? new Set(),
          );
    if (plan.outcome !== 'created') assigned.add(plan.localPipelineId);
    plans.push(plan);
  }
  return {
    packageDigest: download.digest,
    packagePath,
    documents,
    plans,
    revisionOwner,
  };
}

export async function previewAutomationPipelines(
  request: PreviewAutomationPipelinesRequest,
  options: AutomationPipelineInstallOptions = {},
): Promise<PreviewAutomationPipelinesResponse> {
  const { documents, plans } = await planAutomationPipelines(
    request,
    options,
    undefined,
    { preview: true },
  );
  const pipelines: PreviewAutomationPipelinesResponse['pipelines'] = [];
  for (let index = 0; index < documents.length; index += 1) {
    const document = documents[index];
    const plan = plans[index];
    if (!document || !plan) continue;
    const localPipelineId =
      plan.outcome === 'created' ? undefined : plan.localPipelineId;
    const previewAgainst =
      plan.outcome === 'created' ? plan.previousPipelineId : localPipelineId;
    pipelines.push({
      key: document.key,
      ...(localPipelineId !== undefined ? { localPipelineId } : {}),
      pipelineContentHash: document.pipelineContentHash,
      outcome: plan.outcome,
      rewrites: plan.outcome === 'reused' && plan.rewrite,
      rawPipeline: document.rawPipeline,
      assetChanges:
        previewAgainst !== undefined && document.assets.length > 0
          ? await previewPipelineAssetChanges({
              localPipelineId: previewAgainst,
              resources: document.assets,
            })
          : [],
    });
  }
  return { pipelines };
}

export async function installAutomationPipelines(
  request: InstallAutomationPipelinesRequest,
  options: AutomationPipelineInstallOptions = {},
): Promise<InstallAutomationPipelinesResponse> {
  const intent = await beginPipelineInstallIntent('automation');
  const lease = leasePipelinePackage(
    getPipelinePackagesDir(),
    request.packageRef.digest,
  );
  try {
    const committed: CommittedMarkerClear[] = [];
    const response = await installPlannedAutomationPipelines(
      intent,
      await planAutomationPipelines(
        request,
        options,
        async (documents, packageDigest) => {
          const { installPackagedWorkflowPluginPins } =
            await import('../automations/shared-automation-install');
          const action = documents.find(
            (document) =>
              document.key === SHARED_AUTOMATION_ACTION_PIPELINE_KEY,
          );
          await installPackagedWorkflowPluginPins({
            remoteId: request.remoteId,
            source:
              request.source ?? (request.publicShare ? 'public' : 'shared'),
            ...(typeof request.shareContentHash === 'string'
              ? { shareContentHash: request.shareContentHash }
              : {}),
            packageDigest,
            ...(action ? { action } : {}),
          });
        },
      ),
      committed,
    );
    await intent.finish(committed);
    const created = new Set(
      response.pipelines
        .filter((item) => item.outcome === 'created')
        .map((item) => item.localPipelineId),
    );
    for (const { definitionId, revision } of committed) {
      if (created.has(definitionId))
        rememberStagedAutomationAssets(definitionId, revision);
    }
    return response;
  } catch (error) {
    await intent.rollBack().catch((rollbackError: unknown) => {
      logMainProcessWarn(
        '[automation-install] Could not roll back an automation install',
        rollbackError,
      );
    });
    throw error;
  } finally {
    lease.release();
  }
}

interface AutomationPipelineInstallSession {
  readonly intent: PipelineInstallIntent;
  readonly packageDigest: string;
  readonly packagePath: string;
  readonly resources: ReadonlyMap<string, PackagedPipelineResource>;
  readonly rewrites: ReadonlySet<string>;
  readonly previousPipelineIds: ReadonlyMap<string, string>;
  readonly revisionOwner?: string;
  readonly committed: CommittedMarkerClear[];
}

const automationPipelineInstalls =
  new AsyncLocalStorage<AutomationPipelineInstallSession>();

async function installPlannedAutomationPipelines(
  intent: PipelineInstallIntent,
  {
    packageDigest,
    packagePath,
    documents,
    plans,
    revisionOwner,
  }: PlannedAutomationPipelines,
  committed: CommittedMarkerClear[],
): Promise<InstallAutomationPipelinesResponse> {
  const { importRemotePipeline } =
    await import('../canopy-runtime/pipeline-definition-dispatch');
  const session: AutomationPipelineInstallSession = {
    intent,
    packageDigest,
    packagePath,
    revisionOwner,
    committed,
    resources: new Map(documents.map((document) => [document.key, document])),
    previousPipelineIds: new Map(
      documents.flatMap((document, index) => {
        const plan = plans[index];
        return plan?.outcome === 'created' && plan.previousPipelineId
          ? [[document.key, plan.previousPipelineId] as const]
          : [];
      }),
    ),
    rewrites: new Set(
      documents
        .filter((_document, index) => {
          const plan = plans[index];
          return plan?.outcome === 'reused' && plan.rewrite;
        })
        .map((document) => document.key),
    ),
  };
  return automationPipelineInstalls.run(session, async () => {
    const pipelines: InstallAutomationPipelinesResponse['pipelines'] = [];
    for (let index = 0; index < documents.length; index += 1) {
      const document = documents[index];
      const plan = plans[index];
      if (!document || !plan) continue;
      if (plan.outcome === 'kept' && plan.alreadyInstalled) {
        if (
          revisionOwner === undefined ||
          !canInheritUserPipelineState(plan.localPipelineId, revisionOwner)
        )
          throw new Error(WORKFLOW_STATE_UNAVAILABLE);
        assertStoredAsShared(plan.localPipelineId, document);
        if (
          !(await keptPipelineAssetsCurrent(
            plan.localPipelineId,
            document.assets,
          ))
        )
          throw new Error(
            'Workflow files changed during the update. Try again.',
          );
        pipelines.push({
          key: document.key,
          localPipelineId: plan.localPipelineId,
          pipelineContentHash: document.pipelineContentHash,
          outcome: plan.outcome,
        });
        continue;
      }
      let installed: PipelineInfo;
      try {
        installed = await importRemotePipeline({
          remoteDefinitionId: buildPackagedPipelineId({
            packageDigest,
            pipelineKey: document.key,
          }),
          expectedRemoteVersion: document.pipelineContentHash,
          nameOverride: document.displayName || document.pipeline.name,
          ...(plan.outcome === 'created'
            ? {}
            : { definitionId: plan.localPipelineId }),
        });
      } catch (error) {
        throw error instanceof CanopyOperationError
          ? new Error(error.payload.message)
          : error;
      }
      pipelines.push({
        key: document.key,
        localPipelineId: installed.id,
        pipelineContentHash: document.pipelineContentHash,
        outcome: plan.outcome,
      });
    }
    return { pipelines };
  });
}

export interface PackagedPipelineRemote {
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly rawPipeline: string;
  readonly remoteVersion: string;
  install(write: PipelineDefinitionInstall): Promise<PipelineInfo>;
}

export async function readPackagedPipelineRemote(
  remoteDefinitionId: string,
): Promise<PackagedPipelineRemote | null> {
  const ref = parsePackagedPipelineId(remoteDefinitionId);
  if (!ref) return null;
  const session = automationPipelineInstalls.getStore();
  if (!session || session.packageDigest !== ref.packageDigest)
    throw new Error('A packaged workflow installs with its schedule.');
  const resource = session.resources.get(ref.pipelineKey);
  if (!resource) return null;
  const document = await readPackagedPipeline(session.packagePath, resource);
  const { intent } = session;
  return {
    name: document.displayName || document.pipeline.name,
    description: document.pipeline.description ?? '',
    icon: document.pipeline.icon ?? '',
    rawPipeline: document.rawPipeline,
    remoteVersion: document.pipelineContentHash,
    install: async (write) => {
      const localPipelineId = write.definitionId;
      const previousPipelineId = session.previousPipelineIds.get(document.key);
      const { revisionOwner } = session;
      const written = await materializePipeline(
        document,
        write,
        session.rewrites.has(document.key),
        intent,
        async (id) => {
          if (
            previousPipelineId !== undefined &&
            (revisionOwner === undefined ||
              !canInheritUserPipelineState(previousPipelineId, revisionOwner))
          )
            throw new Error(WORKFLOW_STATE_UNAVAILABLE);
          if (previousPipelineId !== undefined && previousPipelineId !== id) {
            const predecessor =
              localPipelineService.getPipeline(previousPipelineId);
            if (!predecessor.success || !predecessor.data)
              throw new Error(WORKFLOW_STATE_UNAVAILABLE);
            await copyRevisionPreferences(
              { id: previousPipelineId, content: predecessor.data.content },
              { id, content: document.pipeline },
            );
          }
          const declaredAssetIds =
            normalizePipelineAssets(document.pipeline.assets)?.map(
              (asset) => asset.id,
            ) ?? [];
          if (
            document.assets.length === 0 &&
            (previousPipelineId === undefined || declaredAssetIds.length === 0)
          )
            return;
          await installPipelineAssets({
            localPipelineId: id,
            packagePath: session.packagePath,
            resources: document.assets,
            declaredAssetIds,
            previousPipelineId,
            beforeWrite: (plan) => intent.noteAssetFiles(id, plan),
          });
        },
        revisionOwner,
      );
      assertStoredAsShared(localPipelineId, document);
      if (
        previousPipelineId !== undefined &&
        !inheritUserPipelineState(previousPipelineId, localPipelineId)
      )
        throw new Error(WORKFLOW_STATE_UNAVAILABLE);
      const record = {
        localPipelineId,
        pipelineContentHash: document.pipelineContentHash,
        distributionMode: 'package' as const,
        packageDigest: session.packageDigest,
        installedAt: new Date().toISOString(),
      };
      await intent.noteInstallRecord(localPipelineId, record);
      await upsertPackageInstallInDaemon(
        pipelineInstallAsCapabilityRecord(record),
      );
      if (written) {
        session.committed.push({
          definitionId: written.id,
          revision: written.revision,
          event: workflowInstallEvent(!write.replaces, written.updatedAt),
        });
        return written;
      }
      const stored = localPipelineService.getPipeline(localPipelineId);
      if (!stored.success || !stored.data)
        throw new Error(
          stored.error ?? `"${document.displayName}" could not be read`,
        );
      return stored.data.info;
    },
  };
}

async function canUsePipeline(localPipelineId: string): Promise<boolean> {
  try {
    await assertStoredPipelineContext(localPipelineId);
    return true;
  } catch {
    return false;
  }
}

async function planPipelineInstall(
  document: PackagedPipelineDocument,
  recorded: { localPipelineId: string } | undefined,
  installs: Awaited<ReturnType<typeof listPackageInstalls>>,
  packageDigest: string,
  assigned: ReadonlySet<string>,
  recordedByAutomations: ReadonlySet<string>,
): Promise<PipelineInstallPlan> {
  if (recorded && !assigned.has(recorded.localPipelineId)) {
    const current = currentPipelineHash(recorded.localPipelineId);
    if (current !== undefined) {
      await assertStoredPipelineContext(recorded.localPipelineId);
      if (isPipelineDefinitionClaimed(recorded.localPipelineId))
        throw new Error(
          'An install for this workflow is still pending. Wait for it to finish or restart the app.',
        );
      return current === document.pipelineContentHash
        ? { outcome: 'kept', localPipelineId: recorded.localPipelineId }
        : {
            outcome: 'reused',
            localPipelineId: recorded.localPipelineId,
            rewrite: true,
          };
    }
  }
  const taken = new Set(assigned);
  recordedByAutomations.forEach((localPipelineId) => {
    taken.add(localPipelineId);
  });
  for (const install of installs) {
    if (
      install.distributionMode === 'definition_only' ||
      install.packageDigest !== packageDigest ||
      install.pipelineContentHash !== document.pipelineContentHash ||
      taken.has(install.localPipelineId) ||
      currentPipelineHash(install.localPipelineId) !==
        document.pipelineContentHash ||
      !(await canUsePipeline(install.localPipelineId))
    )
      continue;
    if (isPipelineDefinitionClaimed(install.localPipelineId))
      throw new Error(
        'An install for this workflow is still pending. Wait for it to finish or restart the app.',
      );
    return {
      outcome: 'reused',
      localPipelineId: install.localPipelineId,
      rewrite: false,
    };
  }
  if (document.key === SHARED_AUTOMATION_ACTION_PIPELINE_KEY)
    return { outcome: 'created' };
  const unlinked = await findReusableUnlinkedPipeline(
    document.pipelineContentHash,
    taken,
  );
  if (unlinked && (await canUsePipeline(unlinked))) {
    return { outcome: 'reused', localPipelineId: unlinked, rewrite: false };
  }
  return { outcome: 'created' };
}

async function materializePipeline(
  document: PackagedPipelineDocument,
  write: PipelineDefinitionInstall,
  rewrite: boolean,
  intent: PipelineInstallIntent,
  installFiles: (localPipelineId: string) => Promise<void>,
  revisionOwner?: string,
): Promise<StoredPipelineInfo | null> {
  const localPipelineId = write.definitionId;
  if (write.replaces) {
    if (!rewrite) {
      await intent.noteDefinition({
        definitionId: localPipelineId,
        change: 'linked',
        contentHash: document.pipelineContentHash,
      });
      assertStoredAsShared(localPipelineId, document);
      await installFiles(localPipelineId);
      return null;
    }
    const existing = localPipelineService.getPipeline(localPipelineId);
    if (!existing.success || !existing.data) {
      throw new Error(
        existing.error ?? `"${document.displayName}" could not be read`,
      );
    }
    await intent.noteDefinition({
      definitionId: localPipelineId,
      change: 'replaced',
      contentHash: document.pipelineContentHash,
    });
    await installFiles(localPipelineId);
    const saved = await writeInstalledDefinition({
      expectedRevision: existing.data.info.revision,
      id: localPipelineId,
      name: existing.data.info.name,
      description: existing.data.info.description,
      icon: existing.data.info.icon,
      content: write.pipeline,
      rawContent: write.text,
    });
    if (!saved.success || !saved.data) {
      throw new Error(
        saved.error ?? `"${document.displayName}" could not be updated`,
      );
    }
    await recordInstalledPipelineOwner(localPipelineId, false);
    return saved.data;
  }
  await intent.noteDefinition({
    definitionId: localPipelineId,
    change: 'created',
    contentHash: document.pipelineContentHash,
    assets: true,
  });
  await installFiles(localPipelineId);
  const saved = await writeInstalledDefinition(
    {
      name: write.name,
      description: write.description,
      icon: write.icon,
      content: write.pipeline,
      rawContent: write.text,
    },
    { id: localPipelineId },
  );
  if (!saved.success || !saved.data) {
    throw new Error(
      saved.error ?? `"${document.displayName}" could not be saved`,
    );
  }
  await recordInstalledPipelineOwner(
    saved.data.id,
    true,
    undefined,
    undefined,
    revisionOwner,
  );
  return saved.data;
}
