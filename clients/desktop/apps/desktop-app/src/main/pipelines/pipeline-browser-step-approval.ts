import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { isInstalledWorkflowEntry } from '@canopy/core-runtime/node/pipeline/store';
import type { WorkflowWebhookBrowserUse } from '@canopy/core-runtime/node/pipeline/workflow-webhooks';
import { parseSharedPipelineLocalId } from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import { getDefaultShellTypeForCurrentProcess } from '@canopy/execution-engine/node/pipelines/default-shell';
import type { ExecutionState } from '@canopy/execution-engine/node/pipelines/executor';
import {
  BROWSER_ACTIONS_USES,
  parseBrowserSites,
} from '@canopy/execution-engine/pipelines/host-browser-actions';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { getStoredPipelinePathWithSource } from '@canopy/execution-engine/pipelines/store-read';
import type {
  ApprovePipelineBrowserStepsRequest,
  IPCResult,
  Pipeline,
} from '@canopy/execution-engine/types/pipeline';
import type { PipelineBrowserStepApprovalFacts } from '@canopy/protocol/pipelines';
import { nativeGrantContentHash } from '../automations/chat-automation-native-grant';
import { isMissingFileError } from '../lib/fs-utils';
import { getPipelinePackagesDir } from '../lib/paths';
import { callOf } from './browser-step-history';
import { runOriginRefusal } from './browser-step-remote-runs';
import { getUserPipelinesDir } from './config-paths';
import {
  metadataUpdateLanded,
  type UserPipelineMetadataUpdate,
} from './pipeline-local-metadata-client';
import {
  readUserPipelineMetadata,
  recordBrowserStepApproval,
  type PipelineLocalMetadata,
  type PipelinePersonApproval,
} from './pipeline-local-metadata-store';
import { isLocalUserPipeline } from './pipeline-owner-policy';
import {
  currentPackageDigest,
  storedUserPipeline,
} from './pipeline-person-approval';
import { savedUserChildWorkflowId } from './saved-child-workflow';
import { withPipelineScheduleGuard } from './pipeline-schedule-guard';
import { readStoredPipelineExecution } from './pipeline-worker-host';

const RUN_PIPELINE_USES = 'builtin/run-pipeline';
const CHANGED = 'This workflow changed since it was loaded. Reload it first.';
const NOT_RECORDED = "The approval couldn't be saved. Try again.";
const LIVE_COPY =
  "A shared workflow can't run browser steps. Install it, approve its browser steps on its page, then run the installed one.";
const UNKNOWN_SOURCE =
  "The app couldn't confirm where this workflow came from, so its browser step didn't run. Save the workflow, or keep it in the repository, then run it from there.";

const WEBHOOK_NOT_REVIEWED =
  "This run's browser step didn't run, because its webhook is off, or the webhook or workflow changed after the run started. Open the webhook, review it if it asks you to, then send a new request.";
const WEBHOOK_UNLISTED =
  "This browser step wasn't shown when the webhook was approved, because it runs inside an action or a workflow picked during the run. Nothing ran. Add the browser-actions step to the workflow itself, or to a saved workflow it calls by name, then review the webhook again.";

type CalledWorkflows = (
  content: Pipeline,
  pipelineId: string,
) => ReadonlySet<string>;

function sitesIn(content: Pipeline): string[] | undefined {
  const sites = new Set<string>();
  let found = false;
  for (const job of Object.values(content.jobs))
    for (const step of job.steps ?? []) {
      if (step.uses !== BROWSER_ACTIONS_USES) continue;
      found = true;
      const declared = step.with?.sites;
      const parsed = parseBrowserSites(
        typeof declared === 'string' ? declared : undefined,
      );
      if (parsed.ok) for (const site of parsed.value) sites.add(site);
    }
  return found ? [...sites] : undefined;
}

interface SavedWorkflow {
  readonly revision: number;
  readonly content: Pipeline;
}

function savedWorkflowsUnder(
  pipelineId: string,
  calledBy: CalledWorkflows,
): ReadonlyMap<string, SavedWorkflow> {
  const found = new Map<string, SavedWorkflow>();
  const queue = [pipelineId];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (found.has(id)) continue;
    const stored = storedUserPipeline(id);
    if (stored === undefined) continue;
    found.set(id, stored);
    queue.push(...calledBy(stored.content, id));
  }
  return found;
}

function sitesAcross(contents: Iterable<Pipeline>): string[] | undefined {
  let sites: Set<string> | undefined;
  for (const content of contents) {
    const own = sitesIn(content);
    if (own !== undefined) sites = new Set([...(sites ?? []), ...own]);
  }
  return sites && [...sites];
}

