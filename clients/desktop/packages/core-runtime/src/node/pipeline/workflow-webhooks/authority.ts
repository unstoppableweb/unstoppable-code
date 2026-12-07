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

/**
 * The computer's workflow webhook binding authority (core). It alone turns
 * a webhook request into a workflow run here: it validates a configuration
 * against this computer's own workflows and destinations, records the
 * revision a person approved, and admits each request against that record.
 * The hosted service supplies only a binding ID, a revision, a request ID
 * and the caller's inputs; fixed inputs, the workflow and its destination
 * come from this computer's record.
 *
 * One request runs at a time per binding. Each request's admission is
 * written before its workflow starts, under an execution ID derived from
 * the binding and request, so a repeated start (a lost acknowledgment, a
 * restart, a second worker) finds the run it already made and never starts
 * another. Host effects (reading definitions, listing destinations, starting
 * the Manual run, reading execution state) are injected ports.
 */

/** A saved workflow this computer may bind. */
export interface WorkflowWebhookWorkflowSource {
  readonly ref: WorkflowWebhookWorkflowRef;
  readonly name: string;
  readonly description?: string;
  /** The parsed document, or null when it couldn't be read. */
  readonly pipeline: Pipeline | null;
}

/** What a start asks the host to run, as the Manual (`dispatch`) trigger. */
export interface WorkflowWebhookHostStart {
  readonly executionId: string;
  readonly bindingId: string;
  readonly runId: string;
  readonly bindingName: string;
  readonly workflow: WorkflowWebhookWorkflowRef;
  readonly destination: WorkflowWebhookDestination;
  /**
   * The definition revision the person reviewed. The host refuses the start
   * when the document it actually starts has another one.
   */
  readonly definitionRevision: string;
  /** The launch contract's strings: caller values and fixed values. */
  readonly inputs: Readonly<Record<string, string>>;
}

/** One execution as the authority reads it. */
export interface WorkflowWebhookExecutionSnapshot {
  readonly status:
    | 'pending'
    | 'running'
    | 'paused'
    | 'success'
    | 'failure'
    | 'cancelled';
  /** Authoritative pause reasons while paused. */
  readonly pauseReasons: readonly WorkflowWebhookPauseReason[];
  readonly projectId: string | null;
  readonly worktreeId: string | null;
  /** Grows with every change to the execution, to order updates. */
  readonly revision: number;
  /** A logical job's declared outputs. */
  jobOutputs(jobId: string): WorkflowWebhookJobOutputs;
  /** The execution's own error, bounded. */
  readonly error?: string;
}

