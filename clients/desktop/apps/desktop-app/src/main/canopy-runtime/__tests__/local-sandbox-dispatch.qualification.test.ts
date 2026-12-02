import * as hostPlatform from '@canopy/core-platform/host-platform';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
  createCanopyDispatcher,
} from '@canopy/core-runtime';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations';
import { qualifyId } from '@canopy/protocol/authority-qualified-id';
import {
  CANOPY_INSTRUCTION_DEFINITIONS,
  CANOPY_QUERY_DEFINITIONS,
  CORE_LOCAL_SANDBOX_GRANTS,
  CORE_LOCAL_SANDBOX_INSTRUCTIONS,
  CORE_LOCAL_SANDBOX_QUERIES,
  type CanopyCallerDescriptor,
  type CoreLocalSandboxFingerprint,
  type LocalSandboxBackend,
} from '@canopy/protocol/canopy-core';
import {
  createCoreLocalSandboxAdapter,
  type DesktopLocalSandboxInstallation,
  type DesktopLocalSandboxService,
} from '../core-local-sandbox-adapter';
import { DESKTOP_QUERY_DEFINITIONS } from '../desktop-query-definitions';
import { DESKTOP_INSTRUCTION_DEFINITIONS } from '../desktop-instruction-definitions';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../desktop-runtime';

const read = CORE_LOCAL_SANDBOX_GRANTS.read;
const review = CORE_LOCAL_SANDBOX_GRANTS.review;
const caller: CanopyCallerDescriptor = {
  principalId: 'reviewer',
  clientInstanceId: 'test-client',
  authorityId: 'desktop',
  interfaceKind: 'test',
  grants: [read, review],
};
const environment = { id: 'env', revision: 5, worktreeIds: ['worktree'] };
const worktree = { worktreeId: 'worktree' };
const scope = { environmentId: environment.id };
const fingerprint = {
  kind: 'symlink',
  targetSha256: 'a'.repeat(64),
} satisfies CoreLocalSandboxFingerprint;
const unbound = { kind: 'unbound' } as const;
const notReady = {
  kind: 'sandbox_unavailable',
  reason: 'namespace_probe_failed',
} as const;
const never = { kind: 'never' } as const;

type ReadEnvironment =
  DesktopLocalSandboxService['queries']['core.localSandbox.environment.get'];
type ResolveReview =
  DesktopLocalSandboxService['instructions']['core.localSandbox.protectedFileReview.resolve'];
type ResolveGrant =
  DesktopLocalSandboxService['instructions']['core.localSandbox.grantRequest.resolve'];
type ReviewOutcome = Awaited<ReturnType<ResolveReview>>;
type GrantOutcome = Awaited<ReturnType<ResolveGrant>>;

let desktopRuntime: DesktopCanopyDispatcher | undefined;

afterEach(async () => {
  try {
    await desktopRuntime?.shutdown();
  } finally {
    desktopRuntime = undefined;
    jest.restoreAllMocks();
  }
});

function dispatchDesktop(
  localSandbox: DesktopLocalSandboxInstallation,
): DesktopCanopyDispatcher {
  jest.spyOn(hostPlatform, 'hostOperatingSystem').mockReturnValue('linux');
  desktopRuntime = createDesktopRuntime({ localSandbox });
  return desktopRuntime;
}

function dispatchAdapter(
  ...options: Parameters<typeof createCoreLocalSandboxAdapter>
): ReturnType<
  typeof createCanopyDispatcher<
    typeof CORE_LOCAL_SANDBOX_QUERIES,
    typeof CORE_LOCAL_SANDBOX_INSTRUCTIONS,
    Record<never, never>
  >
> {
  return createCanopyDispatcher({
    profile: 'core+worker',
    definitions: {
      queries: CORE_LOCAL_SANDBOX_QUERIES,
      instructions: CORE_LOCAL_SANDBOX_INSTRUCTIONS,
      streams: {},
    },
    handlers: { ...createCoreLocalSandboxAdapter(...options), streams: {} },
  });
}

