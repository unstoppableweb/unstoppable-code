import { worktreeIdForSavedReference } from '../../w5/worktree-storage-keys';
import {
  getTriggerInputDefs,
  getTriggerTypes,
  type Pipeline,
  type PipelineInputDef,
  type PipelineTriggerType,
} from '@canopy/pipeline-interop/document';
import { withInferredInputPickers } from '@canopy/pipeline-interop/input-pickers';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import { normalizePipelineScopes } from '@canopy/pipeline-interop/scope';
import {
  portablePipelineTriggerTypes,
  workflowProvenanceLogNamesPipeline,
  type WorkflowActor,
  type WorkflowChange,
  type WorkflowHistoryActor,
  type WorkflowHistoryChat,
  type WorkflowHistoryEntry,
  type WorkflowHistoryView,
  type WorkflowProvenanceChat,
  type WorkflowProvenanceEvent,
  type WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import { projectRemoteControlPipelineMetadata } from '@canopy/protocol/remote-control/shell';
import {
  CORE_PIPELINE_EXECUTION_INSTRUCTION_DEFINITIONS,
  CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
  PIPELINE_EXECUTION_GRANTS,
  type CorePipelineAdvisorGetResult,
  type CorePipelineAdvisorListParams,
  type CorePipelineAdvisorListResult,
  type CorePipelineExecutionGetParams,
  type CorePipelineExecutionGetResult,
  type CorePipelineExecutionListParams,
  type CorePipelineExecutionListResult,
  type CorePipelineExecutionLogReadParams,
  type CorePipelineExecutionLogReadResult,
  type CorePipelineExecutionQueuedListResult,
  type CorePipelineExecutionReportKind,
  type CorePipelineExecutionReportReadParams,
  type CorePipelineExecutionReportReadResult,
  type CorePipelineExecutionSetHiddenParams,
  type CorePipelineExecutionSetHiddenResult,
  type CorePipelineHistoryGetParams,
  type CorePipelineHistoryGetResult,
  type CorePipelineWorktreeExecutionGetParams,
  type CorePipelineWorktreeExecutionGetResult,
  type CorePipelineWorktreeExecutionListParams,
  type CorePipelineWorktreeExecutionListResult,
  type CorePipelineWorktreeGetParams,
  type CorePipelineWorktreeGetResult,
  type CorePipelineWorktreeListParams,
  type CorePipelineWorktreeListResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
} from '../../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '../../../runtime/types';
import { isValidId } from '../../identifiers';

/** Grants for the launching desktop's proven peer calling S4 pipeline execution ops. */
export const CORE_PIPELINE_EXECUTION_CALLER_GRANTS = [
  PIPELINE_EXECUTION_GRANTS.read,
  PIPELINE_EXECUTION_GRANTS.write,
] as const;

export function corePipelineExecutionNotFoundError(
  executionId?: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.pipeline.executionNotFound',
    message: executionId
      ? `Execution "${executionId}" not found`
      : 'Workflow execution not found.',
    retry: { kind: 'never' },
  });
}

export function corePipelineReportNotFoundError(
  kind: CorePipelineExecutionReportKind,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.pipeline.reportNotFound',
    message:
      kind === 'text'
        ? 'This execution does not have a text report'
        : 'This execution does not have a JSON report',
    retry: { kind: 'never' },
  });
}

export function corePipelineInvalidReportPathError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.pipeline.invalidReportPath',
    message: 'Invalid report file path',
    retry: { kind: 'never' },
  });
}

export function corePipelineInvalidLogPathError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.pipeline.invalidLogPath',
    message: 'Invalid log file path',
    retry: { kind: 'never' },
  });
}

export function corePipelineExecutionWriteRefusedError(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.pipeline.executionWriteRefused',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

/**
 * The store's owner fence refused a visibility write because another live
 * process owns the run. Nothing was written, so the request is settled: the
 * owning process (Electron main for a run it executes) writes it instead.
 */
export function corePipelineExecutionOwnedElsewhereError(
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.pipeline.executionOwnedElsewhere',
      message:
        "Couldn't update workflow visibility here because another process is running this workflow.",
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function corePipelineWorktreeNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.pipeline.worktreeNotFound',
    message: 'Worktree not found.',
    retry: { kind: 'never' },
  });
}

export function corePipelineWorktreeDefinitionNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.pipeline.definitionNotFound',
    message: 'Workflow not found.',
    retry: { kind: 'never' },
  });
}