export interface WorkflowWebhookHostPorts {
  now(): Date;
  /** Whether workflow webhooks are on for this computer's account. */
  available(): boolean;
  listWorkflows(): Promise<readonly WorkflowWebhookWorkflowSource[]>;
  /**
   * The document a run of `ref` at `destination` would start now, or null
   * when it or its destination is gone. Throws when it can't be read now.
   */
  readWorkflow(
    ref: WorkflowWebhookWorkflowRef,
    destination: WorkflowWebhookDestination,
  ): Promise<Pipeline | null>;
  listProjects(): Promise<readonly WorkflowWebhookCatalogProject[]>;
  /**
   * Starts the run through the normal Manual start. Throws when the start
   * refused or failed; the authority then asks {@link readExecution}
   * whether an execution exists anyway.
   */
  start(request: WorkflowWebhookHostStart): Promise<{
    readonly projectId: string | null;
    readonly worktreeId: string | null;
  }>;
  /**
   * The execution with this ID, or null when none exists here. Throws when
   * it can't be read now (a sharing violation, a damaged file): the
   * authority never treats an unreadable execution as gone.
   */
  readExecution(
    executionId: string,
  ): Promise<WorkflowWebhookExecutionSnapshot | null>;
  /** Whether an exported value carries a secret the host knows about. */
  isUnsafeOutput(value: string): boolean;
  /** Whether the host is running this execution now, in any process. */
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

/** Canonical JSON: keys sorted at every depth. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortedJson(value));
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** A workflow document's revision: any change to what runs changes it. */
export function workflowWebhookDefinitionRevision(pipeline: Pipeline): string {
  return sha256(canonicalJson(pipeline)).slice(0, 32);
}

/** A binding revision: its full configuration and the reviewed definition. */
export function workflowWebhookConfigRevision(
  config: WorkflowWebhookBindingConfig,
  definitionRevision: string,
): string {
  return sha256(`${canonicalJson(config)}\u001f${definitionRevision}`).slice(
    0,
    32,
  );
}

/** The run's execution ID: stable for the binding and request. */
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

/** The inputs the Manual trigger declares, as the engine reads them. */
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

/**
 * Local paths: POSIX, drive letter (either slash), UNC, `file://` and
 * home-relative ones. Not URL paths.
 */
const LOCAL_PATH =
  /(?<![\w:/.])(?:file:\/\/\/?|[A-Za-z]:[\\/]|\\\\|~[\\/]|\/)(?:[^\s'"`<>|]+[\\/])+[^\s'"`<>|:]*/g;

/**
 * What a path the pattern couldn't fully remove leaves behind (a Windows
 * user name with a space, for example): text with it is replaced whole.
 */
const PATH_REMNANT =
  /(?<![A-Za-z])[A-Za-z]:[\\/]|file:\/\/|(?:^|\s)~[\\/]|\w\\\w/;

/**
 * Consecutive failed reads after which an admission's execution counts as
 * gone, so one unreadable state file can't hold a binding's slot forever.
 * Reads come every 5 to 15 seconds, so this is a few minutes of failures.
 */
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

/**
 * Why `destination` can't run `ref` with these declared scopes, or null.
 * Repository workflows run only in their own project; no project is only
 * for a library workflow that declares `global`.
 */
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
  /**
   * Requests whose start is running in this process now. An admission still
   * `starting` with no execution and no start here was interrupted (a crash
   * or quit between admission and start).
   */
  private readonly launching = new Set<string>();
  /** Consecutive failed execution reads, by request. */
  private readonly unreadable = new Map<string, number>();

  constructor(
    private readonly store: WorkflowWebhookStore,
    private readonly host: WorkflowWebhookHostPorts,
  ) {}

  /**
   * Error text an external caller may see: local paths removed, and
   * replaced entirely when it looks like it carries a secret.
   */
  private publicText(text: string, fallback: string): string {
    // Bounded before matching: the path pattern backtracks on long input.
    const stripped = bounded(text).replace(LOCAL_PATH, '<path>');
    return PATH_REMNANT.test(stripped) || this.host.isUnsafeOutput(stripped)
      ? fallback
      : bounded(stripped);
  }

  /**
   * An admission's execution, or `unreadable` while reads fail. A run that
   * keeps failing reads past {@link UNREADABLE_READS_MAX} counts as gone,
   * unless the host still runs it (a state file locked mid-run).
   */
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

  /**
   * Saved workflows and destinations the setup wizard offers. Nothing while
   * workflow webhooks are off here: names stay on this computer.
   */
  async catalog(): Promise<WorkflowWebhookCatalog> {
    if (!this.host.available()) return { workflows: [], projects: [] };
    const [sources, projects] = await Promise.all([
      this.host.listWorkflows(),
      this.host.listProjects(),
    ]);
    const workflows: WorkflowWebhookCatalogWorkflow[] = sources.map(
      (source) => {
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
        const manual = getTriggerTypes(document.on).includes('dispatch');
        return {
          ...base,
          definitionRevision: workflowWebhookDefinitionRevision(document),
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
      },
    );
    return { workflows, projects: [...projects] };
  }

  /**
   * Validates a reviewed configuration against this computer and records
   * it as the binding's approved revision. A publication key the binding
   * already completed answers its recorded revision again.
   */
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
    const definitionRevision = workflowWebhookDefinitionRevision(document);
    if (definitionRevision !== request.definitionRevision)
      return publishRefusal(
        'workflow_changed',
        // The review shows a repository workflow from the project's own
        // checkout; a task runs the copy on its branch.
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
      // A concurrent replay of the same publication recorded it already.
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

  /**
   * A publication key this binding already recorded. Only its latest one
   * answers again (turning the binding back on if it was disabled since:
   * the person saved it again); an older one was replaced by a later save
   * and is refused, so its caller never takes the later save's revision.
   */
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

  /** Stops a binding from starting new work. Runs already admitted continue. */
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

  /** Whether each binding's workflow still matches its reviewed revision. */
  async health(bindingIds: readonly string[]): Promise<WorkflowWebhookHealth> {
    // Off here: answer nothing rather than read workflows (the hosted side
    // changes nothing for a binding the answer leaves out).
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
      let document: Pipeline | null;
      try {
        document = await this.host.readWorkflow(
          binding.config.workflow,
          binding.config.destination,
        );
      } catch {
        // Unreadable right now isn't changed: leave this binding out, and
        // the hosted side leaves it as it is.
        continue;
      }
      const definitionRevision =
        document === null ? null : workflowWebhookDefinitionRevision(document);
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

  /**
   * Admits one request, or replays its admission. Checks run in order:
   * availability, binding, revision, the workflow still as reviewed, its
   * destination, the inputs, then the binding's one slot. The admission is
   * durable before the workflow starts.
   */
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
    // Claimed before the admission exists, so a concurrent start for another
    // request never takes this admission for an interrupted one.
    const claimed = !this.launching.has(request.runId);
    if (claimed) this.launching.add(request.runId);
    const recorded = await this.store
      .update((draft) => {
        if (draft.admissions[request.runId] !== undefined)
          return { changed: false, value: 'raced' as const };
        // Another request may have been admitted meanwhile.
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
      workflowWebhookDefinitionRevision(workflowDocument) !==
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

  /**
   * Whether another request still holds this binding's one slot: a live
   * execution, or a start running in this process now. An admission whose
   * execution ended, is gone, or whose start was interrupted releases it.
   * The hosted service sends one request per binding at a time, so a start
   * for another request means it stopped waiting on the earlier one.
   */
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
      // Unreadable isn't gone: keep the slot until a read succeeds, or
      // until enough reads failed in a row.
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
    // Its first start is still running here: wait for it.
    if (this.launching.has(admission.runId))
      return refuse('binding_busy', 'This request is still starting.');
    // The admission was recorded but no execution exists: the start never
    // reached the workflow (a crash between the two). Start it now, under
    // the same execution ID, against the revision it was admitted for. The
    // run is claimed before anything is awaited, so a second replay waits.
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
      // An execution that exists anyway (a duplicate start the run path
      // refused as already reserved) is this request's run. A failed read
      // leaves the outcome unknown: the call fails and the admission stays
      // `starting`, so a later start resumes it.
      const existing = await this.host.readExecution(executionId);
      // Reserved but not yet written (another start of this run is
      // underway): it isn't refused, so keep the admission and wait.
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

  /** Releases the binding's slot once; later calls change nothing. */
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

  /**
   * One request's execution, pauses and results. `not_admitted` is durable:
   * a request without an admission never started here. An admission without
   * an execution is `starting` while its start hasn't finished (running now,
   * or interrupted: the hosted service sends the same start again, which
   * {@link replay} resumes), and `missing` once the execution is gone.
   */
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
      // A started run whose execution is gone never settles on its own.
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