function fixture(): {
  backend: LocalSandboxBackend;
  probe: LocalSandboxBackend['probe'];
  service: DesktopLocalSandboxService;
  readEnvironment: ReadEnvironment;
  resolveReview: ResolveReview;
  applyReview: (params: Parameters<ResolveReview>[0]) => Promise<ReviewOutcome>;
  resolveGrant: ResolveGrant;
} {
  const probe = jest.fn(() => Promise.resolve(notReady));
  const backend: LocalSandboxBackend = {
    platform: 'linux',
    probe,
    prepare: () => Promise.reject(new Error('Not a launch test')),
    launchPlan: () => {
      throw new Error('Not a launch test');
    },
    identify: () => Promise.resolve('gone'),
    cancel: () => Promise.resolve(),
    status: async (environmentId) => ({
      environmentId,
      revision: environment.revision,
      readiness: await probe(),
    }),
  };
  const environmentForWorktree = (
    worktreeId: string,
  ): typeof environment | undefined =>
    environment.worktreeIds.includes(worktreeId) ? environment : undefined;
  const readEnvironment = jest.fn<
    ReturnType<ReadEnvironment>,
    Parameters<ReadEnvironment>
  >(({ worktreeId }) => {
    const bound = environmentForWorktree(worktreeId);
    return bound ? { kind: 'bound', environment: bound } : unbound;
  });
  const reviewOutcomes = new KeyedOutcomes<ReviewOutcome>({
    reusedError: (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: never,
      }),
  });
  const applyReview = jest.fn(
    (params: Parameters<ResolveReview>[0]): Promise<ReviewOutcome> => {
      if (
        params.displayedFingerprint.kind !== fingerprint.kind ||
        params.displayedFingerprint.targetSha256 !== fingerprint.targetSha256
      ) {
        return Promise.resolve({ kind: 'stale', reviewId: params.reviewId });
      }
      return Promise.resolve({
        kind: 'applied',
        reviewId: params.reviewId,
        decision: params.decision,
      });
    },
  );
  const resolveReview = jest.fn<
    ReturnType<ResolveReview>,
    Parameters<ResolveReview>
  >((params, context) => {
    if (params.environmentId !== environment.id)
      throw canopyPermissionDeniedError();
    const { _meta: metadata, ...decisionParams } = params;
    void metadata;
    return reviewOutcomes.run(context, decisionParams, () =>
      applyReview(params),
    );
  });
  const resolveGrant = jest.fn<
    ReturnType<ResolveGrant>,
    Parameters<ResolveGrant>
  >((params) => {
    if (params.expectedRevision !== environment.revision) {
      throw new CanopyOperationError({
        kind: 'conflict',
        code: 'core.localSandbox.revisionConflict',
        message: 'Environment policy changed.',
        retry: {
          kind: 'after_refresh',
          resource: 'core.localSandbox.grantRequest',
        },
      });
    }
    return {
      requestId: params.requestId,
      decision: params.decision,
      revision: environment.revision + (params.decision === 'deny' ? 0 : 1),
    };
  });
  const service: DesktopLocalSandboxService = {
    queries: {
      'core.localSandbox.environment.get': readEnvironment,
      'core.localSandbox.binding.get': () => ({
        kind: 'bound',
        binding: { environmentId: environment.id, revision: 3 },
      }),
      'core.localSandbox.status.get': async ({ worktreeId }) => {
        const readiness = await backend.probe();
        const bound = environmentForWorktree(worktreeId);
        return {
          readiness,
          environment: bound
            ? {
                kind: 'bound',
                environmentId: bound.id,
                revision: bound.revision,
              }
            : unbound,
        };
      },
      'core.localSandbox.protectedFileReview.list': () => ({
        reviews: [
          { reviewId: 'review', relativePath: 'src/link', fingerprint },
        ],
      }),
      'core.localSandbox.grantRequest.list': () => ({
        revision: environment.revision,
        requests: [
          {
            requestId: 'host-request',
            target: { kind: 'host', hostname: 'example.com' },
          },
          {
            requestId: 'path-request',
            target: {
              kind: 'readOnlyPath',
              pathRef: 'path-1',
              displayLabel: 'Reference files',
            },
          },
        ],
      }),
    },
    instructions: {
      'core.localSandbox.protectedFileReview.resolve': resolveReview,
      'core.localSandbox.grantRequest.resolve': resolveGrant,
    },
  };
  return {
    backend,
    probe,
    service,
    readEnvironment,
    resolveReview,
    applyReview,
    resolveGrant,
  };
}

const reviewParams = {
  ...scope,
  reviewId: 'review',
  decision: 'approveVersion',
  displayedFingerprint: fingerprint,
  _meta: { idempotencyKey: 'review-key' },
} as const;

