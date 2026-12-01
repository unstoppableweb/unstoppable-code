// ---------------------------------------------------------------------------
// Web core cloud setup scripts (CAN-5708): `worker.script.execute`,
// `.execution.cancel`, `.execution.get` and `.execution.list` over a cloud
// repository worktree's setup commands, through the cloud services the REST
// setup routes call (REG-3022, REG-3113 #7611/#7629).
//
// A cloud worktree runs one script per setup command: the command frozen when
// it was created, for the project or for one repository, under the keys the
// Scripts panel lists (cloud-worktree-setup-scripts.ts). execute runs that
// stored command again, so its params must name it exactly; another command,
// shell, timeout, terminal, context or background priority is
// capability_unavailable naming it. The cloud keeps each command's latest run
// only, so get and list read that, under a run id derived from its start.
//
// A cloud run is asynchronous, but execute and cancel answer once it ended:
// each records what it did under its idempotency key, then waits for the run
// for up to 20 s after the call arrived, or until the request deadline
// (WAIT_MS keeps the margin under the client and Gateway timeouts). A run
// still going is deadline_exceeded, retried with the same key, which waits
// again and never starts a second run or sends a second stop. Every
// operation is behind the Cloud Git gate, as repository worktrees are.
// ---------------------------------------------------------------------------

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

/**
 * How long after it arrives a call waits for a run before asking for a
 * retry, with the one read still in flight (its Core probe times out at 5 s).
 * It bounds only that wait: the start before it can take longer, since a Run
 * on a sleeping sandbox first wakes it (up to 30 s, as the REST Run does). The
 * browser's invoker sets no deadline on these calls, so the 300 s Gateway
 * timeout is the outer bound.
 */
const WAIT_MS = 20_000;
const POLL_MS = 2_000;

/** The cloud reads and writes these operations use; injectable for tests. */
export interface WebCoreScriptDeps {
  /** The caller's worktree with its setup read back from Core; null when not theirs. */
  readonly readWorktree: (
    userId: number,
    worktreeId: string,
  ) => Promise<CloudWorktreeSummaryDto | null>;
  /**
   * The REST Run of the worktree's setup, or one repository's, as the run
   * `runKey` names: Core runs one command per key.
   */
  readonly runSetup: (
    userId: number,
    worktreeId: string,
    repositoryId: string | undefined,
    runKey: string,
  ) => Promise<unknown>;
  /**
   * The REST Stop of the run `runKey` names only; false when that run is no
   * longer the current one.
   */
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
  // Loaded lazily: the cloud services bring the persistence layer.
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

/** A cloud refusal as the catalog's typed error; anything else propagates. */
async function refusal(
  error: unknown,
  transient: Extract<
    CanopyRetryDirective['kind'],
    'same_request' | 'same_idempotency_key'
  >,
): Promise<WebCoreError> {
  // Loaded lazily, as the services that throw them are, and the persistence
  // ones only when the plain errors did not decide.
  const [{ CloudNotFoundError }, { CloudWorktreeError }] = await Promise.all([
    import('@/lib/cloud/cloud-errors'),
    import('@/lib/cloud/cloud-worktree-errors'),
  ]);
  if (error instanceof CloudNotFoundError) return notFound();
  // The REST Retry-After (a waking sandbox's 2 s), so the page holds as it does.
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
  // The REST 402: nothing changes until the user adds funds.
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

/** The caller's worktree the scope names, read through the REST read. */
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
  // Another project's worktree is not this scope's.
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

/**
 * A cloud run is never `lost` or `orphaned`: the cloud keeps its outcome, and
 * no restart leaves its process behind.
 */
type RunStatus = Exclude<WorkerScriptExecution['status'], 'lost' | 'orphaned'>;

/** The run's status, or null while the command has not run. */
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
      // Core reports a stopped run without an exit code (setupFromSandbox);
      // one that never started says why in startError.
      return setup.exitCode === null &&
        setup.timedOut !== true &&
        setup.startError === undefined
        ? 'cancelled'
        : 'failed';
  }
}

/** When the run started, or ended when it never started; null before either. */
function runTime(setup: CloudWorktreeSetupStatus): number | null {
  return setup.startedAtMs ?? setup.finishedAtMs ?? null;
}

/** Core's run key form: a UUID, versions 1 to 8. */
const CORE_RUN_KEY =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The run's id: Core's key for it, which is execute's executionId for a run
 * the web core started. A status the cloud recorded before it kept the key
 * gets one derived from the run's start.
 */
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

/** The output the cloud kept: the run's tail, or why it never started. */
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
  // A command queued but not started yet has no run to read.
  if (status === null || startedAtMs === null) return null;
  const output = outputOf(setup);
  return {
    execution: {
      executionId: executionIdOf(worktree, script),
      script: descriptorOf(script),
      // shortcut: the cloud does not record who started a run; every run reads as setup's own until it does.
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
    // The cloud keeps the tail, marked with a leading ellipsis, past its cap.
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

/** The run a call is bound to was replaced; its outcome is not kept. */
function runReplaced(): WebCoreError {
  return contextUnavailable('A later setup run replaced this one.', {
    reason: 'run_replaced',
  });
}

/**
 * Reads the script until `classify` says its run is done, up to the wait or
 * the request deadline; until then the retry with the same key waits again.
 * A run also reads blocked between Core's terminal status write and its
 * lease release (termination not yet confirmed), so a blocked setup is waited
 * on too; one still blocked when the wait ends answers why.
 */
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

/**
 * The keyed instructions' request metadata. Their schemas leave `_meta` to
 * the envelope, as the kernel does, while the dispatcher keeps it in a keyed
 * call's params, so `keyed` splits it off before the schema reads the rest.
 */
const KeyedMetaSchema = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});
type KeyedMeta = z.output<typeof KeyedMetaSchema>;

/**
 * What the first call recorded: the run current before it, so a retry can
 * tell its own run not started yet from a later one that replaced it.
 */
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
    // It becomes Core's key for the run, which Core takes only as a UUID.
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
  // The caller's executionId is Core's key for the run, so the run carries
  // that id in get, list and cancel, and Core never runs one key twice.
  const runKey = params.executionId;
  // The outcome is kept under the key, so a retry after it replays it.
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
      // Not started yet, refused, left uncertain, or admitted but not yet
      // acknowledged by Core (pending under this key): ask again under the
      // same key, which the cloud replays and Core never runs twice.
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
          // A start the cloud admitted under this key is this call's run even
          // when Core's answer is not in yet: wait for it, as a retry would.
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

/** What the stop recorded: the run it asked to stop, or null when none ran. */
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
      // The run to stop is recorded before the stop is sent, so a retry after
      // an uncertain stop can only ever reach that run.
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
          // Only a run Core has keyed can be stopped by name.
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
          // A run already stopping or ended needs no stop; only one whose
          // stop never landed is asked again, by its key alone.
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
              // The cloud refuses a stop for a run that already ended before
              // Core confirmed it, as after a stop whose answer was lost: once
              // the run reads stopping or ended, answer it as the stop would.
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
                // The cloud's answer for a stop Core has not confirmed yet:
                // the same request asks the recorded run again.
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

/** Repository worktrees, the only ones with setup, exist under Cloud Git. */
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
