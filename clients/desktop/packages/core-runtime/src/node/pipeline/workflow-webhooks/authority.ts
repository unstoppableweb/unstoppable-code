import { createHash } from 'node:crypto';
import {
  WORKFLOW_WEBHOOK_LIMITS,
  WORKFLOW_WEBHOOK_UNAVAILABLE_MESSAGE,
  workflowWebhookExecutionIdFrom,
  workflowWebhookWorkflowKey,
  type WorkflowWebhookBindingConfig,
  type WorkflowWebhookCatalog,
  type WorkflowWebhookCatalogProject,
  type WorkflowWebhookCatalogWorkflow,
  type WorkflowWebhookComputerStatus,
  type WorkflowWebhookDestination,
  type WorkflowWebhookFailureReason,
  type WorkflowWebhookHealth,
  type WorkflowWebhookPauseReason,
  type WorkflowWebhookPublishRequest,
  type WorkflowWebhookPublishResult,
  type WorkflowWebhookStartRefusal,
  type WorkflowWebhookStartRequest,
  type WorkflowWebhookStartResult,
  type WorkflowWebhookWorkflowRef,
} from '@canopy/protocol/workflow-webhooks';
import {
  executionContextSatisfies,
  getTriggerTypes,
  normalizePipeline,
  ownEntry,
  setOwnEntry,
  projectWorkflowWebhookOutputs,
  workflowWebhookInputDefsFrom,
  workflowWebhookInputPolicyErrors,
  workflowWebhookLaunchInputs,
  workflowWebhookManifest,
  workflowWebhookOutputMappingErrors,
  type NormalizedPipeline,
  type Pipeline,
  type PipelineInputDef,
  type WorkflowWebhookDeclaredOutput,
  type WorkflowWebhookJobOutputs,
} from '@canopy/pipeline-interop';
import {
  withPublicationKey,
  type WorkflowWebhookAdmission,
  type WorkflowWebhookStore,
  type WorkflowWebhookStoredBinding,
} from './store';

export interface WorkflowWebhookBrowserUse {
  readonly sites: readonly string[];
  readonly called: ReadonlyMap<string, Pipeline>;
}

export interface WorkflowWebhookWorkflowSource {
  readonly ref: WorkflowWebhookWorkflowRef;
  readonly name: string;
  readonly description?: string;
  readonly pipeline: Pipeline | null;
}

export interface WorkflowWebhookHostStart {
  readonly executionId: string;
  readonly bindingId: string;
  readonly runId: string;
  readonly bindingName: string;
  readonly workflow: WorkflowWebhookWorkflowRef;
  readonly destination: WorkflowWebhookDestination;
  readonly definitionRevision: string;
  readonly inputs: Readonly<Record<string, string>>;
}

export interface WorkflowWebhookExecutionSnapshot {
  readonly status:
    | 'pending'
    | 'running'
    | 'paused'
    | 'success'
    | 'failure'
    | 'cancelled';
  readonly pauseReasons: readonly WorkflowWebhookPauseReason[];
  readonly projectId: string | null;
  readonly worktreeId: string | null;
  readonly revision: number;
  jobOutputs(jobId: string): WorkflowWebhookJobOutputs;
  readonly error?: string;
  readonly failureReason?: WorkflowWebhookFailureReason;
}

export interface WorkflowWebhookHostPorts {
  now(): Date;
  available(): boolean;
  listWorkflows(): Promise<readonly WorkflowWebhookWorkflowSource[]>;
  readWorkflow(
    ref: WorkflowWebhookWorkflowRef,
    destination: WorkflowWebhookDestination,
  ): Promise<Pipeline | null>;
  browserUse(
    ref: WorkflowWebhookWorkflowRef,
    pipeline: Pipeline,
  ): Promise<WorkflowWebhookBrowserUse | null>;
  listProjects(): Promise<readonly WorkflowWebhookCatalogProject[]>;
  start(request: WorkflowWebhookHostStart): Promise<{
    readonly projectId: string | null;
    readonly worktreeId: string | null;
  }>;
  readExecution(
    executionId: string,
  ): Promise<WorkflowWebhookExecutionSnapshot | null>;
  isUnsafeOutput(value: string): boolean;
  isExecutionLive(executionId: string): boolean;
}

function sortedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort())
      result[key] = sortedJson(Reflect.get(value, key));
    return result;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortedJson(value));
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function workflowWebhookDefinitionRevision(
  pipeline: Pipeline,
  browserUse: WorkflowWebhookBrowserUse | null,
): string {
  const document = canonicalJson(pipeline);
  if (browserUse === null) return sha256(document).slice(0, 32);
  const called = Object.fromEntries(browserUse.called);
  return sha256(
    canonicalJson({ document, sites: [...browserUse.sites].sort(), called }),
  ).slice(0, 32);
}

export function workflowWebhookConfigRevision(
  config: WorkflowWebhookBindingConfig,
  definitionRevision: string,
): string {
  return sha256(`${canonicalJson(config)}\u001f${definitionRevision}`).slice(
    0,
    32,
  );
}

export function workflowWebhookExecutionId(
  bindingId: string,
  runId: string,
): string {
  return workflowWebhookExecutionIdFrom(sha256(`${bindingId}:${runId}`));
}

function normalized(pipeline: Pipeline): NormalizedPipeline | null {
  try {
    return normalizePipeline(pipeline);
  } catch {
    return null;
  }
}

function dispatchInputs(
  pipeline: NormalizedPipeline,
): Readonly<Record<string, PipelineInputDef>> {
  return pipeline.trigger_inputs?.dispatch ?? pipeline.inputs ?? {};
}

function declaredOutputs(
  pipeline: NormalizedPipeline,
): readonly (WorkflowWebhookDeclaredOutput & { readonly jobName: string })[] {
  return Object.entries(pipeline.jobs).flatMap(([jobId, job]) =>
    Object.keys(job.outputs ?? {}).map((output) => ({
      jobId,
      jobName: job.name,
      output,
      matrix: job.strategy !== undefined,
    })),
  );
}

function bounded(message: string): string {
  return message.slice(0, WORKFLOW_WEBHOOK_LIMITS.errorMessageMax);
}