function sitesOf(
  workflows: ReadonlyMap<string, SavedWorkflow>,
): string[] | undefined {
  return sitesAcross([...workflows.values()].map(({ content }) => content));
}

export function workflowBrowserUse(
  pipeline: Pipeline,
  pipelineId: string,
  calledBy: CalledWorkflows,
): WorkflowWebhookBrowserUse | null {
  const called = new Map<string, Pipeline>();
  for (const childId of calledBy(pipeline, pipelineId))
    for (const [id, { content }] of savedWorkflowsUnder(childId, calledBy))
      called.set(id, content);
  const sites = sitesAcross([pipeline, ...called.values()]);
  return sites === undefined ? null : { sites, called };
}

function digestOf(
  workflows: ReadonlyMap<string, SavedWorkflow>,
  schedulePackages: readonly string[],
): string {
  const versions = [...workflows]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([id, { revision, content }]) => [
      id,
      revision,
      nativeGrantContentHash(content),
    ]);
  return createHash('sha256')
    .update(JSON.stringify([versions, schedulePackages]))
    .digest('hex');
}

export function browserStepSites(
  pipelineId: string,
  calledBy: CalledWorkflows,
): string[] | undefined {
  return sitesOf(savedWorkflowsUnder(pipelineId, calledBy));
}

function approvalCovers(
  metadata: PipelineLocalMetadata,
  expected: PipelinePersonApproval,
): boolean {
  const approval = metadata.browserStepApproval;
  return (
    approval !== undefined &&
    approval.contentHash === expected.contentHash &&
    approval.revision === expected.revision &&
    approval.packageDigest === expected.packageDigest
  );
}

export function isInstalledForBrowserSteps(
  metadata: PipelineLocalMetadata,
  hasInstallRecord: boolean,
): boolean {
  return isInstalledWorkflowEntry(metadata) || hasInstallRecord;
}

async function hasInstallRecord(pipelineId: string): Promise<boolean> {
  const { listPackageInstalls } = await import('./pipeline-package-service');
  return (await listPackageInstalls()).some(
    (record) => record.localPipelineId === pipelineId,
  );
}

type SavedVersion =
  | {
      readonly kind: 'saved';
      readonly approval: PipelinePersonApproval;
      readonly workflows: ReadonlyMap<string, SavedWorkflow>;
      readonly schedulePackages: readonly string[];
    }
  | { readonly kind: 'unreadable' };

async function packagesFromSchedules(
  pipelineId: string,
): Promise<readonly string[] | undefined> {
  try {
    const { schedulePackageDigests } =
      await import('./pipeline-package-service');
    return await schedulePackageDigests(pipelineId);
  } catch (error) {
    reportMainAppError(error, { source: 'workflow_schedule_packages_read' });
    return undefined;
  }
}

async function savedVersion(
  pipelineId: string,
  calledBy: CalledWorkflows,
): Promise<SavedVersion> {
  const stored = storedUserPipeline(pipelineId);
  if (stored === undefined) return { kind: 'unreadable' };
  const lookup = await currentPackageDigest(pipelineId);
  if ('unreadable' in lookup) return { kind: 'unreadable' };
  const schedulePackages = await packagesFromSchedules(pipelineId);
  if (schedulePackages === undefined) return { kind: 'unreadable' };
  const workflows = savedWorkflowsUnder(pipelineId, calledBy);
  const after = storedUserPipeline(pipelineId);
  if (after?.revision !== stored.revision) return { kind: 'unreadable' };
  return {
    kind: 'saved',
    workflows,
    schedulePackages,
    approval: {
      contentHash: digestOf(workflows, schedulePackages),
      revision: stored.revision,
      ...(lookup.digest === undefined ? {} : { packageDigest: lookup.digest }),
    },
  };
}

export function browserStepApprovalFacts(
  pipelineId: string,
  metadata: PipelineLocalMetadata,
  calledBy: CalledWorkflows,
): Promise<PipelineBrowserStepApprovalFacts | undefined> {
  return withPipelineScheduleGuard(pipelineId, async () => {
    const saved = await savedVersion(pipelineId, calledBy);
    if (saved.kind === 'unreadable') return undefined;
    const sites = sitesOf(saved.workflows);
    if (sites === undefined) return undefined;
    const { contentHash, revision, packageDigest } = saved.approval;
    return {
      approved: approvalCovers(metadata, saved.approval),
      sites,
      revision,
      contentDigest: contentHash,
      packageDigest: packageDigest ?? null,
    };
  });
}

