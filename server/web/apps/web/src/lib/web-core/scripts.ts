import 'server-only';
import { createHash } from 'node:crypto';
import { z, type ZodType } from 'zod';
import {
  CanopyRequestMetadataSchema,
  WORKER_SCRIPT_INSTRUCTION_DEFINITIONS,
  WORKER_SCRIPT_QUERY_DEFINITIONS,
  type CanopyRetryDirective,
  type WorkerScriptDescriptor,
  type WorkerScriptExecuteParams,
  type WorkerScriptExecuteResult,
  type WorkerScriptExecution,
  type WorkerScriptExecutionCancelParams,
  type WorkerScriptExecutionCancelResult,
  type WorkerScriptExecutionGetParams,
  type WorkerScriptExecutionGetResult,
  type WorkerScriptExecutionListParams,
  type WorkerScriptExecutionListResult,
  type WorkerScriptScope,
} from '@canopy/protocol/canopy-core';
import type {
  CloudWorktreeSetupStatus,
  CloudWorktreeSummaryDto,
} from '@/lib/cloud/cloud-worktree-contracts';
import { SETUP_OUTPUT_MAX_LENGTH } from '@/lib/cloud/cloud-worktree-diagnostic';
import {
  cloudWorktreeSetupScripts,
  type CloudWorktreeSetupScript,
} from '@/lib/cloud/cloud-worktree-setup-scripts';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import type { withIdempotency } from '@/lib/web-core/idempotency';
import {
  defineWebCoreOperation,
  refuse,
  unservedScope,
  WebCoreError,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

const WAIT_MS = 20_000;
const POLL_MS = 2_000;

export interface WebCoreScriptDeps {
  readonly readWorktree: (
    userId: number,
    worktreeId: string,
  ) => Promise<CloudWorktreeSummaryDto | null>;
  readonly runSetup: (
    userId: number,
    worktreeId: string,
    repositoryId: string | undefined,
    runKey: string,
  ) => Promise<unknown>;
  readonly cancelSetup: (
    userId: number,
    worktreeId: string,
    repositoryId: string | undefined,
    runKey: string,
  ) => Promise<boolean>;
  readonly withIdempotency: typeof withIdempotency;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export const DEFAULT_DEPS: WebCoreScriptDeps = {
  readWorktree: async (userId, worktreeId) => {
    const [{ getCloudWorktree }, { CloudNotFoundError }] = await Promise.all([
      import('@/lib/cloud/cloud-worktrees'),
      import('@/lib/cloud/cloud-errors'),
    ]);
    try {
      return await getCloudWorktree(userId, worktreeId);
    } catch (error) {
      if (error instanceof CloudNotFoundError) return null;
      throw error;
    }
  },
  runSetup: async (userId, worktreeId, repositoryId, runKey) =>
    (await import('@/lib/cloud/cloud-worktrees')).runCloudWorktreeSetup(
      userId,
      worktreeId,
      repositoryId,
      runKey,
    ),
  cancelSetup: async (userId, worktreeId, repositoryId, runKey) => {
    const [{ cancelCloudWorktreeSetup }, { CloudSetupRunChangedError }] =
      await Promise.all([
        import('@/lib/cloud/cloud-worktrees'),
        import('@/lib/cloud/cloud-worktree-setup'),
      ]);
    try {
      await cancelCloudWorktreeSetup(userId, worktreeId, repositoryId, runKey);
      return true;
    } catch (error) {
      if (error instanceof CloudSetupRunChangedError) return false;
      throw error;
    }
  },
  withIdempotency: async (...args) =>
    (await import('@/lib/web-core/idempotency')).withIdempotency(...args),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

function notFound(): WebCoreError {
  return refuse('not_found', 'The worktree was not found.');
}

function unavailableHere(fields: readonly string[]): WebCoreError {
  return refuse(
    'capability_unavailable',
    "The cloud runs only a worktree's stored setup command.",
    {
      details: { unsupported: [...fields] },
      retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
    },
  );
}

function contextUnavailable(
  message: string,
  details: Readonly<Record<string, string>>,
  delayMs?: number,
): WebCoreError {
  return refuse('failed_precondition', message, {
    code: 'worker.script.contextUnavailable',
    details,
    retry: {
      kind: 'after_refresh',
      resource: 'worker.script',
      ...(delayMs === undefined ? {} : { delayMs }),
    },
  });
}

async function refusal(
  error: unknown,
  transient: Extract<
    CanopyRetryDirective['kind'],
    'same_request' | 'same_idempotency_key'
  >,
): Promise<WebCoreError> {
  const [{ CloudNotFoundError }, { CloudWorktreeError }] = await Promise.all([
    import('@/lib/cloud/cloud-errors'),
    import('@/lib/cloud/cloud-worktree-errors'),
  ]);
  if (error instanceof CloudNotFoundError) return notFound();
  if (error instanceof CloudWorktreeError)
    return contextUnavailable(
      error.message,
      { reason: 'cloud_refused', cloudCode: error.code },
      error.retryAfterSeconds === null
        ? undefined
        : error.retryAfterSeconds * 1000,
    );
  const [{ CloudBillingError, CloudOwnKeyLimitError }, { CoreApiError }] =
    await Promise.all([
      import('@/lib/cloud/cloud-billing'),
      import('@/lib/agentic-core/core-facade'),
    ]);
  if (error instanceof CloudBillingError)
    return contextUnavailable(error.message, {
      reason: 'insufficient_credits',
      cloudCode: error.code,
      ...(error instanceof CloudOwnKeyLimitError
        ? { resetsAt: error.resetsAt.toISOString() }
        : {}),
    });
  if (error instanceof CoreApiError)
    return refuse('unavailable', 'The cloud sandbox is unavailable.', {
      retry: { kind: transient },
    });
  throw error;
}

async function worktreeOf(
  deps: WebCoreScriptDeps,
  session: WebCoreSession,
  scope: Partial<WorkerScriptScope>,
  transient: 'same_request' | 'same_idempotency_key',
): Promise<CloudWorktreeSummaryDto> {
  const refused = unservedScope(
    session,
    scope,
    ['workspaceId', 'worktreeId'],
    ['workspaceId', 'worktreeId'],
  );
  if (refused !== null) throw refused;
  const { workspaceId, worktreeId } = scope;
  if (
    workspaceId === undefined ||
    worktreeId === undefined ||
    !isUuid(workspaceId) ||
    !isUuid(worktreeId)
  )
    throw notFound();
  let worktree: CloudWorktreeSummaryDto | null;
  try {
    worktree = await deps.readWorktree(
      session.user.id,
      canonicalizeUuid(worktreeId),
    );
  } catch (error) {
    throw await refusal(error, transient);
  }
  if (
    worktree === null ||
    worktree.workspaceId !== canonicalizeUuid(workspaceId)
  )
    throw notFound();
  return worktree;
}

function scriptOf(
  worktree: CloudWorktreeSummaryDto,
  scriptKey: string,
): CloudWorktreeSetupScript | undefined {
  return cloudWorktreeSetupScripts(worktree).find(
    (script) => script.scriptKey === scriptKey,
  );
}

const INSTRUCTIONS = WORKER_SCRIPT_INSTRUCTION_DEFINITIONS;
const EXECUTE = INSTRUCTIONS['worker.script.execute'];
const CANCEL = INSTRUCTIONS['worker.script.execution.cancel'];

type RunStatus = Exclude<WorkerScriptExecution['status'], 'lost' | 'orphaned'>;

function statusOf(setup: CloudWorktreeSetupStatus): RunStatus | null {
  switch (setup.status) {
    case 'pending':
    case 'blocked':
      return null;
    case 'running':
    case 'stopping':
      return 'running';
    case 'succeeded':
      return 'success';
    case 'failed':
      return setup.exitCode === null &&
        setup.timedOut !== true &&
        setup.startError === undefined
        ? 'cancelled'
        : 'failed';
  }
}

function runTime(setup: CloudWorktreeSetupStatus): number | null {
  return setup.startedAtMs ?? setup.finishedAtMs ?? null;
}

const CORE_RUN_KEY =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function executionIdOf(
  worktree: CloudWorktreeSummaryDto,
  script: CloudWorktreeSetupScript,
): string {
  if (script.setup.runKey !== undefined) return script.setup.runKey;
  return createHash('sha256')
    .update(
      JSON.stringify([
        'canopy.web-setup',
        worktree.externalId,
        script.scriptKey,
        runTime(script.setup),
      ]),
    )
    .digest('hex')
    .slice(0, 32);
}

function descriptorOf(
  script: CloudWorktreeSetupScript,
): WorkerScriptDescriptor {
  const { repository } = script;
  return {
    scriptKey: script.scriptKey,
    scriptName: 'setup',
    label: script.name,
    command: script.setup.command ?? '',
    lifecycle: 'setup',
    ...(repository === undefined
      ? { target: 'project' }
      : {
          target: 'workspace-repo',
          repoId: repository.externalId,
          repoName: repository.fullName,
        }),
  };
}

function outputOf(setup: CloudWorktreeSetupStatus): string {
  return setup.output ?? setup.startError ?? '';
}

function logOf(
  worktree: CloudWorktreeSummaryDto,
  script: CloudWorktreeSetupScript,
  tailLines = 0,
): WorkerScriptExecutionGetResult['run'] {
  const { setup } = script;
  const status = statusOf(setup);
  const startedAtMs = runTime(setup);
  if (status === null || startedAtMs === null) return null;
  const output = outputOf(setup);
  return {
    execution: {
      executionId: executionIdOf(worktree, script),
      script: descriptorOf(script),
      invocation: 'automatic-setup',
      status,
      startedAt: new Date(startedAtMs).toISOString(),
      completedAt:
        status === 'running' || setup.finishedAtMs == null
          ? null
          : new Date(setup.finishedAtMs).toISOString(),
      exitCode: setup.exitCode,
      timedOut: setup.timedOut === true,
      durationMs: setup.durationMs ?? 0,
    },
    lines:
      tailLines === 0 || output === ''
        ? []
        : output.split('\n').slice(-tailLines),
  };
}

function resultOf(
  executionId: string,
  setup: CloudWorktreeSetupStatus,
): WorkerScriptExecuteResult {
  const status = statusOf(setup);
  if (status === null || status === 'running')
    throw new Error('A result needs an ended run.');
  return {
    executionId,
    status,
    exitCode: setup.exitCode,
    timedOut: setup.timedOut === true,
    durationMs: setup.durationMs ?? 0,
    outputBytes: Buffer.byteLength(outputOf(setup)),
    outputTruncated: (setup.output?.length ?? 0) > SETUP_OUTPUT_MAX_LENGTH,
    recorded: true,
  };
}

function setupBlocked(): WebCoreError {
  return contextUnavailable(
    'Setup is blocked until its checkout is recovered.',
    {
      reason: 'setup_blocked',
    },
  );
}

function runReplaced(): WebCoreError {
  return contextUnavailable('A later setup run replaced this one.', {
    reason: 'run_replaced',
  });
}

async function settled(
  deps: WebCoreScriptDeps,
  session: WebCoreSession,
  scope: WorkerScriptScope,
  scriptKey: string,
  arrivedAt: number,
  deadlineAt: string | undefined,
  classify: (setup: CloudWorktreeSetupStatus) => Promise<'done' | 'wait'>,
): Promise<{
  readonly worktree: CloudWorktreeSummaryDto;
  readonly script: CloudWorktreeSetupScript;
}> {
  const until = Math.min(
    arrivedAt + WAIT_MS,
    deadlineAt === undefined ? Infinity : Date.parse(deadlineAt),
  );
  for (;;) {
    const worktree = await worktreeOf(
      deps,
      session,
      scope,
      'same_idempotency_key',
    );
    const script = scriptOf(worktree, scriptKey);
    if (script === undefined)
      throw contextUnavailable('The setup command is no longer listed.', {
        reason: 'setup_gone',
      });
    const blocked = script.setup.status === 'blocked';
    if (!blocked && (await classify(script.setup)) === 'done')
      return { worktree, script };
    if (deps.now() + POLL_MS > until)
      throw blocked
        ? setupBlocked()
        : refuse('deadline_exceeded', 'The setup is still running.', {
            retry: { kind: 'same_idempotency_key' },
          });
    await deps.sleep(POLL_MS);
  }
}

function ended(setup: CloudWorktreeSetupStatus): boolean {
  const status = statusOf(setup);
  return status !== null && status !== 'running';
}

const KeyedMetaSchema = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});
type KeyedMeta = z.output<typeof KeyedMetaSchema>;

const Started = z.strictObject({ previous: z.string().nullable() });

export async function executeWebCoreScript(
  deps: WebCoreScriptDeps,
  session: WebCoreSession,
  params: WorkerScriptExecuteParams,
  _meta: KeyedMeta,
): Promise<WorkerScriptExecuteResult> {
  const arrivedAt = deps.now();
  const { context, record } = params;
  const unserved = [
    ...(context.kind === 'project' || context.kind === 'workspace-repo'
      ? []
      : ['context']),
    ...(record === undefined ? ['record'] : []),
    ...(record !== undefined &&
    (record.script.lifecycle !== 'setup' ||
      record.script.scriptName !== 'setup')
      ? ['record.script']
      : []),
    ...(params.shell === undefined ? [] : ['shell']),
    ...(params.shellStartup === 'interactive' ? [] : ['shellStartup']),
    ...(params.timeoutMs === null ? [] : ['timeoutMs']),
    ...(params.priority === 'normal' ? [] : ['priority']),
    ...(params.terminal === undefined ? [] : ['terminal']),
    ...(CORE_RUN_KEY.test(params.executionId) ? [] : ['executionId']),
  ];
  if (unserved.length > 0) throw unavailableHere(unserved);
  const scriptKey =
    context.kind === 'workspace-repo'
      ? `workspace-repo:${context.repoId}:setup`
      : 'project:setup';
  if (record?.script.scriptKey !== scriptKey)
    throw refuse('invalid_argument', 'The record names another script.');
  if (
    _meta.deadlineAt !== undefined &&
    Date.parse(_meta.deadlineAt) <= deps.now()
  )
    throw refuse('deadline_exceeded', 'The request deadline passed.', {
      retry: { kind: 'same_idempotency_key' },
    });
  const key = _meta.idempotencyKey;
  const runKey = params.executionId;
  return deps.withIdempotency(
    session,
    { name: 'worker.script.execute', result: EXECUTE.result },
    key,
    params,
    async () => {
      const worktree = await worktreeOf(
        deps,
        session,
        params.scope,
        'same_idempotency_key',
      );
      const script = scriptOf(worktree, scriptKey);
      if (script === undefined)
        throw contextUnavailable('The worktree has no such setup command.', {
          reason: 'no_setup',
        });
      if (script.setup.command !== params.command)
        throw unavailableHere(['command']);
      const current = script.setup.runKey ?? null;
      const { previous } = await deps.withIdempotency(
        session,
        { name: 'worker.script.execute#start', result: Started },
        key,
        params,
        async () => ({ previous: current }),
      );
      if (current !== runKey && current !== previous) throw runReplaced();
      if (current !== runKey || script.setup.status === 'pending') {
        if (script.setup.status === 'blocked') throw setupBlocked();
        if (statusOf(script.setup) === 'running')
          throw refuse('conflict', 'The setup is already running.', {
            code: 'worker.script.executionInProgress',
            retry: { kind: 'after_refresh', resource: 'worker.script' },
          });
        try {
          await deps.runSetup(
            session.user.id,
            worktree.externalId,
            script.repository?.externalId,
            runKey,
          );
        } catch (error) {
          const after = await worktreeOf(
            deps,
            session,
            params.scope,
            'same_idempotency_key',
          );
          if (scriptOf(after, scriptKey)?.setup.runKey !== runKey)
            throw await refusal(error, 'same_idempotency_key');
        }
      }
      const { script: done } = await settled(
        deps,
        session,
        { workspaceId: worktree.workspaceId, worktreeId: worktree.externalId },
        scriptKey,
        arrivedAt,
        _meta.deadlineAt,
        async (setup) => {
          const seen = setup.runKey ?? null;
          if (seen === runKey) return ended(setup) ? 'done' : 'wait';
          if (seen === previous) return 'wait';
          throw runReplaced();
        },
      );
      return resultOf(params.executionId, done.setup);
    },
  );
}

const Stopped = z.strictObject({ runKey: z.string().nullable() });

export async function cancelWebCoreScript(
  deps: WebCoreScriptDeps,
  session: WebCoreSession,
  params: WorkerScriptExecutionCancelParams,
  _meta: KeyedMeta,
): Promise<WorkerScriptExecutionCancelResult> {
  const arrivedAt = deps.now();
  const key = _meta.idempotencyKey;
  return deps.withIdempotency(
    session,
    { name: 'worker.script.execution.cancel', result: CANCEL.result },
    key,
    params,
    async () => {
      const worktree = await worktreeOf(
        deps,
        session,
        params.scope,
        'same_idempotency_key',
      );
      const target = await deps.withIdempotency(
        session,
        { name: 'worker.script.execution.cancel#target', result: Stopped },
        key,
        params,
        async () => {
          const script = scriptOf(worktree, params.scriptKey);
          if (
            script === undefined ||
            statusOf(script.setup) !== 'running' ||
            (params.executionId !== undefined &&
              params.executionId !== executionIdOf(worktree, script))
          )
            return { runKey: null };
          const { runKey } = script.setup;
          if (
            runKey === undefined ||
            (script.setup.status !== 'stopping' &&
              script.setup.canCancel !== true)
          )
            throw contextUnavailable('This setup cannot be stopped yet.', {
              reason: 'not_cancelable',
            });
          return { runKey };
        },
      );
      if (target.runKey === null) return { stopped: [] };
      const runKey = target.runKey;
      const stop = await deps.withIdempotency(
        session,
        { name: 'worker.script.execution.cancel#stop', result: Stopped },
        key,
        params,
        async () => {
          const script = scriptOf(worktree, params.scriptKey);
          if (script === undefined || script.setup.runKey !== runKey)
            throw runReplaced();
          if (
            script.setup.status === 'running' &&
            script.setup.canCancel === true
          ) {
            let asked: boolean;
            try {
              asked = await deps.cancelSetup(
                session.user.id,
                worktree.externalId,
                script.repository?.externalId,
                runKey,
              );
            } catch (error) {
              const after = scriptOf(
                await worktreeOf(
                  deps,
                  session,
                  params.scope,
                  'same_idempotency_key',
                ),
                params.scriptKey,
              )?.setup;
              if (after?.runKey !== runKey)
                throw await refusal(error, 'same_idempotency_key');
              if (after.status !== 'stopping' && !ended(after)) {
                const { CloudWorktreeError } =
                  await import('@/lib/cloud/cloud-worktree-errors');
                if (
                  error instanceof CloudWorktreeError &&
                  error.code === 'cloud-worktree-provisioning-in-progress'
                )
                  throw refuse(
                    'unavailable',
                    'The stop is not confirmed yet.',
                    {
                      retry: { kind: 'same_idempotency_key' },
                    },
                  );
                throw await refusal(error, 'same_idempotency_key');
              }
              asked = true;
            }
            if (!asked) return { runKey: null };
          }
          return { runKey };
        },
      );
      if (stop.runKey === null) return { stopped: [] };
      const { worktree: last, script } = await settled(
        deps,
        session,
        params.scope,
        params.scriptKey,
        arrivedAt,
        _meta.deadlineAt,
        async (setup) => {
          if (setup.runKey !== stop.runKey) throw runReplaced();
          return ended(setup) ? 'done' : 'wait';
        },
      );
      return {
        stopped: [resultOf(executionIdOf(last, script), script.setup)],
      };
    },
  );
}

export async function getWebCoreScriptExecution(
  deps: WebCoreScriptDeps,
  session: WebCoreSession,
  params: WorkerScriptExecutionGetParams,
): Promise<WorkerScriptExecutionGetResult> {
  const worktree = await worktreeOf(
    deps,
    session,
    params.scope,
    'same_request',
  );
  const script = scriptOf(worktree, params.scriptKey);
  return {
    run:
      script === undefined ? null : logOf(worktree, script, params.tailLines),
  };
}

export async function listWebCoreScriptExecutions(
  deps: WebCoreScriptDeps,
  session: WebCoreSession,
  params: WorkerScriptExecutionListParams,
): Promise<WorkerScriptExecutionListResult> {
  const worktree = await worktreeOf(
    deps,
    session,
    params.scope,
    'same_request',
  );
  return {
    runs: cloudWorktreeSetupScripts(worktree).flatMap((script) => {
      const run = logOf(worktree, script, params.tailLines);
      return run === null ? [] : [run];
    }),
  };
}

function keyed<Params extends ZodType>(
  name: string,
  definition: { readonly params: Params },
  handler: (
    deps: WebCoreScriptDeps,
    session: WebCoreSession,
    params: z.output<Params>,
    meta: KeyedMeta,
  ) => Promise<unknown>,
): WebCoreDomainOperation['handle'] {
  return async ({ session, params }) => {
    const fields =
      typeof params === 'object' && params !== null
        ? Object.entries(params)
        : [];
    const meta = KeyedMetaSchema.safeParse(
      fields.find(([key]) => key === '_meta')?.[1],
    );
    const rest = definition.params.safeParse(
      Object.fromEntries(fields.filter(([key]) => key !== '_meta')),
    );
    if (!meta.success || !rest.success)
      throw new WebCoreError({
        kind: 'invalid_argument',
        message: `Invalid ${name} params.`,
        retry: { kind: 'never' },
      });
    return handler(DEFAULT_DEPS, session, rest.data, meta.data);
  };
}

function bind<Params, Result>(
  handler: (
    deps: WebCoreScriptDeps,
    session: WebCoreSession,
    params: Params,
  ) => Promise<Result>,
) {
  return ({
    session,
    params,
  }: {
    readonly session: WebCoreSession;
    readonly params: Params;
  }): Promise<Result> => handler(DEFAULT_DEPS, session, params);
}

const available = isCloudGitEnabled;

const QUERIES = WORKER_SCRIPT_QUERY_DEFINITIONS;

export const WEB_CORE_SCRIPT_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'worker.script.execute': {
    definition: INSTRUCTIONS['worker.script.execute'],
    handle: keyed(
      'worker.script.execute',
      INSTRUCTIONS['worker.script.execute'],
      executeWebCoreScript,
    ),
    available,
  },
  'worker.script.execution.cancel': {
    definition: INSTRUCTIONS['worker.script.execution.cancel'],
    handle: keyed(
      'worker.script.execution.cancel',
      INSTRUCTIONS['worker.script.execution.cancel'],
      cancelWebCoreScript,
    ),
    available,
  },
  'worker.script.execution.get': defineWebCoreOperation(
    'worker.script.execution.get',
    QUERIES['worker.script.execution.get'],
    bind(getWebCoreScriptExecution),
    available,
  ),
  'worker.script.execution.list': defineWebCoreOperation(
    'worker.script.execution.list',
    QUERIES['worker.script.execution.list'],
    bind(listWebCoreScriptExecutions),
    available,
  ),
};
