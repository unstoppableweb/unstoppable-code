import { realpath } from 'node:fs/promises';
import { isAbsolute, join, normalize, sep } from 'node:path';
import { isInsidePipelineRoot } from '@canopy/core-runtime/node';
import {
  C0_SCHEDULE_CAPABILITIES,
  isSafeSegment,
  scheduleRecordKind,
} from '@canopy/core-runtime/node/automation/supported-kind';
import {
  readPipelineAccess,
  type PipelineHostSettlement,
  type PipelineNoAppOwner,
  type PipelineNoAppRun,
} from '@canopy/core-runtime/node/pipeline/host';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  getGlobalExecutionWorkspaceDir,
  resolveChildCwd,
  resolveStepCwd,
  workingDirectoryOf,
} from '@canopy/execution-engine/node/pipelines/executor/child-folder';
import {
  ChildPipelineNotFoundError,
  resolveChildPipeline,
} from '@canopy/execution-engine/node/pipelines/executor/child-pipeline-resolver';
import { MAX_NESTED_STEP_DEPTH } from '@canopy/execution-engine/node/pipelines/executor/nesting-limit';
import { getProjectPipelinesDirCandidates } from '@canopy/execution-engine/pipelines/config-paths';
import {
  hasExpression,
  readInlineChildWorkflow,
} from '@canopy/execution-engine/pipelines/inline-child-workflow';
import {
  executionContextSatisfies,
  normalizePipelineScopes,
} from '@canopy/pipeline-interop/scope';
import {
  WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX,
  type WorkerPipelineChildWorkflowAnswer,
  type WorkerPipelineChildWorkflowQuestion,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineHostRequest,
  type WorkerPipelineWithoutAppRefusalDetails,
  type WorkerPipelineWithoutAppRefusalReason,
} from '@canopy/protocol/canopy-core';
import {
  readScheduleRecordFacts,
  stepsFacts,
  type ScheduleFactPorts,
  type StoredPipelinePathPort,
  type UnattendedLaunchPorts,
} from './automation-unattended-launch';
import { daemonBundledPipelinesDir } from './execution-hosts';
import { loadExecutionState } from './pipeline-execution-reads';
import { PipelineNoAppRefusal as Refusal } from './pipeline-no-app-refusal';

export type NoAppChildPorts = ScheduleFactPorts &
  StoredPipelinePathPort &
  Pick<UnattendedLaunchPorts, 'pipelineEnvironment'>;

type Phase = 'start' | 'retained';
type Pipeline = Readonly<Record<string, unknown>>;
type PipelineContent = Parameters<typeof stepsFacts>[0];
type StepInputs = NonNullable<
  PipelineContent['jobs'][string]['steps'][number]['with']
>;
type RunOwner = Pick<
  WorkerPipelineExecutionStartParams,
  'owner' | 'runScope' | 'workspaceId' | 'worktreeId'
>;
type RunPlace = Pick<
  WorkerPipelineHostLaunch,
  'cwd' | 'repoPath' | 'bundledActionsDir'
>;
type StartQuestion = Extract<
  WorkerPipelineChildWorkflowQuestion,
  { ask: 'start' }
>;

interface ParentRun {
  readonly owner: RunOwner;
  readonly place: RunPlace;
  readonly outsideApp: boolean;
}

interface ChildDefinition {
  readonly pipeline: Pipeline;
  readonly isUnfilledText?: true;
  readonly isScopeUnknown?: boolean;
  readonly isTooLarge?: boolean;
  readonly locator?: StartQuestion['locator'];
}

interface Folder {
  readonly cwd: string;
  readonly isCwdUnknown: boolean;
}

interface ParentWorkflow extends Folder {
  readonly pipeline: Pipeline;
  readonly isUnfilledText?: true;
  readonly fileDir?: string;
  readonly repoPath?: string;
}

interface ChildCall {
  readonly name: string;
  readonly inputs: Readonly<StepInputs>;
  readonly elsewhere: boolean;
  readonly workingDirectory: string | undefined;
}

interface ChildRefusal {
  readonly reason: WorkerPipelineWithoutAppRefusalReason;
  readonly why: string;
}