export function approvePipelineBrowserSteps(
  request: ApprovePipelineBrowserStepsRequest,
  calledBy: CalledWorkflows,
): Promise<IPCResult> {
  return withPipelineScheduleGuard(request.pipelineId, async () => {
    const saved = await savedVersion(request.pipelineId, calledBy);
    if (
      saved.kind === 'unreadable' ||
      saved.approval.revision !== request.revision ||
      saved.approval.contentHash !== request.contentDigest ||
      (saved.approval.packageDigest ?? null) !== request.packageDigest
    )
      return { success: false, error: CHANGED };
    const update: UserPipelineMetadataUpdate = await recordBrowserStepApproval(
      request.pipelineId,
      saved.approval,
    );
    if (update.outcome === 'newer_revision')
      return { success: false, error: CHANGED };
    return metadataUpdateLanded(update) &&
      update.entry !== undefined &&
      approvalCovers(update.entry, saved.approval)
      ? { success: true }
      : { success: false, error: NOT_RECORDED };
  });
}

function unlistedStep(name: string): string {
  return `“${name}” was installed, and its page doesn't list this browser step, because the step runs inside an action or a workflow picked during the run. Nothing ran. Add the browser-actions step to the workflow itself, then approve it.`;
}

function changedRemotely(name: string): string {
  return `“${name}” was changed by an agent used from another computer, or the app couldn't confirm that it wasn't. Open the workflow and check it, then make a change and save it yourself.`;
}

function needsApproval(name: string): string {
  return `“${name}” was installed, so its browser steps need your approval. Open its page, select Approve browser steps, then run it again. Every change to it, or to a workflow it calls, needs a new approval.`;
}

function calledWithoutPackage(name: string): string {
  return `“${name}” was installed from a package, and another workflow called it. A workflow from a package can run browser steps only when it runs on its own, because it runs without its package when it's called. Nothing ran.`;
}

function changedSinceStart(name: string): string {
  return `“${name}” isn't the same as when this run started, so its browser step didn't run. Start the workflow again to use the current version.`;
}

export interface BrowserStepVisit {
  readonly jobId: string;
  readonly stepId: string;
  readonly sites: readonly string[];
  readonly calledBy: CalledWorkflows;
}

function isListedStep(
  state: ExecutionState,
  child: ExecutionState | undefined,
  visit: BrowserStepVisit,
): boolean {
  const [jobId, stepId] =
    child === undefined
      ? [visit.jobId, visit.stepId]
      : (callOf(state, child.id) ?? []);
  if (jobId === undefined || stepId === undefined || stepId.includes('/'))
    return false;
  const step = state.job_definitions[jobId]?.steps.find(
    (candidate) => candidate.id === stepId,
  );
  if (child !== undefined) return step?.uses === RUN_PIPELINE_USES;
  if (step?.uses !== BROWSER_ACTIONS_USES) return false;
  const declared = step.with?.sites;
  const sites = parseBrowserSites(
    typeof declared === 'string' ? declared : undefined,
  );
  return sites.ok && visit.sites.every((site) => sites.value.includes(site));
}

function ranAsSaved(state: ExecutionState, content: Pipeline): boolean {
  const current = normalizePipeline(content, {
    defaultShell: getDefaultShellTypeForCurrentProcess(),
  });
  return isDeepStrictEqual(
    JSON.parse(JSON.stringify(state.pipeline_snapshot)),
    JSON.parse(JSON.stringify(current)),
  );
}

async function savedWorkflowId(
  state: ExecutionState,
): Promise<string | undefined> {
  return isLocalUserPipeline(state.pipeline_id)
    ? state.pipeline_id
    : savedUserChildWorkflowId(
        state.pipeline_id,
        state.pipeline_preference_locator,
      );
}

async function savedWorkflowRefusal(
  pipelineId: string,
  state: ExecutionState,
  below: readonly ExecutionState[],
  step: BrowserStepVisit,
): Promise<string | undefined> {
  const chain = [state, ...below];
  const recorded = await hasInstallRecord(pipelineId);
  const metadata = await readUserPipelineMetadata(pipelineId);
  const saved = await savedVersion(pipelineId, step.calledBy);
  if (!metadata || saved.kind === 'unreadable') return UNKNOWN_SOURCE;
  if (metadata.agentAuthor && metadata.agentAuthor.turnOrigin !== 'local')
    return changedRemotely(state.pipeline_snapshot.name);
  const installed =
    isInstalledForBrowserSteps(metadata, recorded) ||
    state.pipeline_package_snapshot !== undefined;
  const { name } = state.pipeline_snapshot;
  if (!installed) {
    const content = saved.workflows.get(pipelineId)?.content;
    return content !== undefined && ranAsSaved(state, content)
      ? undefined
      : changedSinceStart(name);
  }
  const listed = sitesOf(saved.workflows) ?? [];
  if (
    chain.some((run, index) => !isListedStep(run, chain[index + 1], step)) ||
    step.sites.some((site) => !listed.includes(site))
  )
    return unlistedStep(name);
  const ranWith = state.pipeline_package_snapshot?.digest;
  if (
    ranWith === undefined &&
    state.parent_execution_id !== undefined &&
    saved.approval.packageDigest !== undefined
  )
    return calledWithoutPackage(name);
  if (
    !approvalCovers(metadata, saved.approval) ||
    (ranWith !== saved.approval.packageDigest &&
      (ranWith === undefined || !saved.schedulePackages.includes(ranWith)))
  )
    return needsApproval(name);
  for (const run of chain) {
    const id = run === state ? pipelineId : await savedWorkflowId(run);
    const content =
      id === undefined ? undefined : saved.workflows.get(id)?.content;
    if (content === undefined) return unlistedStep(name);
    if (!ranAsSaved(run, content)) return needsApproval(name);
  }
  return undefined;
}