export function corePipelineExecutionSourceUnavailableError(
  message = 'Pipeline execution service is unavailable.',
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.pipeline.sourceUnavailable',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

function pipelineExecutionServiceStopped(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      'This service is stopping and no longer serves pipeline executions.',
    retry: { kind: 'never' },
  });
}

function assertValidId(value: string, label: string): void {
  if (!isValidId(value))
    throw canopyInvalidArgumentError(`Invalid ${label}: ${String(value)}`);
}

/**
 * Host implementation port for S4 pipeline execution reads and light writes
 * (`core.pipeline.execution.*`, `core.pipeline.history.get`,
 * `core.pipeline.worktree.*`). Kept free of Electron and desktop-shared so
 * core-daemon can compose it directly over the shared data root.
 */
export interface CorePipelineExecutionReadHost {
  getAdvisor(
    params: CorePipelineExecutionGetParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineAdvisorGetResult>;
  listAdvisors(
    params: CorePipelineAdvisorListParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineAdvisorListResult>;
  getExecution(
    params: CorePipelineExecutionGetParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineExecutionGetResult>;
  listExecutions(
    params: CorePipelineExecutionListParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineExecutionListResult>;
  setExecutionHidden(
    params: CorePipelineExecutionSetHiddenParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineExecutionSetHiddenResult>;
  readReportFile(
    params: CorePipelineExecutionReportReadParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineExecutionReportReadResult>;
  readStepLog(
    params: CorePipelineExecutionLogReadParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineExecutionLogReadResult>;
  listQueuedExecutions(
    context: CanopyHandlerContext,
  ): Promise<CorePipelineExecutionQueuedListResult>;
  getHistory(
    params: CorePipelineHistoryGetParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineHistoryGetResult>;
  listWorktreeExecutions(
    params: CorePipelineWorktreeExecutionListParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineWorktreeExecutionListResult>;
  getWorktreeExecution(
    params: CorePipelineWorktreeExecutionGetParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineWorktreeExecutionGetResult>;
  listWorktreePipelines(
    params: CorePipelineWorktreeListParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineWorktreeListResult>;
  getWorktreePipeline(
    params: CorePipelineWorktreeGetParams,
    context: CanopyHandlerContext,
  ): Promise<CorePipelineWorktreeGetResult>;
}

export type CorePipelineExecutionReadHandlers = {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_PIPELINE_EXECUTION_INSTRUCTION_DEFINITIONS
  >;
  streams: Record<never, never>;
};

/**
 * Validates portable identifiers and dispatches each S4 operation to `host`.
 */
export function createCorePipelineExecutionReadHandlers(
  host: CorePipelineExecutionReadHost,
  options: { readonly isStopped?: () => boolean } = {},
): CorePipelineExecutionReadHandlers {
  const assertOpen = (): void => {
    if (options.isStopped?.()) throw pipelineExecutionServiceStopped();
  };
  return {
    queries: {
      'core.pipeline.execution.advisor.get': async (params, context) => {
        assertOpen();
        assertValidId(params.executionId, 'executionId');
        return host.getAdvisor(params, context);
      },
      'core.pipeline.execution.advisor.list': async (params, context) => {
        assertOpen();
        for (const id of params.executionIds ?? [])
          assertValidId(id, 'executionId');
        return host.listAdvisors(params, context);
      },
      'core.pipeline.execution.get': async (params, context) => {
        assertOpen();
        assertValidId(params.executionId, 'executionId');
        return host.getExecution(params, context);
      },
      'core.pipeline.execution.list': async (params, context) => {
        assertOpen();
        if (params.projectId !== undefined)
          assertValidId(params.projectId, 'projectId');
        if (params.worktreeId !== undefined)
          assertValidId(params.worktreeId, 'worktreeId');
        return host.listExecutions(params, context);
      },
      'core.pipeline.execution.report.read': async (params, context) => {
        assertOpen();
        assertValidId(params.executionId, 'executionId');
        return host.readReportFile(params, context);
      },
      'core.pipeline.execution.log.read': async (params, context) => {
        assertOpen();
        if (params.locator.kind === 'step') {
          assertValidId(params.locator.executionId, 'executionId');
        }
        return host.readStepLog(params, context);
      },
      'core.pipeline.execution.queued.list': async (_params, context) => {
        assertOpen();
        return host.listQueuedExecutions(context);
      },
      'core.pipeline.history.get': async (params, context) => {
        assertOpen();
        assertValidId(params.pipelineId, 'pipelineId');
        return host.getHistory(params, context);
      },
      'core.pipeline.worktree.execution.list': async (params, context) => {
        assertOpen();
        assertValidId(params.projectId, 'projectId');
        assertValidId(params.worktreeId, 'worktreeId');
        return host.listWorktreeExecutions(params, context);
      },
      'core.pipeline.worktree.execution.get': async (params, context) => {
        assertOpen();
        assertValidId(params.projectId, 'projectId');
        assertValidId(params.worktreeId, 'worktreeId');
        assertValidId(params.executionId, 'executionId');
        return host.getWorktreeExecution(params, context);
      },
      'core.pipeline.worktree.list': async (params, context) => {
        assertOpen();
        assertValidId(params.projectId, 'projectId');
        if (params.worktreeId !== undefined)
          assertValidId(params.worktreeId, 'worktreeId');
        return host.listWorktreePipelines(params, context);
      },
      'core.pipeline.worktree.get': async (params, context) => {
        assertOpen();
        assertValidId(params.projectId, 'projectId');
        if (params.worktreeId !== undefined)
          assertValidId(params.worktreeId, 'worktreeId');
        return host.getWorktreePipeline(params, context);
      },
    },
    instructions: {
      'core.pipeline.execution.setHidden': async (params, context) => {
        assertOpen();
        assertValidId(params.executionId, 'executionId');
        return host.setExecutionHidden(params, context);
      },
    },
    streams: {},
  };
}

/**
 * Runtime module for S4 pipeline execution reads and light writes
 * (`core.pipeline.executions`), composed into core-daemon's core plane.
 */
export function createCorePipelineExecutionReadModule(
  host: CorePipelineExecutionReadHost,
): RuntimeModule {
  let stopped = false;
  return defineRuntimeModule({
    name: 'core.pipeline.executions',
    plane: 'core',
    services: [
      {
        name: 'core.pipeline.executions',
        plane: 'core',
        // Stop before shared workspace reads shut down at phase 4.
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
      instructions: CORE_PIPELINE_EXECUTION_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: createCorePipelineExecutionReadHandlers(host, {
      isStopped: () => stopped,
    }),
  });
}

/** Parsed pipeline document and its trigger types for worktree read projection. */
export interface ParsedWorktreePipelineDocument {
  readonly content: Pipeline;
  readonly triggerTypes: readonly PipelineTriggerType[];
}

export function parseWorktreePipelineDocument(
  raw: string,
): ParsedWorktreePipelineDocument {
  const content = parsePipelineText(raw);
  return {
    content,
    triggerTypes: getTriggerTypes(content.on),
  };
}

export interface ProjectedWorktreePipelineMetadata {
  readonly hasRequiredInputs?: boolean;
  readonly triggerTypes?: readonly string[];
  readonly stepCount?: number;
  readonly scopes: readonly string[];
  readonly metadata: Readonly<Record<string, unknown>>;
}

function remoteControlInputDefs(
  pipeline: Pipeline,
  triggerType: 'dispatch' | 'plan_ready' | 'task_ready',
): Record<string, PipelineInputDef> | undefined {
  const defs = getTriggerInputDefs(pipeline.on, triggerType);
  return defs ? withInferredInputPickers(defs, pipeline) : undefined;
}

/**
 * Pure pipeline-document projection for `core.worktree.activityEntities.list`:
 * parses the YAML document once and returns portable trigger, input, step-count
 * and scope metadata for the activity entity payload.
 */
export function projectWorktreePipelineDocument(
  document: string,
): ProjectedWorktreePipelineMetadata {
  let definition: Pipeline | null = null;
  try {
    definition = parsePipelineText(document);
  } catch {
    definition = null;
  }
  if (!definition) {
    return { scopes: ['directory'], metadata: {} };
  }
  const triggerTypes = portablePipelineTriggerTypes(
    getTriggerTypes(definition.on),
  );
  const stepCount = Object.values(definition.jobs).reduce(
    (sum, job) => sum + job.steps.length,
    0,
  );
  const hasRequiredInputs = Object.values(
    getTriggerInputDefs(definition.on, 'dispatch') ?? {},
  ).some((input) => input.required === true && input.default === undefined);
  const taskReadyInputs = remoteControlInputDefs(definition, 'task_ready');
  const planReadyInputs = remoteControlInputDefs(definition, 'plan_ready');
  const metadata: Record<string, unknown> = {
    ...(taskReadyInputs && Object.keys(taskReadyInputs).length > 0
      ? projectRemoteControlPipelineMetadata({ taskReadyInputs })
      : {}),
    ...(planReadyInputs && Object.keys(planReadyInputs).length > 0
      ? projectRemoteControlPipelineMetadata({ planReadyInputs })
      : {}),
  };
  return {
    hasRequiredInputs,
    triggerTypes,
    stepCount,
    scopes: normalizePipelineScopes(definition.scope, 'Pipeline'),
    metadata,
  };
}

export interface WorkflowHistoryScheduleEntry {
  readonly scheduleId: string;
  readonly pipelineId?: string;
  readonly log: WorkflowProvenanceLog;
}

export interface WorkflowHistoryRemovedScheduleEntry {
  readonly scheduleId: string;
  readonly log: WorkflowProvenanceLog;
}

export interface WorkflowHistoryBotSummary {
  readonly name: string;
  readonly deleted: boolean;
}

export interface AssembleWorkflowHistoryDeps {
  readonly workflowLog: (
    pipelineId: string,
  ) => Promise<WorkflowProvenanceLog | undefined>;
  readonly scheduleProvenance: () => Promise<{
    readonly schedules: readonly WorkflowHistoryScheduleEntry[];
    readonly removed: readonly WorkflowHistoryRemovedScheduleEntry[];
  }>;
  readonly chatTitles: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<ReadonlyMap<string, string>>;
  readonly bots: () => Promise<ReadonlyMap<string, WorkflowHistoryBotSummary>>;
}

function concernsWorkflow(
  event: WorkflowProvenanceEvent,
  pipelineId: string,
  targetsNow: boolean,
): boolean {
  if (event.pipelineId === undefined && event.previousPipelineId === undefined)
    return targetsNow;
  return (
    event.pipelineId === pipelineId || event.previousPipelineId === pipelineId
  );
}

function scheduleChange(change: WorkflowChange): WorkflowChange {
  switch (change) {
    case 'created':
      return 'schedule_added';
    case 'edited':
    case 'renamed':
    case 'made_yours':
      return 'schedule_changed';
    case 'schedule_added':
    case 'schedule_changed':
    case 'schedule_switched_on':
    case 'schedule_switched_off':
    case 'schedule_removed':
      return change;
  }
}

function provenanceTimeOf(at: string): number {
  const time = Date.parse(at);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/**
 * Workflow history view projection used by the daemon's `core.pipeline.history.get`
 * op (CAN-7409 / CAN-3166 S4).
 */
export async function assembleWorkflowHistoryView(
  pipelineId: string,
  deps: AssembleWorkflowHistoryDeps,
): Promise<WorkflowHistoryView> {
  const workflowLog = await deps.workflowLog(pipelineId);
  const committed = await deps
    .scheduleProvenance()
    .catch(() => ({ schedules: [], removed: [] }));

  const sourced: Array<{
    readonly event: WorkflowProvenanceEvent;
    readonly schedule?: {
      readonly scheduleId: string;
      readonly removed: boolean;
    };
  }> = (workflowLog?.events ?? []).map((event) => ({ event }));
  let dropped = workflowLog?.dropped ?? 0;

  const addSchedule = (
    scheduleId: string,
    log: WorkflowProvenanceLog,
    removed: boolean,
    targetsNow: boolean,
  ): void => {
    if (!targetsNow && !workflowProvenanceLogNamesPipeline(log, pipelineId))
      return;
    dropped += log.dropped ?? 0;
    for (const event of log.events) {
      if (concernsWorkflow(event, pipelineId, targetsNow))
        sourced.push({ event, schedule: { scheduleId, removed } });
    }
  };
  for (const schedule of committed.schedules) {
    addSchedule(
      schedule.scheduleId,
      schedule.log,
      false,
      schedule.pipelineId === pipelineId,
    );
  }
  for (const entry of committed.removed) {
    addSchedule(entry.scheduleId, entry.log, true, false);
  }

  const ordered = sourced
    .map((item, index) => ({
      item,
      index,
      time: provenanceTimeOf(item.event.at),
    }))
    .sort((left, right) =>
      left.time === right.time
        ? right.index - left.index
        : right.time - left.time,
    )
    .map(({ item }) => item);

  const scopes = new Map<string, Promise<ReadonlyMap<string, string> | null>>();
  const chatJson = async (
    chat: WorkflowProvenanceChat,
  ): Promise<{ chat?: WorkflowHistoryChat }> => {
    const key = JSON.stringify([chat.projectId, chat.worktreeId]);
    let titles = scopes.get(key);
    if (!titles) {
      titles = deps
        .chatTitles({ projectId: chat.projectId, worktreeId: chat.worktreeId })
        .catch(() => null);
      scopes.set(key, titles);
    }
    const read = await titles;
    if (read === null) return {};
    return {
      chat: {
        projectId: chat.projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
        title: read.get(chat.chatId) ?? null,
      },
    };
  };

  let bots: Promise<ReadonlyMap<string, WorkflowHistoryBotSummary>> | undefined;
  const botOf = async (
    botId: string,
  ): Promise<WorkflowHistoryBotSummary | undefined> => {
    bots ??= deps
      .bots()
      .catch((): ReadonlyMap<string, WorkflowHistoryBotSummary> => new Map());
    return (await bots).get(botId);
  };

  const actorJson = async (
    actor: WorkflowActor,
  ): Promise<WorkflowHistoryActor> => {
    switch (actor.kind) {
      case 'person':
        return { kind: 'person' };
      case 'bot': {
        const bot = await botOf(actor.botId);
        return {
          kind: 'bot',
          botId: actor.botId,
          ...(bot ? { name: bot.name } : {}),
          ...(bot?.deleted ? { deleted: true } : {}),
          ...(await chatJson(actor.chat)),
        };
      }
      case 'agent':
        return { kind: 'agent', ...(await chatJson(actor.chat)) };
      case 'workflow_assistant':
        return { kind: 'workflow_assistant', ...(await chatJson(actor.chat)) };
      case 'web_mcp':
        return { kind: 'web_mcp' };
      case 'system':
        return { kind: 'system', reason: actor.reason };
    }
  };

  const entries: WorkflowHistoryEntry[] = await Promise.all(
    ordered.map(
      async ({ event, schedule }): Promise<WorkflowHistoryEntry> => ({
        change: schedule ? scheduleChange(event.change) : event.change,
        actor: await actorJson(event.actor),
        at: event.at,
        ...(schedule ? { schedule } : {}),
      }),
    ),
  );
  return { pipelineId, entries, dropped };
}

export type WorkflowProvenanceLogReader = (
  log: WorkflowProvenanceLog,
) => WorkflowProvenanceLog;

/**
 * Workflow and schedule logs keep each actor's chat address as it was
 * written; one written before UUID worktree IDs names its worktree by
 * name. Readers compare those addresses with the caller's and project
 * them to agents, so they read each one with its worktree ID resolved.
 * Use one reader per read: it resolves each saved address once.
 */
export function workflowProvenanceLogReader(): WorkflowProvenanceLogReader {
  const resolved = new Map<string, string>();
  const chatWithCurrentWorktreeId = (
    chat: WorkflowProvenanceChat,
  ): WorkflowProvenanceChat => {
    const key = JSON.stringify([chat.projectId, chat.worktreeId]);
    let worktreeId = resolved.get(key);
    if (worktreeId === undefined) {
      worktreeId = worktreeIdForSavedReference(chat.projectId, chat.worktreeId);
      resolved.set(key, worktreeId);
    }
    return worktreeId === chat.worktreeId ? chat : { ...chat, worktreeId };
  };
  const actorWithCurrentWorktreeId = (actor: WorkflowActor): WorkflowActor => {
    switch (actor.kind) {
      case 'bot':
      case 'agent':
      case 'workflow_assistant': {
        const chat = chatWithCurrentWorktreeId(actor.chat);
        return chat === actor.chat ? actor : { ...actor, chat };
      }
      case 'person':
      case 'web_mcp':
      case 'system':
        return actor;
    }
  };
  return (log) => ({
    ...log,
    events: log.events.map((event) => {
      const actor = actorWithCurrentWorktreeId(event.actor);
      return actor === event.actor ? event : { ...event, actor };
    }),
  });
}

/** One saved log as readers see it: each actor chat's worktree ID resolved. */
export function workflowProvenanceLogWithCurrentWorktreeIds(
  log: WorkflowProvenanceLog,
): WorkflowProvenanceLog {
  return workflowProvenanceLogReader()(log);
}