const LOCAL_PATH =
  /(?<![\w:/.])(?:file:\/\/\/?|[A-Za-z]:[\\/]|\\\\|~[\\/]|\/)(?:[^\s'"`<>|]+[\\/])+[^\s'"`<>|:]*/g;

const PATH_REMNANT =
  /(?<![A-Za-z])[A-Za-z]:[\\/]|file:\/\/|(?:^|\s)~[\\/]|\w\\\w/;

const UNREADABLE_READS_MAX = 20;

function refuse(
  reason: WorkflowWebhookStartRefusal,
  message: string,
  inputErrors?: readonly NonNullable<
    Extract<WorkflowWebhookStartResult, { ok: false }>['inputErrors']
  >[number][],
): WorkflowWebhookStartResult {
  return {
    ok: false,
    reason,
    message: bounded(message),
    ...(inputErrors === undefined ? {} : { inputErrors: [...inputErrors] }),
  };
}

function publishRefusal(
  reason: Extract<WorkflowWebhookPublishResult, { ok: false }>['reason'],
  message: string,
): WorkflowWebhookPublishResult {
  return { ok: false, reason, message: bounded(message) };
}

export function workflowWebhookDestinationProblem(
  ref: WorkflowWebhookWorkflowRef,
  scopes: readonly ('global' | 'directory' | 'worktree')[],
  destination: WorkflowWebhookDestination,
  projects: readonly WorkflowWebhookCatalogProject[],
): string | null {
  if (destination.kind === 'global') {
    if (ref.source === 'project')
      return 'A repository workflow runs in its own project.';
    return executionContextSatisfies(scopes, 'global')
      ? null
      : "This workflow can't run without a project.";
  }
  if (ref.source === 'project' && ref.projectId !== destination.projectId)
    return 'A repository workflow runs in its own project.';
  const project = projects.find(
    (candidate) => candidate.projectId === destination.projectId,
  );
  if (project === undefined) return "That project isn't on this computer.";
  if (destination.kind === 'project')
    return executionContextSatisfies(scopes, 'directory')
      ? null
      : 'This workflow needs a task; choose one.';
  if (!project.tasks.some((task) => task.taskId === destination.taskId))
    return "That task isn't in the project anymore.";
  const context = project.kind === 'cowork' ? 'directory' : 'worktree';
  return executionContextSatisfies(scopes, context)
    ? null
    : "This workflow can't run in a task.";
}

function destinationLabel(
  destination: WorkflowWebhookDestination,
  projects: readonly WorkflowWebhookCatalogProject[],
): string {
  if (destination.kind === 'global') return 'No project';
  const project = projects.find(
    (candidate) => candidate.projectId === destination.projectId,
  );
  const projectName = project?.name ?? 'Project';
  if (destination.kind === 'project') return `${projectName} · Project folder`;
  const task = project?.tasks.find(
    (candidate) => candidate.taskId === destination.taskId,
  );
  return `${projectName} · ${task?.name ?? 'Task'}`;
}

function terminal(status: WorkflowWebhookExecutionSnapshot['status']): boolean {
  return status === 'success' || status === 'failure' || status === 'cancelled';
}

export class WorkflowWebhookAuthority {
  private readonly launching = new Set<string>();
  private readonly unreadable = new Map<string, number>();

  constructor(
    private readonly store: WorkflowWebhookStore,
    private readonly host: WorkflowWebhookHostPorts,
  ) {}

  private publicText(text: string, fallback: string): string {
    const stripped = bounded(text).replace(LOCAL_PATH, '<path>');
    return PATH_REMNANT.test(stripped) || this.host.isUnsafeOutput(stripped)
      ? fallback
      : bounded(stripped);
  }

  private async executionOf(
    admission: WorkflowWebhookAdmission,
  ): Promise<WorkflowWebhookExecutionSnapshot | null | 'unreadable'> {
    try {
      const execution = await this.host.readExecution(admission.executionId);
      this.unreadable.delete(admission.runId);
      return execution;
    } catch {
      const failures = (this.unreadable.get(admission.runId) ?? 0) + 1;
      if (
        failures < UNREADABLE_READS_MAX ||
        this.host.isExecutionLive(admission.executionId)
      ) {
        this.unreadable.set(admission.runId, failures);
        return 'unreadable';
      }
      this.unreadable.delete(admission.runId);
      return null;
    }
  }

  private async revisionOf(
    ref: WorkflowWebhookWorkflowRef,
    pipeline: Pipeline,
  ): Promise<string> {
    return workflowWebhookDefinitionRevision(
      pipeline,
      await this.host.browserUse(ref, pipeline),
    );
  }

  async reviewedBrowserUse(
    executionId: string,
  ): Promise<{ readonly browserUse: WorkflowWebhookBrowserUse | null } | null> {
    if (!this.host.available()) return null;
    const { admissions, bindings } = await this.store.read();
    const admission = Object.values(admissions).find(
      (each) => each.executionId === executionId,
    );
    if (admission === undefined) return null;
    const binding = bindings[admission.bindingId];
    if (!binding?.enabled || binding.revision !== admission.revision)
      return null;
    const { workflow, destination } = binding.config;
    const document = await this.host.readWorkflow(workflow, destination);
    if (document === null) return null;
    const browserUse = await this.host.browserUse(workflow, document);
    return workflowWebhookDefinitionRevision(document, browserUse) ===
      binding.definitionRevision
      ? { browserUse }
      : null;
  }

  async catalog(): Promise<WorkflowWebhookCatalog> {
    if (!this.host.available()) return { workflows: [], projects: [] };
    const [sources, projects] = await Promise.all([
      this.host.listWorkflows(),
      this.host.listProjects(),
    ]);
    const workflows = await Promise.all(
      sources.map(async (source): Promise<WorkflowWebhookCatalogWorkflow> => {
        const base = {
          ref: source.ref,
          key: workflowWebhookWorkflowKey(source.ref),
          name: source.name.slice(0, 256),
          ...(source.description === undefined
            ? {}
            : { description: source.description.slice(0, 2_000) }),
        };
        const document = source.pipeline;
        const view = document === null ? null : normalized(document);
        if (document === null || view === null)
          return {
            ...base,
            definitionRevision: sha256(source.name).slice(0, 32),
            scopes: [],
            inputs: {},
            outputs: [],
            eligible: false,
            ineligibleReason: 'invalid_definition' as const,
          };
        const browserUse = await this.host.browserUse(source.ref, document);
        const manual = getTriggerTypes(document.on).includes('dispatch');
        return {
          ...base,
          definitionRevision: workflowWebhookDefinitionRevision(
            document,
            browserUse,
          ),
          ...(browserUse === null
            ? {}
            : { browserSites: [...browserUse.sites] }),
          scopes: [...view.scope],
          inputs: workflowWebhookInputDefsFrom({ ...dispatchInputs(view) }),
          outputs: declaredOutputs(view).map((output) => ({
            jobId: output.jobId,
            jobName: output.jobName.slice(0, 256),
            output: output.output,
            matrix: output.matrix,
          })),
          eligible: manual,
          ...(manual ? {} : { ineligibleReason: 'no_manual_trigger' as const }),
        };
      }),
    );
    return { workflows, projects: [...projects] };
  }

  async publish(
    request: WorkflowWebhookPublishRequest,
  ): Promise<WorkflowWebhookPublishResult> {
    if (!this.host.available())
      return publishRefusal(
        'not_available',
        WORKFLOW_WEBHOOK_UNAVAILABLE_MESSAGE,
      );
    const current = (await this.store.read()).bindings[request.bindingId];
    if (current?.publicationKeys.includes(request.publicationKey))
      return this.replayPublication(request);
    const { config } = request;
    const document = await this.host.readWorkflow(
      config.workflow,
      config.destination,
    );
    if (document === null)
      return publishRefusal(
        'workflow_missing',
        "That workflow isn't saved on this computer.",
      );
    const definitionRevision = await this.revisionOf(config.workflow, document);
    if (definitionRevision !== request.definitionRevision)
      return publishRefusal(
        'workflow_changed',
        config.workflow.source === 'project' &&
          config.destination.kind === 'task'
          ? "This task's copy of the workflow differs from the project's, which you reviewed. Choose the project folder, or bring the task's branch up to date."
          : 'The workflow changed since you reviewed it. Review it again.',
      );
    const view = normalized(document);
    if (view === null)
      return publishRefusal(
        'workflow_ineligible',
        "That workflow isn't valid. Fix it, then try again.",
      );
    if (!getTriggerTypes(document.on).includes('dispatch'))
      return publishRefusal(
        'workflow_ineligible',
        'That workflow has no Manual trigger, which a webhook runs.',
      );
    const projects = await this.host.listProjects();
    const destinationProblem = workflowWebhookDestinationProblem(
      config.workflow,
      view.scope,
      config.destination,
      projects,
    );
    if (destinationProblem !== null)
      return publishRefusal('destination_invalid', destinationProblem);
    const retained: Record<
      string,
      WorkflowWebhookBindingConfig['inputs']['fixed'][string]
    > = {};
    for (const name of request.retainedFixed) {
      const kept =
        current === undefined
          ? undefined
          : ownEntry(current.config.inputs.fixed, name);
      if (
        kept === undefined ||
        ownEntry(config.inputs.fixed, name) !== undefined
      )
        return publishRefusal(
          'inputs_invalid',
          `Enter a value for the fixed input "${name}".`,
        );
      setOwnEntry(retained, name, kept);
    }
    const merged: WorkflowWebhookBindingConfig = {
      ...config,
      name: config.name.trim(),
      inputs: {
        exposed: [...config.inputs.exposed],
        fixed: { ...retained, ...config.inputs.fixed },
      },
    };
    if (
      merged.inputs.exposed.some(
        (name) => ownEntry(merged.inputs.fixed, name) !== undefined,
      )
    )
      return publishRefusal(
        'inputs_invalid',
        'An input is either supplied by the request or fixed, not both.',
      );
    const declared = dispatchInputs(view);
    const inputErrors = workflowWebhookInputPolicyErrors(
      declared,
      merged.inputs,
    );
    if (inputErrors.length > 0)
      return publishRefusal(
        'inputs_invalid',
        inputErrors.map((error) => error.message).join(' '),
      );
    const outputErrors = workflowWebhookOutputMappingErrors(
      merged.outputs,
      declaredOutputs(view),
    );
    if (outputErrors.length > 0)
      return publishRefusal('outputs_invalid', outputErrors.join(' '));
    const revision = workflowWebhookConfigRevision(merged, definitionRevision);
    const manifest = workflowWebhookManifest(
      declared,
      merged.inputs,
      merged.outputs,
    );
    const display = {
      workflowName: (document.name || view.name).slice(0, 256),
      destination: destinationLabel(merged.destination, projects).slice(0, 512),
    };
    const now = this.host.now().toISOString();
    const recorded = await this.store.update((draft) => {
      const existing = draft.bindings[request.bindingId];
      if (existing?.publicationKeys.includes(request.publicationKey))
        return { changed: false, value: 'replay' as const };
      draft.bindings[request.bindingId] = {
        bindingId: request.bindingId,
        config: merged,
        revision,
        definitionRevision,
        enabled: true,
        publicationKeys: withPublicationKey(
          existing?.publicationKeys ?? [],
          request.publicationKey,
        ),
        manifest,
        display,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      return { changed: true, value: 'recorded' as const };
    });
    if (recorded === 'replay') return this.replayPublication(request);
    return { ok: true, revision, definitionRevision, manifest, display };
  }

  private replayPublication(
    request: WorkflowWebhookPublishRequest,
  ): Promise<WorkflowWebhookPublishResult> {
    const now = this.host.now().toISOString();
    return this.store.update<WorkflowWebhookPublishResult>((draft) => {
      const binding = draft.bindings[request.bindingId];
      if (binding === undefined)
        return {
          changed: false,
          value: publishRefusal(
            'publication_superseded',
            'A later change replaced this one. Review the binding again.',
          ),
        };
      if (
        binding.publicationKeys[binding.publicationKeys.length - 1] !==
        request.publicationKey
      )
        return {
          changed: false,
          value: publishRefusal(
            'publication_superseded',
            'A later change replaced this one. Review the binding again.',
          ),
        };
      const value: WorkflowWebhookPublishResult = {
        ok: true,
        revision: binding.revision,
        definitionRevision: binding.definitionRevision,
        manifest: binding.manifest,
        display: binding.display,
      };
      if (binding.enabled) return { changed: false, value };
      draft.bindings[request.bindingId] = {
        ...binding,
        enabled: true,
        updatedAt: now,
      };
      return { changed: true, value };
    });
  }

  async disable(
    bindingId: string,
  ): Promise<{ readonly ok: true; readonly found: boolean }> {
    const now = this.host.now().toISOString();
    return this.store.update<{ readonly ok: true; readonly found: boolean }>(
      (draft) => {
        const binding = draft.bindings[bindingId];
        if (binding === undefined)
          return { changed: false, value: { ok: true, found: false } };
        if (!binding.enabled)
          return { changed: false, value: { ok: true, found: true } };
        draft.bindings[bindingId] = {
          ...binding,
          enabled: false,
          updatedAt: now,
        };
        return { changed: true, value: { ok: true, found: true } };
      },
    );
  }

  async health(bindingIds: readonly string[]): Promise<WorkflowWebhookHealth> {
    if (!this.host.available()) return { bindings: [] };
    const { bindings } = await this.store.read();
    const results: WorkflowWebhookHealth['bindings'][number][] = [];
    for (const bindingId of bindingIds) {
      const binding = bindings[bindingId];
      if (binding === undefined) {
        results.push({
          bindingId,
          state: 'missing',
          revision: null,
          definitionRevision: null,
        });
        continue;
      }
      let definitionRevision: string | null;
      try {
        const document = await this.host.readWorkflow(
          binding.config.workflow,
          binding.config.destination,
        );
        definitionRevision =
          document === null
            ? null
            : await this.revisionOf(binding.config.workflow, document);
      } catch {
        continue;
      }
      results.push({
        bindingId,
        state: !binding.enabled
          ? 'disabled'
          : definitionRevision === binding.definitionRevision
            ? 'current'
            : 'needs_review',
        revision: binding.revision,
        definitionRevision,
      });
    }
    return { bindings: results };
  }

  async start(
    request: WorkflowWebhookStartRequest,
  ): Promise<WorkflowWebhookStartResult> {
    if (!this.host.available())
      return refuse('not_available', WORKFLOW_WEBHOOK_UNAVAILABLE_MESSAGE);
    const document = await this.store.read();
    const binding = document.bindings[request.bindingId];
    if (binding === undefined)
      return refuse(
        'binding_missing',
        "This computer doesn't have that binding.",
      );
    const admitted = document.admissions[request.runId];
    if (admitted !== undefined) {
      if (admitted.bindingId !== request.bindingId)
        return refuse(
          'start_refused',
          'That request ID belongs to another binding.',
        );
      return this.replay(admitted, binding, request);
    }
    if (!binding.enabled)
      return refuse('binding_disabled', 'This binding is disabled.');
    if (binding.revision !== request.revision)
      return refuse(
        'binding_revision_changed',
        'The binding has a newer approved revision.',
      );
    const checked = await this.checkRunnable(binding, request);
    if (!checked.ok) return checked.refusal;
    const executionId = workflowWebhookExecutionId(
      request.bindingId,
      request.runId,
    );
    const busy = await this.activeAdmissionFor(
      request.bindingId,
      request.runId,
    );
    if (busy)
      return refuse(
        'binding_busy',
        'Another request for this binding is still running.',
      );
    const now = this.host.now().toISOString();
    const claimed = !this.launching.has(request.runId);
    if (claimed) this.launching.add(request.runId);
    const recorded = await this.store
      .update((draft) => {
        if (draft.admissions[request.runId] !== undefined)
          return { changed: false, value: 'raced' as const };
        if (
          Object.values(draft.admissions).some(
            (admission) =>
              admission.bindingId === request.bindingId &&
              admission.state !== 'settled',
          )
        )
          return { changed: false, value: 'busy' as const };
        draft.admissions[request.runId] = {
          runId: request.runId,
          bindingId: request.bindingId,
          revision: binding.revision,
          executionId,
          state: 'starting',
          outputs: binding.config.outputs,
          projectId: null,
          worktreeId: null,
          createdAt: now,
          updatedAt: now,
          settledAt: null,
        };
        return { changed: true, value: 'recorded' as const };
      })
      .catch((error: unknown) => {
        if (claimed) this.launching.delete(request.runId);
        throw error;
      });
    if (recorded !== 'recorded') {
      if (claimed) this.launching.delete(request.runId);
      if (recorded === 'busy')
        return refuse(
          'binding_busy',
          'Another request for this binding is still running.',
        );
      return this.start(request);
    }
    try {
      return await this.launchOnce(
        binding,
        request,
        executionId,
        checked.launch,
        false,
      );
    } finally {
      if (claimed) this.launching.delete(request.runId);
    }
  }

  private async checkRunnable(
    binding: WorkflowWebhookStoredBinding,
    request: WorkflowWebhookStartRequest,
  ): Promise<
    | { readonly ok: true; readonly launch: Readonly<Record<string, string>> }
    | { readonly ok: false; readonly refusal: WorkflowWebhookStartResult }
  > {
    const { config } = binding;
    const workflowDocument = await this.host.readWorkflow(
      config.workflow,
      config.destination,
    );
    if (
      workflowDocument === null ||
      (await this.revisionOf(config.workflow, workflowDocument)) !==
        binding.definitionRevision
    )
      return {
        ok: false,
        refusal: refuse(
          'binding_needs_review',
          'The workflow changed since the binding was reviewed.',
        ),
      };
    const view = normalized(workflowDocument);
    if (
      view === null ||
      !getTriggerTypes(workflowDocument.on).includes('dispatch')
    )
      return {
        ok: false,
        refusal: refuse(
          'binding_needs_review',
          "The workflow can't run as reviewed.",
        ),
      };
    const problem = workflowWebhookDestinationProblem(
      config.workflow,
      view.scope,
      config.destination,
      await this.host.listProjects(),
    );
    if (problem !== null)
      return { ok: false, refusal: refuse('target_unavailable', problem) };
    const launch = workflowWebhookLaunchInputs(
      dispatchInputs(view),
      config.inputs,
      request.inputs,
    );
    if (!launch.ok)
      return {
        ok: false,
        refusal: refuse(
          'inputs_rejected',
          "The inputs don't match the workflow.",
          launch.errors,
        ),
      };
    return { ok: true, launch: launch.launch };
  }

  private async activeAdmissionFor(
    bindingId: string,
    runId: string,
  ): Promise<boolean> {
    const { admissions } = await this.store.read();
    for (const admission of Object.values(admissions)) {
      if (
        admission.bindingId !== bindingId ||
        admission.runId === runId ||
        admission.state === 'settled'
      )
        continue;
      const execution = await this.executionOf(admission);
      if (execution === 'unreadable') return true;
      if (execution !== null && !terminal(execution.status)) return true;
      if (execution === null && this.launching.has(admission.runId))
        return true;
      await this.settle(admission.runId);
    }
    return false;
  }

  private async replay(
    admission: WorkflowWebhookAdmission,
    binding: WorkflowWebhookStoredBinding,
    request: WorkflowWebhookStartRequest,
  ): Promise<WorkflowWebhookStartResult> {
    const execution = await this.host.readExecution(admission.executionId);
    if (execution !== null) {
      if (admission.state === 'starting')
        await this.markStarted(
          admission.runId,
          execution.projectId,
          execution.worktreeId,
        );
      return {
        ok: true,
        executionId: admission.executionId,
        replayed: true,
        projectId: execution.projectId,
        worktreeId: execution.worktreeId,
      };
    }
    if (admission.state === 'settled')
      return refuse(
        'start_refused',
        "This request's run is no longer on this computer.",
      );
    if (admission.state === 'started')
      return {
        ok: true,
        executionId: admission.executionId,
        replayed: true,
        projectId: admission.projectId,
        worktreeId: admission.worktreeId,
      };
    if (this.launching.has(admission.runId))
      return refuse('binding_busy', 'This request is still starting.');
    this.launching.add(admission.runId);
    try {
      if (!binding.enabled)
        return await this.refuseAdmitted(
          admission,
          refuse('binding_disabled', 'This binding is disabled.'),
        );
      if (binding.revision !== admission.revision)
        return await this.refuseAdmitted(
          admission,
          refuse(
            'binding_revision_changed',
            'The binding has a newer approved revision.',
          ),
        );
      const checked = await this.checkRunnable(binding, request);
      if (!checked.ok)
        return await this.refuseAdmitted(admission, checked.refusal);
      return await this.launchOnce(
        binding,
        request,
        admission.executionId,
        checked.launch,
        true,
      );
    } finally {
      this.launching.delete(admission.runId);
    }
  }

  private async refuseAdmitted(
    admission: WorkflowWebhookAdmission,
    refusal: WorkflowWebhookStartResult,
  ): Promise<WorkflowWebhookStartResult> {
    await this.settle(admission.runId);
    return refusal;
  }

  private async launchOnce(
    binding: WorkflowWebhookStoredBinding,
    request: WorkflowWebhookStartRequest,
    executionId: string,
    inputs: Readonly<Record<string, string>>,
    replayed: boolean,
  ): Promise<WorkflowWebhookStartResult> {
    let started: {
      readonly projectId: string | null;
      readonly worktreeId: string | null;
    };
    try {
      started = await this.host.start({
        executionId,
        bindingId: request.bindingId,
        runId: request.runId,
        bindingName: binding.config.name,
        workflow: binding.config.workflow,
        destination: binding.config.destination,
        definitionRevision: binding.definitionRevision,
        inputs,
      });
    } catch (error) {
      const existing = await this.host.readExecution(executionId);
      if (existing === null && this.host.isExecutionLive(executionId))
        return refuse('binding_busy', 'This request is still starting.');
      if (existing !== null) {
        await this.markStarted(
          request.runId,
          existing.projectId,
          existing.worktreeId,
        );
        return {
          ok: true,
          executionId,
          replayed: true,
          projectId: existing.projectId,
          worktreeId: existing.worktreeId,
        };
      }
      await this.settle(request.runId);
      return refuse(
        'start_refused',
        error instanceof Error && error.message
          ? this.publicText(error.message, "The workflow didn't start.")
          : "The workflow didn't start.",
      );
    }
    await this.markStarted(
      request.runId,
      started.projectId,
      started.worktreeId,
    );
    return {
      ok: true,
      executionId,
      replayed,
      projectId: started.projectId,
      worktreeId: started.worktreeId,
    };
  }

  private markStarted(
    runId: string,
    projectId: string | null,
    worktreeId: string | null,
  ): Promise<void> {
    const now = this.host.now().toISOString();
    return this.store.update((draft) => {
      const admission = draft.admissions[runId];
      if (admission === undefined || admission.state !== 'starting')
        return { changed: false, value: undefined };
      draft.admissions[runId] = {
        ...admission,
        state: 'started',
        projectId,
        worktreeId,
        updatedAt: now,
      };
      return { changed: true, value: undefined };
    });
  }

  private settle(runId: string): Promise<void> {
    const now = this.host.now().toISOString();
    return this.store.update((draft) => {
      const admission = draft.admissions[runId];
      if (admission === undefined || admission.state === 'settled')
        return { changed: false, value: undefined };
      this.unreadable.delete(runId);
      draft.admissions[runId] = {
        ...admission,
        state: 'settled',
        updatedAt: now,
        settledAt: now,
      };
      return { changed: true, value: undefined };
    });
  }

  async status(request: {
    readonly bindingId: string;
    readonly runId: string;
  }): Promise<WorkflowWebhookComputerStatus> {
    const { admissions } = await this.store.read();
    const admission = admissions[request.runId];
    if (admission === undefined || admission.bindingId !== request.bindingId)
      return { state: 'not_admitted' };
    const read = await this.executionOf(admission);
    if (read === 'unreadable')
      throw new Error("The run's execution can't be read right now.");
    const execution = read;
    if (execution === null) {
      const starting = admission.state === 'starting';
      if (!starting) await this.settle(admission.runId);
      return {
        state: 'admitted',
        executionId: admission.executionId,
        revision: 0,
        execution: starting ? 'starting' : 'missing',
        pauseReasons: [],
        projectId: admission.projectId,
        worktreeId: admission.worktreeId,
      };
    }
    if (terminal(execution.status)) await this.settle(admission.runId);
    const base = {
      state: 'admitted' as const,
      executionId: admission.executionId,
      revision: execution.revision,
      execution: execution.status,
      pauseReasons:
        execution.status === 'paused'
          ? execution.pauseReasons.length > 0
            ? [...new Set(execution.pauseReasons)]
            : (['other'] as const).slice()
          : [],
      projectId: execution.projectId,
      worktreeId: execution.worktreeId,
      ...(execution.error === undefined
        ? {}
        : {
            error: this.publicText(execution.error, 'The workflow failed.'),
          }),
      ...(execution.status !== 'failure' ||
      execution.failureReason === undefined
        ? {}
        : { failureReason: execution.failureReason }),
    };
    if (execution.status !== 'success') return base;
    const outputs = projectWorkflowWebhookOutputs(
      admission.outputs,
      (jobId) => execution.jobOutputs(jobId),
      (value) => this.host.isUnsafeOutput(value),
    );
    return {
      ...base,
      outputs: outputs.ok
        ? { ok: true, values: { ...outputs.values } }
        : { ok: false, error: outputs.error },
    };
  }
}