export interface DaemonNoAppChildrenOptions {
  readonly dataRoot: string;
  readonly ports: () => NoAppChildPorts | undefined;
  readonly guardAccess?: PipelineNoAppOwner['guardAccess'];
  readonly hasAgentSteps: (launch: WorkerPipelineHostLaunch) => boolean;
  readonly stepsRefusal: (
    owner: RunOwner,
    pipeline: Pipeline,
    outsideApp: boolean,
    phase: Phase,
    isUnknown?: (value: unknown) => boolean,
  ) => Promise<WorkerPipelineWithoutAppRefusalReason | undefined>;
  readonly withinPairing: (
    run: PipelineNoAppRun,
    projectId: string,
  ) => Promise<void>;
}

export interface DaemonNoAppChildren {
  startRefusal(
    owner: RunOwner & Pick<WorkerPipelineExecutionStartParams, 'executionId'>,
    launch: WorkerPipelineHostLaunch,
    outsideApp: boolean,
  ): ReturnType<PipelineNoAppOwner['refusal']>;
  answer(
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    question: WorkerPipelineChildWorkflowQuestion,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement>;
  admitted(runId: string, childId: string): boolean;
  endRun(runId: string): void;
}

const BUILTIN = 'builtin/';
const RUN_PIPELINE = `${BUILTIN}run-pipeline`;
const NO_COMMAND = ':';
const PLAIN_SHELL = 'bash';
const CAUSE_MAX_LENGTH = 300;
const KNOWN_CHILDREN_MAX = 200;
const STORED_ID = /^[A-Za-z0-9_-]+$/;
const OPEN_APP = 'Open the desktop app, then run the workflow again.';

const NOT_LOCAL: ChildRefusal = {
  reason: 'steps',
  why: `without the desktop app, only your own local workflows can be started. ${OPEN_APP}`,
};
const NOT_IN_FOLDER: ChildRefusal = {
  reason: 'steps',
  why: "its file isn't in the folder this workflow runs in. Move it there, or open the desktop app.",
};
const OTHER_PLACE: ChildRefusal = {
  reason: 'steps',
  why: `without the desktop app, it can only run in the folder of the workflow that starts it. ${OPEN_APP}`,
};
const USES_MODEL: ChildRefusal = {
  reason: 'steps',
  why: `it has a step that uses a model, which a child workflow can only run with the desktop app. ${OPEN_APP}`,
};
const NEEDS_NODE: ChildRefusal = {
  reason: 'steps',
  why: `it has a step that runs on Node.js, which needs the desktop app. ${OPEN_APP}`,
};
const NEEDS_APP: ChildRefusal = {
  reason: 'steps',
  why: `it has a step that needs the desktop app. ${OPEN_APP}`,
};
const NOT_YOURS: ChildRefusal = {
  reason: 'owner',
  why: "the background service couldn't confirm that every project it uses is yours. Check the projects, then run the workflow again.",
};
const UNCHECKED: ChildRefusal = {
  reason: 'membership_pending',
  why: "the background service couldn't check who owns a project it uses. Run the workflow again.",
};
const NO_VARIABLES: ChildRefusal = {
  reason: 'steps',
  why: `the background service can't use your variables for workflows. ${OPEN_APP}`,
};
const FOREIGN: ChildRefusal = {
  reason: 'steps',
  why: "it doesn't belong to this workflow run. Run the workflow again.",
};
const TOO_LARGE: ChildRefusal = {
  reason: 'steps',
  why: 'it is too large. Split it into smaller workflows, then run the workflow again.',
};

function outOfScope(runScope: RunOwner['runScope']): ChildRefusal {
  return {
    reason: 'steps',
    why: `its scope doesn't include "${runScope}", where this workflow runs. Add it to the scope of the child workflow, then run the workflow again.`,
  };
}

function unreadable(error: unknown): ChildRefusal {
  const cause = (error instanceof Error ? error.message : String(error))
    .split('\n', 1)[0]
    ?.trim()
    .slice(0, CAUSE_MAX_LENGTH)
    .replace(/[.:]$/, '');
  return {
    reason: 'steps',
    why: `it couldn't be read. ${cause || 'The cause is unknown'}.`,
  };
}

const STEP_REFUSALS: Readonly<
  Record<WorkerPipelineWithoutAppRefusalReason, ChildRefusal>
> = {
  steps: NEEDS_APP,
  custody: NEEDS_APP,
  tracked_plan: NEEDS_APP,
  app_connected: NEEDS_APP,
  owner: NOT_YOURS,
  membership_pending: UNCHECKED,
};

function refused(name: string, { why }: ChildRefusal): Refusal {
  return new Refusal(
    'unsupported_action',
    `Couldn't start child workflow "${name.slice(0, 200)}": ${why}`,
  );
}

function answered(
  answer: WorkerPipelineChildWorkflowAnswer,
): PipelineHostSettlement {
  return {
    kind: 'owner',
    settlement: {
      result: {
        status: 'owner',
        value: { kind: 'pipeline.childWorkflow', answer },
      },
    },
  };
}

function placeOf({ cwd, repoPath, bundledActionsDir }: RunPlace): RunPlace {
  return {
    cwd,
    bundledActionsDir,
    ...(repoPath !== undefined && { repoPath }),
  };
}

function writtenInput(value: StepInputs[string] | undefined): string {
  return value === undefined ? '' : String(value);
}

function inputText(value: StepInputs[string] | undefined): string {
  return writtenInput(value).trim();
}

function* childSteps(pipeline: Pipeline): Generator<ChildCall> {
  if (!hasReadableSteps(pipeline)) return;
  for (const job of Object.values(pipeline.jobs)) {
    for (const step of job.steps) {
      if (typeof step.uses !== 'string' || step.uses.trim() !== RUN_PIPELINE)
        continue;
      const inputs: StepInputs = isRecord(step.with) ? step.with : {};
      yield {
        name: inputText(inputs.pipeline) || 'inline-pipeline',
        inputs,
        elsewhere: isRecord(step.target) && step.target.scope !== 'inherit',
        workingDirectory: workingDirectoryOf(pipeline, job, step),
      };
    }
  }
}

function knownSettings(owner: Pipeline): Pipeline {
  return Object.fromEntries(
    Object.entries(owner).filter(([, value]) => !hasExpression(value)),
  );
}

function defaultShellOf({ defaults }: Pipeline): unknown {
  return isRecord(defaults) && isRecord(defaults.run)
    ? defaults.run.shell
    : undefined;
}

function knownTarget(target: unknown): unknown {
  return hasExpression(target) ||
    (isRecord(target) && hasExpression(target.scope))
    ? undefined
    : target;
}

function mayBeBuiltin(uses: string): boolean {
  const [written = ''] = uses.trimStart().split('${{', 1);
  return written.startsWith(BUILTIN) || BUILTIN.startsWith(written);
}

function knownAction(step: Pipeline): Pipeline {
  const { uses, run, ...rest } = step;
  if (typeof uses !== 'string' || uses === '') return step;
  if (!hasExpression(uses))
    return hasExpression(run) ? { ...rest, uses } : step;
  if (!mayBeBuiltin(uses)) return step;
  if (isRecord(rest.target) && rest.target.scope !== 'inherit')
    return { ...rest, uses: RUN_PIPELINE };
  return run && !hasExpression(run)
    ? { ...rest, run }
    : { ...rest, run: NO_COMMAND, shell: PLAIN_SHELL };
}

function knownStep(step: unknown, inheritedShell: unknown): unknown {
  if (!isRecord(step)) return step;
  const known = knownAction({ ...step, target: knownTarget(step.target) });
  return hasExpression(known.shell ?? inheritedShell)
    ? { ...known, shell: PLAIN_SHELL }
    : known;
}

function knownJob(job: unknown, workflowShell: unknown): unknown {
  if (!isRecord(job)) return job;
  const { steps } = job;
  if (hasExpression(steps)) return { ...knownSettings(job), steps: [] };
  if (!Array.isArray(steps)) return job;
  const shell = defaultShellOf(job) ?? workflowShell;
  return {
    ...knownSettings(job),
    steps: steps
      .filter((step) => !hasExpression(step))
      .map((step) => knownStep(step, shell)),
  };
}

function knownParts(pipeline: Pipeline): Pipeline {
  const { jobs } = pipeline;
  const shell = defaultShellOf(pipeline);
  return {
    ...knownSettings(pipeline),
    jobs: isRecord(jobs)
      ? Object.fromEntries(
          Object.entries(jobs)
            .filter(([, job]) => !hasExpression(job))
            .map(([id, job]) => [id, knownJob(job, shell)]),
        )
      : {},
  };
}

function isPartlyUnknown(value: unknown): boolean {
  return Array.isArray(value)
    ? value.some(hasExpression)
    : hasExpression(value);
}

function isLargerThanAllowed(pipeline: object): boolean {
  return (
    JSON.stringify(pipeline).length > WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX
  );
}

function isOutsideAnyFolder(folder: string): boolean {
  return (
    isAbsolute(folder) ||
    normalize(folder)
      .split(sep)
      .every((part) => part === '..' || part === '')
  );
}

function folderIn(
  base: Folder,
  folder: string | undefined,
  resolveIn: typeof resolveStepCwd,
): Folder {
  if (hasExpression(folder)) return { cwd: base.cwd, isCwdUnknown: true };
  if (base.isCwdUnknown && !isOutsideAnyFolder(folder ?? '')) return base;
  return { ...base, cwd: resolveIn(base.cwd, folder) };
}

function declares(pipeline: Pipeline, member: string): boolean {
  const value = pipeline[member];
  return Array.isArray(value) ? value.length > 0 : value !== undefined;
}

function hasReadableSteps(
  pipeline: Pipeline,
): pipeline is Pipeline & PipelineContent {
  const { jobs } = pipeline;
  return (
    isRecord(jobs) &&
    Object.values(jobs).every(
      (job) =>
        isRecord(job) && Array.isArray(job.steps) && job.steps.every(isRecord),
    )
  );
}

function runtimeRefusal(
  pipeline: Pipeline,
  bundledActionsDir: string,
): ChildRefusal | undefined {
  if (!hasReadableSteps(pipeline)) return NEEDS_APP;
  const steps = stepsFacts(pipeline, bundledActionsDir, {
    hostSteps: true,
    agentSteps: true,
    childWorkflows: true,
  });
  if (!steps.eligible)
    return steps.reason === 'node_runtime' ? NEEDS_NODE : NEEDS_APP;
  if (steps.agentSteps) return USES_MODEL;
  return steps.needsNode ? NEEDS_NODE : undefined;
}

function parsed(document: string): Pipeline | undefined {
  const value: unknown = JSON.parse(document);
  return isRecord(value) ? value : undefined;
}

export function createDaemonNoAppChildren(
  options: DaemonNoAppChildrenOptions,
): DaemonNoAppChildren {
  const children = new Map<string, Set<string>>();
  const executionsDir = join(options.dataRoot, 'pipeline-executions');

  const ownWorkflow = (
    reference: string,
  ): ReturnType<NoAppChildPorts['userPipeline']> => {
    const ports = options.ports();
    if (!ports || !isSafeSegment(reference)) return null;
    return ports.userPipeline(reference);
  };

  async function isLocalWorkflow(
    pipelineId: string,
    { workspaceId, worktreeId }: RunOwner,
  ): Promise<boolean> {
    const ports = options.ports();
    if (!ports) return false;
    const activity = {
      id: `child:${pipelineId}`,
      name: pipelineId,
      schedule: { kind: 'one_time', runAt: new Date(0).toISOString() },
      action: {
        type: 'worktree_pipeline',
        pipelineSource: 'user',
        pipelineId,
        ...(workspaceId !== null && { workspaceId }),
        target:
          worktreeId === null
            ? { kind: 'global' }
            : { kind: 'task', taskId: worktreeId },
      },
    };
    const facts = await readScheduleRecordFacts(
      activity,
      [activity],
      {
        ...ports,
        userPipeline: (id) => {
          const stored = ports.userPipeline(id);
          return (
            stored && {
              ...stored,
              content: { ...stored.content, on: 'dispatch', jobs: {} },
            }
          );
        },
      },
      C0_SCHEDULE_CAPABILITIES,
    );
    if (
      !scheduleRecordKind(activity, facts, C0_SCHEDULE_CAPABILITIES).supported
    )
      return false;
    const installs = await ports.holds.openInstalls();
    return installs !== null && !installs.has(pipelineId);
  }

  async function inRunFolder(
    file: string,
    { owner, place }: ParentRun,
  ): Promise<boolean> {
    if (owner.runScope === 'global') return false;
    const [root, real] = await Promise.all([
      realpath(place.repoPath ?? place.cwd),
      realpath(file).catch((error: unknown) => {
        if (isRecord(error) && error.code === 'ENOENT') return undefined;
        throw error;
      }),
    ]);
    return real !== undefined && isInsidePipelineRoot(root, real);
  }

  async function sourceRefusal(
    run: ParentRun,
    { pipeline, locator }: ChildDefinition,
  ): Promise<ChildRefusal | undefined> {
    if (declares(pipeline, 'assets')) return NOT_LOCAL;
    switch (locator?.type) {
      case undefined:
        return undefined;
      case 'file':
        return (await inRunFolder(locator.value, run))
          ? undefined
          : NOT_IN_FOLDER;
      case 'stored':
        return locator.source === 'user' &&
          (await isLocalWorkflow(locator.value, run.owner))
          ? undefined
          : NOT_LOCAL;
      case 'shared':
        return NOT_LOCAL;
    }
  }

  async function childRefusal(
    run: ParentRun,
    child: ChildDefinition,
    phase: Phase,
  ): Promise<ChildRefusal | undefined> {
    const { owner, place, outsideApp } = run;
    const { pipeline } = child;
    const source = await sourceRefusal(run, child);
    if (source) return source;
    if (
      !child.isScopeUnknown &&
      !executionContextSatisfies(
        normalizePipelineScopes(pipeline.scope, 'Pipeline'),
        owner.runScope,
      )
    )
      return outOfScope(owner.runScope);
    if (
      declares(pipeline, 'model_aliases') ||
      declares(pipeline, 'plugin_collections')
    )
      return NEEDS_APP;
    for (const { elsewhere } of childSteps(pipeline))
      if (elsewhere) return OTHER_PLACE;
    if (
      options.hasAgentSteps({
        ...place,
        pipeline: { ...pipeline },
        env: {},
        secretEnv: {},
      })
    )
      return USES_MODEL;
    const runtime = runtimeRefusal(pipeline, place.bundledActionsDir);
    if (runtime) return runtime;
    const reason = await options.stepsRefusal(
      owner,
      pipeline,
      outsideApp,
      phase,
      child.isUnfilledText && hasExpression,
    );
    return reason && STEP_REFUSALS[reason];
  }

  async function findChild(
    { owner: { runScope } }: ParentRun,
    parent: ParentWorkflow,
    { inputs, workingDirectory }: ChildCall,
  ): Promise<(ChildDefinition & { readonly at: ParentWorkflow }) | undefined> {
    const { cwd: rootCwd, isCwdUnknown: isRootUnknown } = parent;
    const stepFolder = folderIn(
      { cwd: rootCwd, isCwdUnknown: isRootUnknown },
      workingDirectory,
      resolveStepCwd,
    );
    const childCwd = runScope === 'global' ? '' : writtenInput(inputs.cwd);
    const childFolder = folderIn(stepFolder, childCwd, resolveChildCwd);
    const reference = inputText(inputs.pipeline);
    if (hasExpression(reference)) return undefined;
    const ownRepoFolder = childFolder.isCwdUnknown
      ? undefined
      : childFolder.cwd;
    const repoFolder =
      childCwd.trim() && runScope === 'directory'
        ? ownRepoFolder
        : parent.repoPath;
    const mayStartInRunFolder =
      runScope === 'global' && childFolder.cwd !== rootCwd;
    const at = {
      ...childFolder,
      isCwdUnknown: childFolder.isCwdUnknown || mayStartInRunFolder,
      ...(repoFolder !== undefined && { repoPath: repoFolder }),
    };
    const { pipeline_yaml: yaml } = inputs;
    const text = writtenInput(yaml);
    const isUnfilled =
      hasExpression(text) &&
      (typeof yaml === 'string' || parent.isUnfilledText === true);
    if (!reference && isUnfilled) {
      const written =
        typeof yaml === 'string' ? readInlineChildWorkflow(text) : undefined;
      if (!written) return undefined;
      const pipeline = knownParts({ ...written });
      return {
        pipeline,
        isUnfilledText: true,
        isScopeUnknown: isPartlyUnknown(written.scope),
        at: { ...at, pipeline, isUnfilledText: true },
      };
    }
    const { repoPath, fileDir } = parent;
    const found = await resolveChildPipeline({
      pipelineRef: reference,
      pipelineYaml: text,
      cwd: stepFolder.cwd,
      isCwdUnknown: stepFolder.isCwdUnknown || runScope === 'global',
      ...(repoPath !== undefined && { repoPath }),
      ...(fileDir !== undefined && { pipelineFileDir: fileDir }),
      getProjectPipelinesDirCandidates,
      getStoredPipelinePath: options.ports()?.storedPipelinePath,
      bundledPipelinesDir: daemonBundledPipelinesDir(),
      resolvePipelineResource: (id, _parent, file) => {
        const stored = file === undefined ? ownWorkflow(id) : null;
        return Promise.resolve(
          stored
            ? {
                pipeline: stored.content,
                pipelineId: stored.info.id,
                preferenceLocator: {
                  type: 'stored',
                  source: 'user',
                  value: stored.info.id,
                },
              }
            : undefined,
        );
      },
    });
    const pipeline = { ...found.pipeline };
    return {
      pipeline,
      isTooLarge: isLargerThanAllowed(pipeline),
      ...(found.preferenceLocator && { locator: found.preferenceLocator }),
      at: {
        ...at,
        pipeline,
        ...(found.pipelineFileDir !== undefined && {
          fileDir: found.pipelineFileDir,
        }),
      },
    };
  }

  async function knownChildrenRefusal(
    run: ParentRun,
    root: ParentWorkflow,
  ): Promise<WorkerPipelineWithoutAppRefusalDetails | undefined> {
    const seen = new Set<string>();
    let parents: readonly ParentWorkflow[] = [root];
    for (let depth = 1; depth < MAX_NESTED_STEP_DEPTH; depth += 1) {
      const below: ParentWorkflow[] = [];
      for (const parent of parents)
        for (const call of childSteps(parent.pipeline)) {
          if (seen.size >= KNOWN_CHILDREN_MAX) return undefined;
          let refusal = call.elsewhere ? OTHER_PLACE : undefined;
          try {
            const child = refusal
              ? undefined
              : await findChild(run, parent, call);
            if (child) {
              const { cwd, isCwdUnknown, repoPath, fileDir } = child.at;
              const key = JSON.stringify([
                child.locator ?? child.pipeline,
                child.isScopeUnknown,
                child.isTooLarge,
                child.isUnfilledText,
                cwd,
                isCwdUnknown,
                repoPath,
                fileDir,
              ]);
              if (seen.has(key)) continue;
              seen.add(key);
              refusal = child.isTooLarge
                ? TOO_LARGE
                : await childRefusal(run, child, 'start');
              below.push(child.at);
            }
          } catch (error) {
            if (!(error instanceof ChildPipelineNotFoundError))
              refusal = unreadable(error);
            else if (
              run.owner.runScope === 'global' &&
              !STORED_ID.test(inputText(call.inputs.pipeline))
            )
              refusal = NOT_IN_FOLDER;
          }
          if (refusal)
            return {
              reason: refusal.reason,
              detail: refused(call.name, refusal).message,
            };
        }
      parents = below;
    }
    return undefined;
  }

  async function requireOwnChild(
    { identity }: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    { childExecutionId, pipelineId, place }: StartQuestion,
  ): Promise<Phase> {
    const { executionId, owner } = identity;
    const parentId = request.childExecutionId ?? executionId;
    if (place !== undefined) throw refused(pipelineId, OTHER_PLACE);
    if (
      request.executionId !== executionId ||
      request.owner !== owner ||
      childExecutionId === executionId ||
      childExecutionId === parentId ||
      (parentId !== executionId && !admitted(executionId, parentId))
    )
      throw refused(pipelineId, FOREIGN);
    const saved = await loadExecutionState(childExecutionId, executionsDir);
    if (!saved) return 'start';
    if (
      saved.parent_execution_id !== parentId ||
      saved.execution_context !== owner
    )
      throw refused(pipelineId, FOREIGN);
    return 'retained';
  }

  async function start(
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    question: StartQuestion,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement> {
    const { identity, launch, outsideApp } = run;
    const { childExecutionId, pipelineId, document, locator } = question;
    const phase = await requireOwnChild(run, request, question);
    const pipeline = parsed(document);
    const { cwd, bundledActionsDir } = launch;
    const ports = options.ports();
    if (
      !pipeline ||
      !ports ||
      cwd === undefined ||
      bundledActionsDir === undefined
    )
      throw new Error('The run can not be checked yet.');
    const parent: ParentRun = {
      owner: identity,
      place: placeOf({ ...launch, cwd, bundledActionsDir }),
      outsideApp: outsideApp === true,
    };
    const { workspaceId } = identity;
    const variables: { env?: Record<string, string> } = {};
    for (let retry = false; ; retry = true) {
      const finish = await readPipelineAccess(
        options.guardAccess,
        signal,
        async () => {
          if (workspaceId !== null)
            await options.withinPairing(run, workspaceId);
          const refusal = await childRefusal(
            parent,
            { pipeline, ...(locator && { locator }) },
            phase,
          );
          if (refusal) throw refused(pipelineId, refusal);
          const env = await ports.pipelineEnvironment(
            workspaceId ?? undefined,
            signal,
          );
          if (env === null) throw refused(pipelineId, NO_VARIABLES);
          variables.env = { ...env };
        },
        () => refused(pipelineId, UNCHECKED),
        retry,
      );
      if (finish()) break;
    }
    signal.throwIfAborted();
    const known = children.get(identity.executionId) ?? new Set<string>();
    known.add(childExecutionId);
    children.set(identity.executionId, known);
    return answered({ ask: 'start', env: variables.env ?? {} });
  }

  function resolveOwn({
    reference,
    file,
  }: Extract<
    WorkerPipelineChildWorkflowQuestion,
    { ask: 'resolve' }
  >): PipelineHostSettlement {
    const stored = file === undefined ? ownWorkflow(reference) : null;
    if (!stored) return answered({ ask: 'resolve', child: null });
    const document = JSON.stringify(stored.content);
    if (document.length > WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX)
      throw refused(reference, TOO_LARGE);
    const { id } = stored.info;
    return answered({
      ask: 'resolve',
      child: {
        document,
        pipelineId: id,
        locator: { type: 'stored', source: 'user', value: id },
      },
    });
  }

  function admitted(runId: string, childId: string): boolean {
    return children.get(runId)?.has(childId) === true;
  }

  return {
    async startRefusal(owner, launch, outsideApp) {
      const { initiator, secretEnv, pipeline } = launch;
      if (
        !outsideApp ||
        !options.ports() ||
        Object.keys(secretEnv).length > 0 ||
        (owner.workspaceId === null) !== (owner.worktreeId === null) ||
        (isRecord(initiator) && initiator.pairedDeviceId !== undefined)
      )
        return 'steps';
      const place = placeOf(launch);
      return knownChildrenRefusal(
        { owner, place, outsideApp },
        {
          pipeline,
          cwd:
            owner.runScope === 'global'
              ? getGlobalExecutionWorkspaceDir(executionsDir, owner.executionId)
              : place.cwd,
          isCwdUnknown: false,
          ...(place.repoPath !== undefined && { repoPath: place.repoPath }),
          ...(launch.pipelineFileDir !== undefined && {
            fileDir: launch.pipelineFileDir,
          }),
        },
      );
    },
    async answer(run, request, question, signal) {
      try {
        switch (question.ask) {
          case 'parent':
            return answered({ ask: question.ask, resource: null });
          case 'resolve':
            return resolveOwn(question);
          case 'start':
            return await start(run, request, question, signal);
          case 'target':
            throw refused(question.reference, OTHER_PLACE);
          case 'worktree':
            throw refused(question.worktreeId, OTHER_PLACE);
        }
      } catch (error) {
        if (signal.aborted) throw error;
        return {
          kind: 'owner',
          settlement: {
            result: {
              status: 'failure',
              failureReason: null,
              message:
                error instanceof Refusal
                  ? error.message
                  : "The background service couldn't check this child workflow, so it didn't start. Run the workflow again.",
              outputs: {},
            },
          },
        };
      }
    },
    admitted,
    endRun: (runId) => {
      children.delete(runId);
    },
  };
}