test('registers the five read queries and two human review instructions only in desktop', () => {
  expect(
    Object.keys(DESKTOP_QUERY_DEFINITIONS)
      .filter((name) => name.startsWith('core.localSandbox.'))
      .sort(),
  ).toEqual([
    'core.localSandbox.binding.get',
    'core.localSandbox.environment.get',
    'core.localSandbox.grantRequest.list',
    'core.localSandbox.protectedFileReview.list',
    'core.localSandbox.status.get',
  ]);
  expect(
    Object.keys(DESKTOP_INSTRUCTION_DEFINITIONS)
      .filter((name) => name.startsWith('core.localSandbox.'))
      .sort(),
  ).toEqual([
    'core.localSandbox.grantRequest.resolve',
    'core.localSandbox.protectedFileReview.resolve',
  ]);
  for (const name of Object.keys(CORE_LOCAL_SANDBOX_QUERIES)) {
    expect(DESKTOP_QUERY_DEFINITIONS).toHaveProperty([name, 'kind'], 'query');
    expect(DESKTOP_QUERY_DEFINITIONS).toHaveProperty(
      [name, 'requiredGrants'],
      [read],
    );
    expect(Object.hasOwn(CANOPY_QUERY_DEFINITIONS, name)).toBe(false);
  }
  for (const name of Object.keys(CORE_LOCAL_SANDBOX_INSTRUCTIONS)) {
    expect(DESKTOP_INSTRUCTION_DEFINITIONS).toHaveProperty(
      [name, 'kind'],
      'instruction',
    );
    expect(DESKTOP_INSTRUCTION_DEFINITIONS).toHaveProperty(
      [name, 'requiredGrants'],
      [review],
    );
    expect(Object.hasOwn(CANOPY_INSTRUCTION_DEFINITIONS, name)).toBe(false);
  }
});

test('dispatches reads and distinguishes unbound from installed but not ready', async () => {
  const ports = fixture();
  const dispatcher = dispatchDesktop(ports);
  const options = { caller: { ...caller, grants: [read] } };
  await expect(
    dispatcher.query('core.localSandbox.environment.get', worktree, options),
  ).resolves.toEqual({ kind: 'bound', environment });
  await expect(
    dispatcher.query(
      'core.localSandbox.environment.get',
      { worktreeId: 'unbound' },
      options,
    ),
  ).resolves.toEqual(unbound);
  await expect(
    dispatcher.query(
      'core.localSandbox.binding.get',
      { owner: { ...worktree, kind: 'chat', id: 'chat' } },
      options,
    ),
  ).resolves.toEqual({ kind: 'bound', binding: { ...scope, revision: 3 } });
  await expect(
    dispatcher.query('core.localSandbox.status.get', worktree, options),
  ).resolves.toEqual({
    readiness: notReady,
    environment: { kind: 'bound', ...scope, revision: environment.revision },
  });
  await expect(
    dispatcher.query(
      'core.localSandbox.status.get',
      { worktreeId: 'unbound' },
      options,
    ),
  ).resolves.toEqual({ readiness: notReady, environment: unbound });
  await expect(
    dispatcher.query(
      'core.localSandbox.protectedFileReview.list',
      scope,
      options,
    ),
  ).resolves.toEqual({
    reviews: [{ reviewId: 'review', relativePath: 'src/link', fingerprint }],
  });
  await expect(
    dispatcher.query('core.localSandbox.grantRequest.list', scope, options),
  ).resolves.toMatchObject({
    revision: 5,
    requests: [{ requestId: 'host-request' }, { requestId: 'path-request' }],
  });
  expect(ports.probe).toHaveBeenCalledTimes(2);
  const mac = dispatchAdapter('darwin', {
    ...ports,
    backend: { ...ports.backend, platform: 'macos' },
  });
  await expect(
    mac.query('core.localSandbox.environment.get', worktree, options),
  ).resolves.toEqual({ kind: 'bound', environment });
});

test('refuses paired-computer worktrees before calling the local sandbox service', async () => {
  const ports = fixture();
  const readBinding = jest.spyOn(
    ports.service.queries,
    'core.localSandbox.binding.get',
  );
  const dispatcher = dispatchDesktop(ports);
  const worktreeId = qualifyId(
    { kind: 'paired-computer', deviceId: 'AbCdEfGhIjKlMnOpQrStUv' },
    worktree.worktreeId,
  );
  const remoteAddressError = {
    payload: {
      kind: 'invalid_argument',
      message: 'The parameters name another computer.',
    },
  };
  await expect(
    dispatcher.query(
      'core.localSandbox.environment.get',
      { worktreeId },
      { caller },
    ),
  ).rejects.toMatchObject(remoteAddressError);
  await expect(
    dispatcher.query(
      'core.localSandbox.binding.get',
      {
        owner: { worktreeId, kind: 'chat', id: 'chat' },
      },
      { caller },
    ),
  ).rejects.toMatchObject(remoteAddressError);
  expect(ports.readEnvironment).not.toHaveBeenCalled();
  expect(readBinding).not.toHaveBeenCalled();
});

