import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import type { CloudWorktreeCombineAnswer } from '@/lib/cloud/cloud-worktree-combine';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { refuse, WEB_CORE_KEY_REUSED_MESSAGE } from '@/lib/web-core/operations';
import { cancelWebCoreOperation } from '@/lib/web-core/operation-get';
import {
  combineWebCoreWorktree,
  readWebCoreCombineOperation,
  retryWebCoreCombine,
  type WebCoreCombineDeps,
  type WebCoreCombineJournal,
} from '@/lib/web-core/workspace-combine';
import { webCoreDerivedId } from '@/lib/web-core/workspace-lifecycle';
import {
  cloudWorktreeSummary,
  outcome as toOutcome,
  webCoreTestSession,
  type Outcome,
} from './outcome';

jest.mock('server-only', () => ({}));
// The provisioning refusal's class loads the cloud services.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/auth', () => ({}));

const combineDefinition =
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[
    'core.workspace.composition.combine'
  ];
const cancelDefinition = CORE_INSTRUCTION_DEFINITIONS['core.operation.cancel'];
const PLAIN = webCoreTestSession(7);
const SESSION: WebCoreSession = {
  ...PLAIN,
  request: new Request('https://example.com', {
    headers: { [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE },
  }),
};
const WORKTREE = '10000000-0000-4000-8000-000000000001';
const SOURCE = '20000000-0000-4000-8000-000000000002';
const ADDED = '30000000-0000-4000-8000-000000000003';
const DESTINATION = '40000000-0000-4000-8000-000000000004';
const KEY = 'key-1';
const OPERATION = webCoreDerivedId(
  SESSION.principalId,
  'core.workspace.composition.combine',
  KEY,
  'operation',
);
const AT = new Date(Date.UTC(2026, 10, 4, 12));
const PARAMS = {
  worktreeId: WORKTREE,
  addWorkspaceIds: [ADDED.toUpperCase()],
  expectedRevision: 5,
  moveChats: true,
  _meta: { idempotencyKey: KEY },
};

function answer(
  status: CloudWorktreeCombineAnswer['operation']['status'],
  overrides: Partial<CloudWorktreeCombineAnswer['operation']> = {},
): CloudWorktreeCombineAnswer {
  return {
    operation: {
      id: OPERATION,
      status,
      phase: 'claimed',
      revision: 2,
      destination:
        status === 'committed' || status === 'completed'
          ? { projectId: DESTINATION, worktreeId: WORKTREE, created: true }
          : null,
      failure: null,
      ...overrides,
    },
    worktree: null,
  };
}

function journal(
  overrides: Partial<WebCoreCombineJournal> = {},
): WebCoreCombineJournal {
  return {
    operationId: OPERATION,
    worktreeId: WORKTREE,
    sourceWorkspaceId: SOURCE,
    expectedRevision: 2,
    status: 'pending',
    revision: 2,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

/** Cloud services that record their calls; `fail` makes the service refuse. */
function fake(
  options: {
    readonly saved?: WebCoreCombineJournal | null;
    readonly answer?: CloudWorktreeCombineAnswer;
    readonly fail?: unknown;
  } = {},
): { readonly calls: unknown[][]; readonly deps: WebCoreCombineDeps } {
  const calls: unknown[][] = [];
  const service =
    (method: string) =>
    (...args: unknown[]): Promise<CloudWorktreeCombineAnswer> => {
      calls.push([method, ...args]);
      return options.fail === undefined
        ? Promise.resolve(options.answer ?? answer('pending'))
        : Promise.reject(options.fail);
    };
  return {
    calls,
    deps: {
      readWorktree: (userId, worktreeId) => {
        calls.push(['readWorktree', userId, worktreeId]);
        return Promise.resolve(
          userId === SESSION.user.id && worktreeId === WORKTREE
            ? {
                summary: cloudWorktreeSummary({
                  externalId: WORKTREE,
                  workspaceId: SOURCE,
                  revision: 5,
                  lifecycleRevision: 2,
                }),
                updatedAt: AT,
              }
            : null,
        );
      },
      findCombine: (userId, operationId) =>
        Promise.resolve(
          userId === SESSION.user.id && operationId === OPERATION
            ? (options.saved ?? null)
            : null,
        ),
      service: () =>
        Promise.resolve({
          start: service('start'),
          read: service('read'),
          cancel: service('cancel'),
          retry: service('retry'),
        }),
      withIdempotency: (_session, operation, key, _params, run) => {
        calls.push(['withIdempotency', operation.name, key]);
        return run();
      },
    },
  };
}

async function combine(
  deps: WebCoreCombineDeps,
  params: Record<string, unknown> = PARAMS,
  session: WebCoreSession = SESSION,
): Promise<Outcome<unknown>> {
  const parsed = combineDefinition.params.parse(params);
  const answered = await toOutcome(
    combineWebCoreWorktree(session, parsed, deps),
  );
  if (answered.ok) combineDefinition.result.parse(answered.result);
  else combineDefinition.error.parse(answered.error);
  return answered;
}

describe('core.workspace.composition.combine (worktree form)', () => {
  it('starts the cloud combine under a derived id, at both revisions it checked', async () => {
    const { calls, deps } = fake();

    expect(await combine(deps)).toEqual({
      ok: true,
      result: {
        workspaceId: SOURCE,
        worktreeId: WORKTREE,
        movedResources: [],
        operation: { operationId: OPERATION, state: 'running' },
        warnings: [],
      },
    });
    expect(calls).toEqual([
      ['readWorktree', SESSION.user.id, WORKTREE],
      [
        'start',
        SESSION.user.id,
        WORKTREE,
        {
          operationId: OPERATION,
          expectedRevision: 2,
          // The aggregate revision, checked again under the claim lock.
          expectedWorktreeRevision: 5,
          selectedWorkspaceIds: [ADDED],
        },
      ],
    ]);
  });

  it('answers the destination once the move committed', async () => {
    const { deps } = fake({ answer: answer('committed') });

    expect(await combine(deps)).toMatchObject({
      ok: true,
      result: {
        workspaceId: DESTINATION,
        movedResources: [{ kind: 'worktree', id: WORKTREE }],
        operation: { state: 'running' },
      },
    });
  });

  it('resumes a same-key retry at the revision its journal froze, without rereading the worktree', async () => {
    const { calls, deps } = fake({
      saved: journal({ expectedRevision: 2 }),
      answer: answer('blocked'),
    });

    expect(
      await combine(deps, { ...PARAMS, expectedRevision: 9 }),
    ).toMatchObject({ ok: true, result: { operation: { state: 'waiting' } } });
    expect(calls).toEqual([
      [
        'start',
        SESSION.user.id,
        WORKTREE,
        {
          operationId: OPERATION,
          expectedRevision: 2,
          selectedWorkspaceIds: [ADDED],
        },
      ],
    ]);
  });

  it('refuses a same-key retry for another worktree as key reuse', async () => {
    const { calls, deps } = fake({
      saved: journal({ worktreeId: SOURCE }),
    });

    expect(await combine(deps)).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.workspace.idempotencyKeyReused' },
    });
    expect(calls).toEqual([]);
  });

  it.each([
    [
      'the option form',
      { optionId: 'option-1', expectedRevision: 1, moveChats: true },
      {
        kind: 'capability_unavailable',
        details: { unsupported: ['optionId'] },
      },
    ],
    [
      'moveChats false',
      { ...PARAMS, moveChats: false },
      {
        kind: 'capability_unavailable',
        details: { unsupported: ['moveChats'] },
      },
    ],
    [
      'repeated projects',
      { ...PARAMS, addWorkspaceIds: [ADDED, ADDED.toUpperCase()] },
      { kind: 'invalid_argument' },
    ],
    [
      'a project id that is not a cloud id',
      { ...PARAMS, addWorkspaceIds: ['not-a-project'] },
      { kind: 'not_found', code: 'core.workspace.notFound' },
    ],
    [
      'another user’s worktree',
      { ...PARAMS, worktreeId: SOURCE },
      { kind: 'not_found', code: 'core.workspace.notFound' },
    ],
    [
      'a stale worktree revision',
      { ...PARAMS, expectedRevision: 4 },
      { kind: 'conflict', code: 'core.workspace.revisionConflict' },
    ],
  ])('refuses %s before any cloud write', async (_name, params, error) => {
    const { calls, deps } = fake();
    expect(
      await combine(deps, { ...params, _meta: { idempotencyKey: KEY } }),
    ).toMatchObject({ ok: false, error });
    expect(calls.filter(([method]) => method === 'start')).toEqual([]);
  });

  it('needs the same-origin wake proof, as the REST route does', async () => {
    const { calls, deps } = fake();

    expect(await combine(deps, PARAMS, PLAIN)).toMatchObject({
      ok: false,
      error: {
        kind: 'permission_denied',
        details: { reason: 'wake_proof_required' },
      },
    });
    expect(calls).toEqual([]);
  });

  it.each([
    [
      new CloudWorktreeError('cloud-worktree-changed'),
      { kind: 'conflict', code: 'core.workspace.revisionConflict' },
    ],
    [
      new CloudWorktreeError('cloud-worktree-idempotency-conflict'),
      { kind: 'conflict', code: 'core.workspace.idempotencyKeyReused' },
    ],
    [
      new CloudWorktreeError('cloud-worktree-combine-disabled'),
      {
        kind: 'capability_unavailable',
        details: { reason: 'combine_disabled' },
      },
    ],
    [
      new CloudWorktreeError('cloud-worktree-combine-busy'),
      {
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        details: {
          reason: 'cloud_refused',
          cloudCode: 'cloud-worktree-combine-busy',
        },
      },
    ],
    [
      new CloudNotFoundError('worktree not found'),
      { kind: 'not_found', code: 'core.workspace.notFound' },
    ],
  ])('answers the service refusal %p as a typed error', async (fail, error) => {
    const { deps } = fake({ fail });
    expect(await combine(deps)).toMatchObject({ ok: false, error });
  });

  // CAN-6093: the browser's Add repository reads a refusal as its route's
  // error, under the route's code, which the web core keeps as cloudCode.
  it.each([
    'cloud-worktree-changed',
    'cloud-worktree-idempotency-conflict',
    'cloud-worktree-combine-disabled',
    'cloud-worktree-request-invalid',
    'cloud-worktree-combine-busy',
  ] as const)('keeps the route code of %s', async (code) => {
    const { deps } = fake({ fail: new CloudWorktreeError(code) });
    expect(await combine(deps)).toMatchObject({
      ok: false,
      error: { details: { cloudCode: code } },
    });
  });

  it('keeps the route code of a Core tenancy still provisioning', async () => {
    const { CloudAccountProvisioningError } =
      await import('@/lib/cloud/cloud-service');
    const { deps } = fake({ fail: new CloudAccountProvisioningError() });
    expect(await combine(deps)).toMatchObject({
      ok: false,
      error: {
        kind: 'unavailable',
        details: { cloudCode: 'CLOUD_ACCOUNT_PROVISIONING' },
      },
    });
  });
});

describe('core.workspace.composition.retry', () => {
  const retryDefinition =
    CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[
      'core.workspace.composition.retry'
    ];
  const params = { operationId: OPERATION, _meta: { idempotencyKey: 'r-1' } };

  it('retries the caller’s combine once per key and answers it', async () => {
    const { calls, deps } = fake({ saved: journal() });
    const answered = await toOutcome(
      retryWebCoreCombine(SESSION, params, deps),
    );

    expect(answered).toMatchObject({
      ok: true,
      result: { worktreeId: WORKTREE, operation: { state: 'running' } },
    });
    if (answered.ok) retryDefinition.result.parse(answered.result);
    expect(calls).toEqual([
      ['withIdempotency', 'core.workspace.composition.retry', 'r-1'],
      ['retry', SESSION.user.id, WORKTREE, OPERATION],
    ]);
  });

  it('answers an operation that is not the caller’s combine as not found', async () => {
    const { calls, deps } = fake();
    expect(
      await toOutcome(retryWebCoreCombine(SESSION, params, deps)),
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.workspace.notFound' },
    });
    expect(calls.filter(([method]) => method === 'retry')).toEqual([]);
  });

  it('answers a key reused with other params as the catalog’s key reuse', async () => {
    const { calls, deps } = fake({ saved: journal() });
    const answered = await toOutcome(
      retryWebCoreCombine(SESSION, params, {
        ...deps,
        withIdempotency: () =>
          Promise.reject(
            refuse('invalid_argument', WEB_CORE_KEY_REUSED_MESSAGE),
          ),
      }),
    );

    expect(answered).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.workspace.idempotencyKeyReused' },
    });
    if (!answered.ok) retryDefinition.error.parse(answered.error);
    expect(calls).toEqual([]);
  });

  it('needs the wake proof', async () => {
    const { calls, deps } = fake({ saved: journal() });
    expect(
      await toOutcome(retryWebCoreCombine(PLAIN, params, deps)),
    ).toMatchObject({ ok: false, error: { kind: 'permission_denied' } });
    expect(calls).toEqual([]);
  });
});