async function repositoryFile(
  state: ExecutionState,
): Promise<string | undefined> {
  const locator = state.pipeline_preference_locator;
  const filePath =
    state.pipeline_source?.filePath ??
    (locator?.type === 'file' ? locator.value : undefined);
  if (filePath === undefined) return undefined;
  const file = await realpath(filePath);
  const inside = async (root: string): Promise<boolean> => {
    try {
      return isPathInside(await realpath(root), file);
    } catch (error) {
      if (isMissingFileError(error)) return false;
      throw error;
    }
  };
  if (
    (await inside(getUserPipelinesDir())) ||
    (await inside(getPipelinePackagesDir()))
  )
    return undefined;
  const roots = [state.repo_path, state.execution_checkout_root, state.cwd];
  for (const root of roots) if (root && (await inside(root))) return file;
  return undefined;
}

async function refusalFor(
  state: ExecutionState,
  below: readonly ExecutionState[],
  step: BrowserStepVisit,
): Promise<string | undefined> {
  const locator = state.pipeline_preference_locator;
  if (
    state.shared_pipeline_source !== undefined ||
    state.curated_pipeline_source !== undefined ||
    locator?.type === 'shared' ||
    (locator?.type === 'stored' && locator.source === 'curated') ||
    parseSharedPipelineLocalId(state.pipeline_id)
  )
    return LIVE_COPY;
  const savedId = await savedWorkflowId(state);
  if (savedId !== undefined)
    return savedWorkflowRefusal(savedId, state, below, step);
  if (
    getStoredPipelinePathWithSource(state.pipeline_id).data?.source ===
    'bundled'
  )
    return undefined;
  const file = await repositoryFile(state);
  if (file !== undefined)
    return ranAsSaved(state, parsePipelineText(await readFile(file, 'utf8')))
      ? undefined
      : changedSinceStart(state.pipeline_snapshot.name);
  return below.length > 0 && state.pipeline_package_snapshot === undefined
    ? undefined
    : UNKNOWN_SOURCE;
}

async function webhookRefusal(
  chain: readonly ExecutionState[],
  step: BrowserStepVisit,
): Promise<string | undefined> {
  const [root, ...children] = chain;
  if (root === undefined) return UNKNOWN_SOURCE;
  const { reviewedWebhookBrowserUse } =
    await import('../workflow-webhooks/desktop-workflow-webhooks');
  const review = await reviewedWebhookBrowserUse(root.id);
  if (review === null) return WEBHOOK_NOT_REVIEWED;
  const reviewed = review.browserUse;
  if (
    reviewed === null ||
    chain.some((run, index) => !isListedStep(run, chain[index + 1], step)) ||
    step.sites.some((site) => !reviewed.sites.includes(site))
  )
    return WEBHOOK_UNLISTED;
  for (const child of children) {
    const id = await savedWorkflowId(child);
    if (id === undefined || !reviewed.called.has(id)) return WEBHOOK_UNLISTED;
  }
  return undefined;
}

export async function browserStepRefusal(
  executionId: string,
  step: BrowserStepVisit,
): Promise<string | undefined> {
  const seen = new Set<string>();
  let next: string | undefined = executionId;
  const below: ExecutionState[] = [];
  while (next !== undefined) {
    if (seen.has(next)) return UNKNOWN_SOURCE;
    seen.add(next);
    const state: ExecutionState | null =
      await readStoredPipelineExecution(next);
    if (state === null) return UNKNOWN_SOURCE;
    const refusal = await refusalFor(state, below, step);
    if (refusal !== undefined) return refusal;
    below.unshift(state);
    next = state.parent_execution_id;
  }
  return runOriginRefusal(executionId, () => webhookRefusal(below, step));
}
