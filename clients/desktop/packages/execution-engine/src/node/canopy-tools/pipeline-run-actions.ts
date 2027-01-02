import type { AgentActionBrand } from '@canopy/agent-actions/brand';
import { createPipelineExecutionsActionFamily } from '@canopy/agent-actions/families/pipeline-executions/index';
import {
  createAgentActionSurface,
  type AgentActionSurface,
} from '@canopy/agent-actions/surface/engine';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  PIPELINE_EXECUTION_GRANTS,
  type CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod/v4';
import {
  executionArtifactPath,
  readExecutionArtifact,
} from '../pipelines/execution-artifacts';
import {
  normalizeExecutionInitiator,
  parseExecutionStateText,
} from '../pipelines/executor/execution-state';
import type { CanopyToolTextResult } from './executor-ports';
import {
  getPipelineRun,
  listPipelineRuns,
  type PipelineRunScope,
  type PipelineRunSource,
} from './pipeline-runs';
import type { CanopyToolCallerHost } from './session-operations';

type PipelineRunOperations = Pick<
  CanopyDispatcher<typeof CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS>,
  'query'
>;

const LIST_ACTION = 'pipeline.execution_list';
const GET_ACTION = 'pipeline.execution_get';

const PIPELINE_RUN_READ_ACTIONS: readonly string[] = [
  'pipeline.execution_list_for_worktree',
  LIST_ACTION,
  GET_ACTION,
];

const optionalText = z.string().optional().catch(undefined);
const optionalFlag = z.boolean().optional().catch(undefined);

const summarySchema = z.object({
  id: z.string(),
  pipeline_id: z.string(),
  pipeline_name: z.string(),
  status: z.enum([
    'pending',
    'running',
    'paused',
    'success',
    'failure',
    'cancelled',
  ]),
  started_at: z.string(),
  completed_at: optionalText,
  project_id: z.string().optional(),
  worktree_id: z.string().optional(),
  event_name: optionalText,
  has_report: optionalFlag,
  has_plan: optionalFlag,
  plan_modified: optionalFlag,
  initiator: z.unknown().transform(normalizeExecutionInitiator),
});

function operationPipelineRunSource(
  operations: PipelineRunOperations,
  host: CanopyToolCallerHost,
  executionsDir: string,
  signal: AbortSignal | undefined,
): PipelineRunSource {
  const options = {
    caller: {
      principalId: 'agent-pipeline-run-reads',
      clientInstanceId: host.clientInstanceId,
      authorityId: host.authorityId,
      interfaceKind: 'mcp' as const,
      grants: [PIPELINE_EXECUTION_GRANTS.read],
    },
    ...(signal && { signal }),
  };
  return {
    list: async () => {
      const { executions } = await operations.query(
        'core.pipeline.execution.list',
        {},
        options,
      );
      return executions.flatMap((execution) => {
        const summary = summarySchema.safeParse(execution);
        return summary.success ? [summary.data] : [];
      });
    },
    load: async (executionId) => {
      try {
        const { execution } = await operations.query(
          'core.pipeline.execution.get',
          { executionId },
          options,
        );
        return (
          execution &&
          parseExecutionStateText(
            JSON.stringify(execution),
            executionId,
            executionsDir,
          )
        );
      } catch (error) {
        if (
          error instanceof CanopyOperationError &&
          error.payload.kind === 'invalid_argument'
        )
          return null;
        throw error;
      }
    },
    readArtifact: async (state, kind) => {
      if (kind === 'plan')
        return readExecutionArtifact(state, { kind }, executionsDir);
      const filePath = executionArtifactPath(state, { kind }, executionsDir);
      if (filePath === null) return null;
      try {
        const { content } = await operations.query(
          'core.pipeline.execution.report.read',
          {
            executionId: state.id,
            kind: state.report_outputs?.report_file ? 'text' : 'json',
          },
          options,
        );
        return { filePath, content };
      } catch (error) {
        if (
          error instanceof CanopyOperationError &&
          error.payload.code === 'core.pipeline.reportNotFound'
        )
          return null;
        throw error;
      }
    },
  };
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};
}