describe('the combine operation record', () => {
  it('reads a combine waiting for the user as paused, with its sanitized failure', async () => {
    const { calls, deps } = fake({
      saved: journal({ status: 'blocked' }),
      answer: answer('blocked', {
        failure: {
          code: 'cloud-worktree-combine-repository-access',
          retryable: true,
        },
      }),
    });
    const record = await readWebCoreCombineOperation(SESSION, OPERATION, deps);

    expect(record).toMatchObject({
      operationId: OPERATION,
      kind: 'core.workspace.composition.combine',
      status: 'paused',
      revision: 3,
      scope: { workspaceId: SOURCE, worktreeId: WORKTREE },
      outcome: null,
      error: {
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        details: {
          reason: 'cloud_refused',
          cloudCode: 'cloud-worktree-combine-repository-access',
          retryable: true,
        },
        retry: { kind: 'after_refresh', resource: 'core.operation.get' },
      },
    });
    // The read advances the journal, as the REST read does.
    expect(calls).toEqual([['read', SESSION.user.id, WORKTREE, OPERATION]]);
  });

  it('carries the result once the combine completed', async () => {
    const { deps } = fake({
      saved: journal({ status: 'completed' }),
      answer: answer('completed'),
    });
    expect(
      await readWebCoreCombineOperation(SESSION, OPERATION, deps),
    ).toMatchObject({
      status: 'completed',
      completedAt: AT.toISOString(),
      outcome: { workspaceId: DESTINATION, worktreeId: WORKTREE },
    });
  });

  it('is null for an id that names no combine of the caller’s', async () => {
    const { calls, deps } = fake();
    expect(
      await readWebCoreCombineOperation(SESSION, OPERATION, deps),
    ).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('core.operation.cancel', () => {
  async function cancel(
    deps: WebCoreCombineDeps,
    options: {
      readonly session?: WebCoreSession;
      readonly expectedRevision?: number;
      readonly operationId?: string;
      readonly recorded?: string;
    } = {},
  ): Promise<Outcome<unknown>> {
    const answered = await toOutcome(
      cancelWebCoreOperation(
        options.session ?? SESSION,
        {
          operationId: options.operationId ?? OPERATION,
          reason: 'Changed my mind',
          ...(options.expectedRevision === undefined
            ? {}
            : { expectedRevision: options.expectedRevision }),
        },
        {
          combine: deps,
          // A combine never reaches the git operation reads.
          git: { resolveTarget: jest.fn(), read: jest.fn(), cancel: jest.fn() },
          readRecord: (_principal, operationId) =>
            Promise.resolve(
              options.recorded && operationId === 'recorded-op'
                ? {
                    operation: options.recorded,
                    key: 'key',
                    outcome: {},
                    createdAt: AT,
                    updatedAt: AT,
                  }
                : null,
            ),
          cancelRun: () => Promise.resolve(null),
        },
      ),
    );
    if (answered.ok) cancelDefinition.result.parse(answered.result);
    else cancelDefinition.error.parse(answered.error);
    return answered;
  }

  it('cancels the caller’s undecided combine and records the request', async () => {
    const { calls, deps } = fake({
      saved: journal(),
      answer: answer('cancelled'),
    });

    expect(await cancel(deps, { expectedRevision: 3 })).toMatchObject({
      ok: true,
      result: {
        outcome: 'cancelled',
        operation: {
          status: 'cancelled',
          cancellation: {
            requestedBy: SESSION.principalId,
            reason: 'Changed my mind',
          },
        },
      },
    });
    // The journal's own revision, one below the record's.
    expect(calls).toEqual([
      ['cancel', SESSION.user.id, WORKTREE, OPERATION, 2],
    ]);
  });

  it('answers a journal that moved before the cancel decided as a revision conflict', async () => {
    const { deps } = fake({
      saved: journal(),
      fail: new CloudWorktreeError('cloud-worktree-changed'),
    });
    expect(await cancel(deps, { expectedRevision: 3 })).toMatchObject({
      ok: false,
      error: {
        kind: 'conflict',
        code: 'core.operation.revisionConflict',
        details: { reason: 'REVISION_CONFLICT' },
        retry: { kind: 'after_refresh', resource: 'core.operation.get' },
      },
    });
  });

  it('answers requested while Core’s cleanup still runs', async () => {
    const { deps } = fake({ saved: journal(), answer: answer('cancelling') });
    expect(await cancel(deps)).toMatchObject({
      ok: true,
      result: { outcome: 'requested', operation: { status: 'running' } },
    });
  });

  it('only reads a finished combine, without the wake proof', async () => {
    const { calls, deps } = fake({
      saved: journal({ status: 'completed' }),
      answer: answer('completed'),
    });
    expect(await cancel(deps, { session: PLAIN })).toMatchObject({
      ok: true,
      result: {
        outcome: 'already-terminal',
        operation: { status: 'completed' },
      },
    });
    expect(calls).toEqual([['read', SESSION.user.id, WORKTREE, OPERATION]]);
  });

  it('refuses a committed combine, which can never be undone', async () => {
    const { deps } = fake({ saved: journal(), answer: answer('committed') });
    expect(await cancel(deps)).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.operation.invalidState',
      },
    });
  });

  it('refuses a stale expectedRevision before any cloud call', async () => {
    const { calls, deps } = fake({ saved: journal({ revision: 4 }) });
    expect(await cancel(deps, { expectedRevision: 3 })).toMatchObject({
      ok: false,
      error: {
        kind: 'conflict',
        code: 'core.operation.revisionConflict',
        details: { reason: 'REVISION_CONFLICT', currentRevision: 5 },
      },
    });
    expect(calls).toEqual([]);
  });

  it('needs the wake proof for an undecided combine', async () => {
    const { calls, deps } = fake({ saved: journal() });
    expect(await cancel(deps, { session: PLAIN })).toMatchObject({
      ok: false,
      error: { kind: 'permission_denied' },
    });
    expect(calls).toEqual([]);
  });

  it('answers the caller’s operation of another kind as capability_unavailable, not not_found', async () => {
    const { deps } = fake();
    expect(
      await cancel(deps, {
        operationId: 'recorded-op',
        recorded: 'core.worktree.create',
      }),
    ).toEqual({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        message: 'This core cannot cancel a core.worktree.create operation.',
        retry: { kind: 'never' },
      },
    });
  });

  it('answers an id that names nothing of the caller’s as not found', async () => {
    const { deps } = fake();
    expect(await cancel(deps, { operationId: 'unknown-op' })).toMatchObject({
      ok: false,
      error: {
        kind: 'not_found',
        code: 'core.operation.notFound',
        details: { reason: 'NOT_FOUND' },
      },
    });
  });
});