test('refuses invalid input and missing grants before service or backend calls', async () => {
  const ports = fixture();
  const dispatcher = dispatchDesktop(ports);
  const options = { caller, metadata: reviewParams._meta };
  const invalidParams = { ...worktree, hostPath: '/example' };
  await expect(
    dispatcher.query('core.localSandbox.environment.get', invalidParams, {
      caller,
    }),
  ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
  await expect(
    dispatcher.query('core.localSandbox.environment.get', worktree, {
      caller: { ...caller, grants: [review] },
    }),
  ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
  await expect(
    dispatcher.instruction(
      'core.localSandbox.protectedFileReview.resolve',
      reviewParams,
      { ...options, caller: { ...caller, grants: [read] } },
    ),
  ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
  expect(ports.readEnvironment).not.toHaveBeenCalled();
  expect(ports.resolveReview).not.toHaveBeenCalled();
});

test('passes scoped review evidence to one handler and replays the same receipt', async () => {
  const ports = fixture();
  const dispatcher = dispatchDesktop(ports);
  const resolve = (
    params: Parameters<ResolveReview>[0],
  ): Promise<ReviewOutcome> =>
    dispatcher.instruction(
      'core.localSandbox.protectedFileReview.resolve',
      params,
      { caller, metadata: params._meta },
    );
  await expect(
    resolve({
      ...reviewParams,
      environmentId: 'foreign',
      _meta: { idempotencyKey: 'foreign' },
    }),
  ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
  await expect(
    resolve({
      ...reviewParams,
      displayedFingerprint: { kind: 'absent' },
      _meta: { idempotencyKey: 'stale' },
    }),
  ).resolves.toEqual({ kind: 'stale', reviewId: 'review' });
  const receipt = {
    kind: 'applied',
    reviewId: 'review',
    decision: 'approveVersion',
  };
  const now = Date.now();
  const firstAttempt = {
    ...reviewParams,
    _meta: {
      ...reviewParams._meta,
      deadlineAt: new Date(now + 60_000).toISOString(),
    },
  };
  const retry = {
    ...reviewParams,
    _meta: {
      ...reviewParams._meta,
      deadlineAt: new Date(now + 120_000).toISOString(),
    },
  };
  await expect(resolve(firstAttempt)).resolves.toEqual(receipt);
  await expect(resolve(retry)).resolves.toEqual(receipt);
  await expect(
    resolve({ ...reviewParams, decision: 'alwaysAllow' }),
  ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
  expect(ports.resolveReview).toHaveBeenCalledTimes(5);
  expect(ports.resolveReview).toHaveBeenNthCalledWith(
    4,
    retry,
    expect.objectContaining({ caller, metadata: retry._meta }),
  );
  expect(ports.applyReview).toHaveBeenCalledTimes(2);
  expect(ports.applyReview).toHaveBeenLastCalledWith(firstAttempt);
});

test('forwards the environment policy revision with grant decisions', async () => {
  const ports = fixture();
  const dispatcher = dispatchDesktop(ports);
  const resolve = (
    decision: 'deny' | 'allow' | 'alwaysAllow',
    expectedRevision: number,
  ): Promise<GrantOutcome> => {
    const _meta = { idempotencyKey: `${decision}-${expectedRevision}` };
    return dispatcher.instruction(
      'core.localSandbox.grantRequest.resolve',
      {
        ...scope,
        requestId: 'host-request',
        decision,
        expectedRevision,
        _meta,
      },
      { caller, metadata: _meta },
    );
  };
  await expect(resolve('allow', 4)).rejects.toMatchObject({
    payload: {
      kind: 'conflict',
      code: 'core.localSandbox.revisionConflict',
      retry: { kind: 'after_refresh' },
    },
  });
  for (const [decision, revision] of [
    ['deny', 5],
    ['allow', 6],
    ['alwaysAllow', 6],
  ] as const) {
    await expect(resolve(decision, 5)).resolves.toEqual({
      requestId: 'host-request',
      decision,
      revision,
    });
  }
  expect(ports.resolveGrant).toHaveBeenCalledTimes(4);
});

test('refuses Windows, missing installations and mismatched backends before touching the ports', async () => {
  const ports = fixture();
  const unserved = [
    dispatchAdapter('win32', ports),
    dispatchAdapter('darwin', ports),
    dispatchAdapter('linux', { service: ports.service }),
    dispatchAdapter('linux', { backend: ports.backend }),
    dispatchAdapter('linux'),
  ];
  for (const dispatcher of unserved) {
    const error = { payload: { kind: 'capability_unavailable', retry: never } };
    await expect(
      dispatcher.query('core.localSandbox.environment.get', worktree, {
        caller,
      }),
    ).rejects.toMatchObject(error);
    await expect(
      dispatcher.query('core.localSandbox.status.get', worktree, { caller }),
    ).rejects.toMatchObject(error);
    await expect(
      dispatcher.instruction(
        'core.localSandbox.protectedFileReview.resolve',
        reviewParams,
        { caller, metadata: reviewParams._meta },
      ),
    ).rejects.toMatchObject(error);
  }
  expect(ports.readEnvironment).not.toHaveBeenCalled();
  expect(ports.resolveReview).not.toHaveBeenCalled();
  expect(ports.probe).not.toHaveBeenCalled();
});