export type PipelineRunReadElsewhere =
  | 'other_action'
  | 'cloud_runs'
  | 'run_not_here';

export interface PipelineRunReadCall {
  readonly scope: PipelineRunScope;
  readonly toolUseId: string;
  readonly signal: AbortSignal;
}

export interface PipelineRunReadTools {
  dispatch(
    rawArgs: unknown,
    call: PipelineRunReadCall,
  ): Promise<
    | { readonly result: CanopyToolTextResult }
    | { readonly elsewhere: PipelineRunReadElsewhere }
  >;
  search(
    rawArgs: unknown,
    call: PipelineRunReadCall,
  ): Promise<CanopyToolTextResult>;
}

interface RunReads {
  readonly scope: PipelineRunScope;
  readonly source: PipelineRunSource;
}

export function createPipelineRunReadTools(options: {
  readonly brand: AgentActionBrand;
  readonly operations: PipelineRunOperations;
  readonly host: CanopyToolCallerHost;
  readonly executionsDir: string;
  readonly reportUnexpectedError: (error: unknown) => void;
}): PipelineRunReadTools {
  const notServed = (): Promise<never> =>
    Promise.reject(new Error('Only run reads are served here.'));
  let surface: AgentActionSurface<RunReads> | undefined;
  const surfaceOf = (): AgentActionSurface<RunReads> =>
    (surface ??= createAgentActionSurface<RunReads>({
      brand: options.brand,
      capabilities: {
        executionScope: 'worktree',
        actionTypes: PIPELINE_RUN_READ_ACTIONS,
        chatCreatePlacements: [],
        watcherTriggers: [],
        watcherTargetScope: 'current_workspace',
        split: { forked: false, branched: false },
        hiddenInstructions: false,
        limits: false,
      },
      families: [
        createPipelineExecutionsActionFamily<RunReads>({
          port: {
            list: (action, { host }) =>
              listPipelineRuns(
                action,
                host.scope,
                host.source,
                options.reportUnexpectedError,
              ),
            get: (action, { host }) =>
              getPipelineRun(action, host.scope, host.source),
            cancel: notServed,
            resume: notServed,
            retry: notServed,
            retryMatrixJob: notServed,
            cancelMatrixVariant: notServed,
            chain: notServed,
          },
        }),
      ],
    }));
  const sourceFor = (signal: AbortSignal): PipelineRunSource =>
    operationPipelineRunSource(
      options.operations,
      options.host,
      options.executionsDir,
      signal,
    );
  const execute = (
    key: 'dispatch_action' | 'search_actions',
    rawArgs: unknown,
    { scope, toolUseId, signal }: PipelineRunReadCall,
    source: PipelineRunSource,
  ): Promise<CanopyToolTextResult> =>
    surfaceOf().execute(key, rawArgs, {
      host: { scope, source },
      toolUseId,
      signal,
      reportUnexpectedError: options.reportUnexpectedError,
    });
  return {
    search: (rawArgs, call) =>
      execute('search_actions', rawArgs, call, sourceFor(call.signal)),
    dispatch: async (rawArgs, call) => {
      const { type, runOn, executionId } = record(record(rawArgs).action);
      const source = sourceFor(call.signal);
      if (type === GET_ACTION && typeof executionId === 'string') {
        const found = source.load(executionId);
        const absent = await found.then(
          (state) => state === null,
          () => false,
        );
        return absent
          ? { elsewhere: 'run_not_here' }
          : {
              result: await execute('dispatch_action', rawArgs, call, {
                ...source,
                load: () => found,
              }),
            };
      }
      if (typeof type === 'string' && !PIPELINE_RUN_READ_ACTIONS.includes(type))
        return { elsewhere: 'other_action' };
      if (type === LIST_ACTION && runOn === 'cloud')
        return { elsewhere: 'cloud_runs' };
      return {
        result: await execute('dispatch_action', rawArgs, call, source),
      };
    },
  };
}
