jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/cloud/cloud-service', () => ({
  ensureAccount: jest.fn(),
}));
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import type {
  CoreRunGitHubCredentials,
  CoreRunGitHubCredentialsOpenRequest,
  CoreRunSandbox,
  CoreRunSandboxCreateRequest,
  CoreSandboxProcess,
  CoreSandboxProcessPage,
  CoreSandboxProcessStartRequest,
} from '@/lib/agentic-core/core-run-sandboxes';
import { CloudRunSecretsError } from '../cloud-run-secrets';
import type { CloudCoreSandboxDetail } from '@/lib/cloud/core-wire';
import {
  CLOUD_RUN_ACTIVATION_CHUNK_LENGTH,
  CLOUD_RUN_ACTIVATION_ENV_PREFIX,
  CLOUD_RUN_RUNNER_LAYER_ROOT,
  cloudRunActivationEnv,
  cloudRunBranchName,
  cloudRunLaunchScript,
  createCloudRunSupervisorCore,
  CLOUD_RUN_CHAT_RESERVE_BYTES,
  CLOUD_RUN_LAYER_INSTALL_SCRIPT,
  CLOUD_RUN_LAYER_OWNER_TYPE,
  cloudRunHostedLayerDir,
  type CloudRunHostSandboxes,
  type CloudRunPlacement,
} from '../cloud-run-supervisor-core';
import { readCloudRunRunnerLayer } from '../cloud-run-runner-layer';
import { cloudRunPlacements } from '../cloud-run-supervisor-placement';
import {
  cloudRunWorktreeClaim,
  createCloudRunHostSandboxes,
  type CloudRunHostSandboxSource,
  type CloudRunWorktreeClaimStore,
  type HostCheckout,
} from '../cloud-run-host-sandboxes';
const RUN = '0b6c5b0e-6a5f-4c39-9a1e-3f4f7a1d2c11';
const REF = { operationId: RUN, incarnation: 2, incarnationId: 'inc-2' };
const LAYER = {
  digest: `sha256:${'a'.repeat(64)}`,
  url: `https://releases.unstoppable.ai/pipeline-runner/linux-x64/sha256-${'a'.repeat(64)}.tar.gz`,
};
const PLACEMENT: CloudRunPlacement = {
  coreContextAccountId: 'acct-1',
  coreBillingProfileId: 'bp-1',
  vcpus: 4,
};

function detail(status: string): CloudCoreSandboxDetail {
  return {
    externalId: 'sbx-1',
    status,
    routes: [],
    expiresAt: null,
    errorCode: null,
    errorMessage: null,
    providerSessionId: null,
    projectMounts: [],
  };
}

function processOf(patch: Partial<CoreSandboxProcess>): CoreSandboxProcess {
  return {
    processId: 'proc-1',
    sandboxId: 'sbx-1',
    state: 'RUNNING',
    deadlineWarned: false,
    cause: null,
    errorCode: null,
    exitCode: null,
    createdAt: null,
    ...patch,
  };
}

function harness(
  options: {
    placement?: CloudRunPlacement | null;
    activation?: string | Error;
    github?: () => Promise<CoreRunGitHubCredentials>;
    hosts?: CloudRunHostSandboxes;
    processes?: readonly CoreSandboxProcess[];
    recordSandbox?: (
      ref: { operationId: string; incarnation: number },
      sandboxId: string,
    ) => Promise<void>;
  } = {},
) {
  const stops: Array<{ sandboxId: string; processId: string }> = [];
  const states = new Map<string, CoreSandboxProcess['state']>(
    (options.processes ?? []).map((process) => [
      process.processId,
      process.state,
    ]),
  );
  const opens: Array<{
    account: string;
    sandboxId: string;
    request: CoreRunGitHubCredentialsOpenRequest;
  }> = [];
  const creates: Array<{
    account: string;
    request: CoreRunSandboxCreateRequest;
  }> = [];
  const starts: Array<{
    account: string;
    sandboxId: string;
    request: CoreSandboxProcessStartRequest;
  }> = [];
  const deletes: string[] = [];
  const closes: Array<{ sandboxId: string; incarnationId: string }> = [];
  const core = {
    createRunSandbox: jest.fn(
      async (
        account: string,
        request: CoreRunSandboxCreateRequest,
      ): Promise<CoreRunSandbox> => {
        creates.push({ account, request });
        return {
          runId: request.runId,
          incarnationId: request.incarnationId,
          vcpus: request.vcpus ?? 2,
          memoryMb: (request.vcpus ?? 2) * 2048,
          sandboxId: 'sbx-1',
          status: 'PENDING',
        };
      },
    ),
    deleteRunSandbox: jest.fn(
      async (_account: string, sandboxId: string): Promise<void> => {
        deletes.push(sandboxId);
      },
    ),
    getSandbox: jest.fn(async (): Promise<CloudCoreSandboxDetail> =>
      detail('READY'),
    ),
    startSandboxProcess: jest.fn(
      async (
        account: string,
        sandboxId: string,
        request: CoreSandboxProcessStartRequest,
      ): Promise<CoreSandboxProcess> => {
        starts.push({ account, sandboxId, request });
        return request.ownerType === CLOUD_RUN_LAYER_OWNER_TYPE
          ? processOf({
              processId: `proc-${request.idempotencyKey}`,
              state: 'STARTING',
              ownerType: request.ownerType,
              ownerId: request.ownerId,
            })
          : processOf({ state: 'STARTING' });
      },
    ),
    getSandboxProcess: jest.fn(
      async (
        _account: string,
        _sandboxId: string,
        processId: string,
      ): Promise<CoreSandboxProcess> =>
        processId.includes('.layer.')
          ? processOf({
              processId,
              state: 'EXITED',
              exitCode: 0,
              ownerType: CLOUD_RUN_LAYER_OWNER_TYPE,
            })
          : processOf({ processId, state: states.get(processId) ?? 'RUNNING' }),
    ),
    stopSandboxProcess: jest.fn(
      async (
        _account: string,
        sandboxId: string,
        processId: string,
      ): Promise<CoreSandboxProcess> => {
        stops.push({ sandboxId, processId });
        states.set(processId, 'STOPPING');
        return processOf({ state: 'STOPPING' });
      },
    ),
    listSandboxProcesses: jest.fn(
      async (
        _account: string,
        _sandboxId: string,
        request?: { cursor?: string },
      ): Promise<CoreSandboxProcessPage> => {
        const all = options.processes ?? [];
        const from = request?.cursor === undefined ? 0 : Number(request.cursor);
        const next = from + 2;
        return {
          processes: all.slice(from, next),
          nextCursor: next < all.length ? String(next) : null,
        };
      },
    ),
    openRunGitHubCredentials: jest.fn(
      async (
        account: string,
        sandboxId: string,
        request: CoreRunGitHubCredentialsOpenRequest,
      ): Promise<CoreRunGitHubCredentials> => {
        opens.push({ account, sandboxId, request });
        return options.github === undefined
          ? {
              status: 'OPEN',
              installed: true,
              environment: {
                GH_TOKEN: 'canopy-run-placeholder',
                GH_PROMPT_DISABLED: '1',
                GIT_TERMINAL_PROMPT: '0',
              },
            }
          : options.github();
      },
    ),
    closeRunGitHubCredentials: jest.fn(
      async (
        _account: string,
        sandboxId: string,
        incarnationId: string,
      ): Promise<void> => {
        closes.push({ sandboxId, incarnationId });
      },
    ),
  };
  const port = createCloudRunSupervisorCore({
    core,
    placement: async () =>
      options.placement === undefined ? PLACEMENT : options.placement,
    runnerLayer: () => LAYER,
    activation: async () => {
      if (options.activation instanceof Error) throw options.activation;
      return (
        options.activation ??
        '{"kind":"activation","relay":{"token":"t0k3n-value"}}'
      );
    },
    ...(options.hosts === undefined ? {} : { hosts: options.hosts }),
    sleep: async () => undefined,
    ...(options.recordSandbox === undefined
      ? {}
      : { recordSandbox: options.recordSandbox }),
  });
  return {
    core,
    port,
    creates,
    starts,
    deletes,
    opens,
    closes,
    stops,
    states,
  };
}

describe('the cloud run supervisor’s Core port (CP-19 part 2)', () => {
  it('creates an incarnation’s sandbox for the run, its size, its person and the pinned layer', async () => {
    const h = harness();
    expect(await h.port.createSandbox(REF)).toEqual({
      ok: true,
      sandboxId: 'sbx-1',
    });
    expect(h.creates).toEqual([
      {
        account: 'acct-1',
        request: {
          runId: RUN,
          incarnationId: 'inc-2',
          scope: 'GLOBAL',
          contextAccountBillingProfileId: 'bp-1',
          vcpus: 4,
          runnerLayer: LAYER,
        },
      },
    ]);
    const unsized = harness({ placement: { ...PLACEMENT, vcpus: null } });
    await unsized.port.createSandbox(REF);
    expect(unsized.creates[0]?.request).not.toHaveProperty('vcpus');
  });

  it('records each run sandbox it creates for the run’s billing before it answers, and a failed record is retried with the create (CAN-6881)', async () => {
    const recorded: Array<{
      run: string;
      incarnation: number;
      sandbox: string;
    }> = [];
    let fail = true;
    const h = harness({
      recordSandbox: async (ref, sandboxId) => {
        if (fail) {
          fail = false;
          throw new Error('The database did not answer.');
        }
        recorded.push({
          run: ref.operationId,
          incarnation: ref.incarnation,
          sandbox: sandboxId,
        });
      },
    });
    expect(await h.port.createSandbox(REF)).toMatchObject({
      ok: false,
      error: 'transient',
    });
    expect(await h.port.createSandbox(REF)).toEqual({
      ok: true,
      sandboxId: 'sbx-1',
    });
    expect(recorded).toEqual([{ run: RUN, incarnation: 2, sandbox: 'sbx-1' }]);
  });

  it('deletes a sandbox idempotently and never gives a delete up', async () => {
    const h = harness();
    expect(await h.port.deleteSandbox(REF, 'sbx-1')).toEqual({ ok: true });
    h.core.deleteRunSandbox.mockRejectedValueOnce(
      new CoreApiError(404, 'gone', 'RUN_SANDBOX_NOT_FOUND'),
    );
    expect(await h.port.deleteSandbox(REF, 'sbx-1')).toEqual({ ok: true });
    h.core.deleteRunSandbox.mockRejectedValueOnce(new CoreApiError(400, 'odd'));
    expect(await h.port.deleteSandbox(REF, 'sbx-1')).toMatchObject({
      ok: false,
      error: 'transient',
    });
  });

  it('refuses for good an activation whose secrets a cloud run is not granted, and retries one it could not read (CAN-11162)', async () => {
    for (const [code, error, endsRun] of [
      ['not_granted', 'refused', true],
      ['unavailable', 'transient', undefined],
    ] as const) {
      const h = harness({
        activation: new CloudRunSecretsError(code, `Staging: ${code}.`),
      });
      const outcome = await h.port.startProcess(REF, 'sbx-1');
      expect(outcome).toMatchObject({ ok: false, error });
      expect('endsRun' in outcome ? outcome.endsRun : undefined).toBe(endsRun);
      expect(h.starts).toEqual([]);
    }
  });

  it('starts the runner keyed by its incarnation with the activation only in its environment', async () => {
    const activation = '{"kind":"activation","relay":{"token":"t0k3n-value"}}';
    const h = harness({ activation });
    expect(await h.port.startProcess(REF, 'sbx-1')).toEqual({
      ok: true,
      processId: 'proc-1',
    });
    const start = h.starts[0];
    expect(start).toMatchObject({
      account: 'acct-1',
      sandboxId: 'sbx-1',
      request: {
        idempotencyKey: 'inc-2',
        command: '/bin/bash',
        ownerType: 'canopy_cloud_run',
        ownerId: RUN,
        leaseTtlMs: 600_000,
      },
    });
    expect(start?.request.env).toEqual({
      [`${CLOUD_RUN_ACTIVATION_ENV_PREFIX}0`]: activation,
    });
    expect(JSON.stringify(start?.request.args)).not.toContain('t0k3n');
    expect(start?.request.command).not.toContain('t0k3n');
  });

  it('runs the launch script: the runner replaces the launch shell, reads the activation on stdin and its environment no longer holds it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-run-launch-'));
    try {
      const runner = join(dir, 'pipeline-runner');
      writeFileSync(
        runner,
        `#!/bin/sh\necho $$ > "${dir}/pid"\nif [ -p /dev/stdin ]; then echo pipe > "${dir}/stdin-kind"; else echo file > "${dir}/stdin-kind"; fi\ncat > "${dir}/stdin"\nprintf '%s\\n' "$@" > "${dir}/args"\nif [ -r /proc/$$/environ ]; then tr '\\0' '\\n' < /proc/$$/environ > "${dir}/env"; else env > "${dir}/env"; fi\n`,
      );
      chmodSync(runner, 0o755);
      const activation = `{"token":"${'s'.repeat(CLOUD_RUN_ACTIVATION_CHUNK_LENGTH)}"}`;
      const env = cloudRunActivationEnv(activation) ?? {};
      const script = cloudRunLaunchScript(Object.keys(env).length)
        .replaceAll(`${CLOUD_RUN_RUNNER_LAYER_ROOT}/pipeline-runner`, runner)
        .replaceAll('/vercel/sandbox', dir);
      const childEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'test',
        PATH: '/usr/bin:/bin',
        ...env,
      };
      const launched = spawnSync('/bin/bash', ['-c', script], {
        env: childEnv,
      });
      expect(launched.status).toBe(0);
      expect(readFileSync(join(dir, 'pid'), 'utf8').trim()).toBe(
        String(launched.pid),
      );
      expect(readFileSync(join(dir, 'stdin'), 'utf8')).toBe(activation);
      expect(readFileSync(join(dir, 'stdin-kind'), 'utf8').trim()).toBe('pipe');
      expect(
        readFileSync(join(dir, 'args'), 'utf8').split('\n').slice(0, 2),
      ).toEqual(['relay', '--activation']);
      expect(readFileSync(join(dir, 'env'), 'utf8')).not.toContain(
        CLOUD_RUN_ACTIVATION_ENV_PREFIX,
      );
      expect(readFileSync(join(dir, 'env'), 'utf8')).not.toContain('ssss');
      expect(script).not.toContain('ssss');
      const budgeted = cloudRunLaunchScript(Object.keys(env).length, {
        memoryBudgetBytes: 8589934592,
      })
        .replaceAll(`${CLOUD_RUN_RUNNER_LAYER_ROOT}/pipeline-runner`, runner)
        .replaceAll('/vercel/sandbox', dir);
      expect(
        spawnSync('/bin/bash', ['-c', budgeted], { env: childEnv }).status,
      ).toBe(0);
      const args = readFileSync(join(dir, 'args'), 'utf8').split('\n');
      expect(args.slice(args.indexOf('--memory-budget'), -1)).toEqual([
        '--memory-budget',
        '8589934592',
      ]);
      expect(readFileSync(join(dir, 'stdin'), 'utf8')).toBe(activation);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pins only a valid runner layer', () => {
    expect(
      readCloudRunRunnerLayer({
        PIPELINE_RUNNER_LAYER_URL: LAYER.url,
        PIPELINE_RUNNER_LAYER_DIGEST: LAYER.digest,
      }),
    ).toEqual(LAYER);
    const refused = [
      { PIPELINE_RUNNER_LAYER_URL: LAYER.url },
      {
        PIPELINE_RUNNER_LAYER_URL: LAYER.url.replace('https', 'http'),
        PIPELINE_RUNNER_LAYER_DIGEST: LAYER.digest,
      },
      {
        PIPELINE_RUNNER_LAYER_URL: `${LAYER.url}?x=1`,
        PIPELINE_RUNNER_LAYER_DIGEST: LAYER.digest,
      },
      {
        PIPELINE_RUNNER_LAYER_URL: `${LAYER.url}#f`,
        PIPELINE_RUNNER_LAYER_DIGEST: LAYER.digest,
      },
      {
        PIPELINE_RUNNER_LAYER_URL: LAYER.url.replace(
          'https://',
          'https://u:p@',
        ),
        PIPELINE_RUNNER_LAYER_DIGEST: LAYER.digest,
      },
      {
        PIPELINE_RUNNER_LAYER_URL: LAYER.url,
        PIPELINE_RUNNER_LAYER_DIGEST: `sha256:${'b'.repeat(64)}`,
      },
    ];
    for (const env of refused) expect(readCloudRunRunnerLayer(env)).toBeNull();
  });

  it('places a run with its person’s account and its recorded size', async () => {
    const accountOf = jest.fn(async () => ({
      coreContextAccountId: 'acct-9',
      coreBillingProfileId: 'bp-9',
    }));
    const placements = cloudRunPlacements({
      operation: async (id) =>
        id === RUN
          ? {
              initiatorId: 'user:5B1E7C9A-0000-4000-8000-000000000001',
              startParams: {
                sandbox: {
                  vcpus: 8,
                  memoryBytes: 17179869184,
                  source: 'author_hint',
                },
              },
            }
          : { initiatorId: null, startParams: {} },
      userIdOf: async (externalId) =>
        externalId === '5b1e7c9a-0000-4000-8000-000000000001' ? 42 : null,
      accountOf,
    });
    expect(await placements(RUN)).toEqual({
      coreContextAccountId: 'acct-9',
      coreBillingProfileId: 'bp-9',
      vcpus: 8,
      memoryBytes: 17179869184,
    });
    await placements(RUN);
    expect(accountOf).toHaveBeenCalledTimes(1);
    expect(accountOf).toHaveBeenCalledWith(42);
    expect(await placements('7a0e9f3c-1111-4222-8333-444455556666')).toBeNull();
  });
});

describe('runs in a repository project’s folder (CAN-6672 part 2)', () => {
  const FOLDER: CloudRunPlacement = {
    ...PLACEMENT,
    location: {
      kind: 'project',
      projectId: '00000000-0000-4000-8000-0000000000a1',
      templateId: '00000000-0000-4000-8000-0000000000c1',
      checkouts: [
        {
          templateProjectId: '00000000-0000-4000-8000-0000000000d1',
          repository: 'acme/app',
          installationId: '42',
          mountPath: 'workspace',
          baseRef: 'main',
          baseSha: 'a'.repeat(40),
        },
        {
          templateProjectId: '00000000-0000-4000-8000-0000000000d2',
          repository: 'acme/lib',
          installationId: '42',
          mountPath: 'workspace/repos/lib',
          baseRef: 'trunk',
          baseSha: 'b'.repeat(40),
        },
      ],
    },
  };

  it('cuts the sandbox from the project’s template, every checkout pinned on the run’s branch', async () => {
    const h = harness({ placement: FOLDER });
    expect(await h.port.createSandbox(REF)).toEqual({
      ok: true,
      sandboxId: 'sbx-1',
    });
    expect(h.creates[0]?.request).toEqual({
      runId: RUN,
      incarnationId: 'inc-2',
      scope: 'DIRECTORY',
      contextAccountBillingProfileId: 'bp-1',
      contextAccountSandboxTemplateId: '00000000-0000-4000-8000-0000000000c1',
      projectCheckoutOverrides: [
        {
          templateProjectId: '00000000-0000-4000-8000-0000000000d1',
          newBranch: `cloud-run/${RUN}`,
          baseRef: 'main',
          baseSha: 'a'.repeat(40),
        },
        {
          templateProjectId: '00000000-0000-4000-8000-0000000000d2',
          newBranch: `cloud-run/${RUN}`,
          baseRef: 'trunk',
          baseSha: 'b'.repeat(40),
        },
      ],
      vcpus: 4,
      runnerLayer: LAYER,
    });
    expect(cloudRunBranchName(RUN)).toBe(`cloud-run/${RUN}`);
    const worktree = harness({
      placement: {
        ...PLACEMENT,
        location: {
          kind: 'worktree',
          projectId: '00000000-0000-4000-8000-0000000000a1',
          worktreeId: '00000000-0000-4000-8000-0000000000b1',
        },
      },
    });
    expect(await worktree.port.createSandbox(REF)).toMatchObject({
      ok: false,
      error: 'refused',
    });
    expect(worktree.creates).toEqual([]);
  });

  it('starts the runner only once the window’s transform is installed', async () => {
    const environment = { GH_TOKEN: 'canopy-run-placeholder' };
    for (const window of [
      { status: 'OPEN' as const, installed: false, environment },
      { status: 'CLOSING' as const, installed: false, environment },
    ]) {
      const h = harness({
        placement: FOLDER,
        github: () => Promise.resolve(window),
      });
      expect(await h.port.startProcess(REF, 'sbx-1')).toMatchObject({
        ok: false,
        error: 'transient',
      });
      expect(h.starts).toEqual([]);
    }
    const closed = harness({
      placement: FOLDER,
      github: () =>
        Promise.resolve({ status: 'CLOSED', installed: false, environment }),
    });
    expect(await closed.port.startProcess(REF, 'sbx-1')).toEqual({
      ok: true,
      processId: 'proc-1',
    });
    expect(closed.starts[0]?.request.env).not.toHaveProperty('GH_TOKEN');
  });

  it('never names a mount folder the launch script could misread', async () => {
    const odd = harness({
      placement: {
        ...PLACEMENT,
        location: {
          kind: 'project',
          projectId: '00000000-0000-4000-8000-0000000000a1',
          templateId: '00000000-0000-4000-8000-0000000000c1',
          checkouts: [
            {
              templateProjectId: '00000000-0000-4000-8000-0000000000d1',
              repository: 'acme/app',
              installationId: '42',
              mountPath: 'app"; rm -rf /; "',
              baseRef: 'main',
              baseSha: 'a'.repeat(40),
            },
          ],
        },
      },
    });
    expect(await odd.port.startProcess(REF, 'sbx-1')).toMatchObject({
      ok: false,
      error: 'refused',
    });
    expect(odd.starts).toEqual([]);
  });
});

describe('runs in a worktree’s or Cowork project’s sandbox (CAN-6672 part 3)', () => {
  const PROJECT = '00000000-0000-4000-8000-0000000000a1';
  const WORKTREE = '00000000-0000-4000-8000-0000000000b1';
  const IN_WORKTREE: CloudRunPlacement = {
    ...PLACEMENT,
    memoryBytes: 8 * 1024 * 1024 * 1024,
    location: { kind: 'worktree', projectId: PROJECT, worktreeId: WORKTREE },
  };

  function hosts(overrides: Partial<CloudRunHostSandboxes> = {}) {
    const woken: string[] = [];
    const port: CloudRunHostSandboxes = {
      mount: async () => 'app',
      repositories: async () => [],
      wake: async (ref) => {
        woken.push(ref.incarnationId);
        return { ok: true, sandboxId: 'sbx-worktree' };
      },
      ...overrides,
    };
    return { port, woken };
  }

  it('pins the worktree’s mount, wakes its sandbox and never creates one', async () => {
    const host = hosts();
    const h = harness({ placement: IN_WORKTREE, hosts: host.port });
    const placed = await h.port.place(REF);
    expect(placed).toMatchObject({
      ok: true,
      placement: { location: IN_WORKTREE.location, hostedMount: 'app' },
    });
    if (!placed.ok || placed.placement === undefined)
      throw new Error('Not placed.');
    const pinned = { ...REF, placement: placed.placement };
    expect(await h.port.createSandbox(pinned)).toEqual({
      ok: true,
      sandboxId: 'sbx-worktree',
    });
    expect(host.woken).toEqual(['inc-2']);
    expect(h.creates).toEqual([]);
    const recorded: string[] = [];
    const billed = harness({
      placement: IN_WORKTREE,
      hosts: host.port,
      recordSandbox: async (_ref, sandboxId) => {
        recorded.push(sandboxId);
      },
    });
    await billed.port.createSandbox(pinned);
    expect(recorded).toEqual([]);
    const gone = harness({
      placement: IN_WORKTREE,
      hosts: hosts({ mount: async () => null }).port,
    });
    expect(await gone.port.place(REF)).toMatchObject({
      ok: false,
      error: 'refused',
    });
    const unhosted = harness({ placement: IN_WORKTREE });
    expect(await unhosted.port.createSandbox(REF)).toMatchObject({
      ok: false,
      error: 'refused',
    });
  });

  it('stops its runner at teardown and never deletes the sandbox', async () => {
    const h = harness({ placement: IN_WORKTREE, hosts: hosts().port });
    expect(
      await h.port.deleteSandbox(REF, 'sbx-worktree', 'proc-7'),
    ).toMatchObject({ ok: false, error: 'transient' });
    expect(h.stops).toEqual([
      { sandboxId: 'sbx-worktree', processId: 'proc-7' },
    ]);
    expect(
      await h.port.deleteSandbox(REF, 'sbx-worktree', 'proc-7'),
    ).toMatchObject({ ok: false, error: 'transient' });
    expect(h.stops).toHaveLength(1);
    h.states.set('proc-7', 'EXITED');
    expect(await h.port.deleteSandbox(REF, 'sbx-worktree', 'proc-7')).toEqual({
      ok: true,
    });
    expect(h.stops).toHaveLength(1);
    expect(h.deletes).toEqual([]);
    const lost = harness({
      placement: IN_WORKTREE,
      hosts: hosts().port,
      processes: [
        processOf({
          processId: 'proc-lost',
          state: 'STARTING',
          ownerType: 'canopy_cloud_run',
          ownerId: 'inc-2',
        }),
        processOf({
          processId: 'proc-ended',
          state: 'EXITED',
          ownerType: 'canopy_cloud_run',
          ownerId: 'inc-2',
        }),
        processOf({
          processId: 'proc-other-run',
          ownerType: 'canopy_cloud_run',
          ownerId: '7a0e9f3c-1111-4222-8333-444455556666.2',
        }),
        processOf({ processId: 'proc-terminal', ownerType: 'agent_session' }),
        processOf({
          processId: 'proc-older',
          state: 'RUNNING',
          ownerType: 'canopy_cloud_run',
          ownerId: 'inc-2',
        }),
        processOf({
          processId: 'proc-newer-incarnation',
          state: 'RUNNING',
          ownerType: 'canopy_cloud_run',
          ownerId: 'inc-3',
        }),
        processOf({
          processId: 'proc-install',
          state: 'RUNNING',
          ownerType: CLOUD_RUN_LAYER_OWNER_TYPE,
          ownerId: 'inc-2',
        }),
        processOf({
          processId: 'proc-install-other',
          state: 'RUNNING',
          ownerType: CLOUD_RUN_LAYER_OWNER_TYPE,
          ownerId: 'inc-1',
        }),
      ],
    });
    expect(
      await lost.port.deleteSandbox(REF, 'sbx-worktree', null),
    ).toMatchObject({ ok: false, error: 'transient' });
    expect(lost.stops).toEqual([
      { sandboxId: 'sbx-worktree', processId: 'proc-lost' },
      { sandboxId: 'sbx-worktree', processId: 'proc-older' },
      { sandboxId: 'sbx-worktree', processId: 'proc-install' },
    ]);
    expect(lost.core.listSandboxProcesses).toHaveBeenCalledTimes(4);
    for (const id of ['proc-lost', 'proc-older', 'proc-install'])
      lost.states.set(id, 'EXITED');
    expect(await lost.port.deleteSandbox(REF, 'sbx-worktree', null)).toEqual({
      ok: true,
    });
    expect(lost.stops).toHaveLength(3);
    expect(lost.deletes).toEqual([]);
  });

  it('opens the run’s GitHub window on the worktree sandbox for its runner, and closes it once the runner has stopped (CAN-6739)', async () => {
    const h = harness({
      placement: IN_WORKTREE,
      hosts: hosts({
        repositories: async () => ['Acme/Web', 'acme/api', 'acme/web'],
      }).port,
    });
    const placed = await h.port.place(REF);
    if (!placed.ok || placed.placement === undefined)
      throw new Error('Not placed.');
    const pinned = { ...REF, placement: placed.placement };
    expect(await h.port.startProcess(pinned, 'sbx-worktree')).toEqual({
      ok: true,
      processId: 'proc-1',
    });
    expect(h.opens).toEqual([
      {
        account: 'acct-1',
        sandboxId: 'sbx-worktree',
        request: {
          runId: RUN,
          incarnationId: 'inc-2',
          repositories: ['acme/web', 'acme/api'],
          processOwner: { ownerType: 'canopy_cloud_run', ownerId: 'inc-2' },
        },
      },
    ]);
    const runner = h.starts.find(
      (start) => start.request.ownerType === 'canopy_cloud_run',
    )?.request;
    expect(runner).toMatchObject({ ownerId: 'inc-2' });
    expect(runner?.env).toMatchObject({ GH_TOKEN: 'canopy-run-placeholder' });
    expect(
      await h.port.deleteSandbox(pinned, 'sbx-worktree', 'proc-7'),
    ).toMatchObject({ ok: false, error: 'transient' });
    expect(h.closes).toEqual([]);
    h.states.set('proc-7', 'EXITED');
    expect(
      await h.port.deleteSandbox(pinned, 'sbx-worktree', 'proc-7'),
    ).toEqual({ ok: true });
    expect(h.closes).toEqual([
      { sandboxId: 'sbx-worktree', incarnationId: 'inc-2' },
    ]);
    expect(h.deletes).toEqual([]);
  });

  (process.platform === 'linux' ? it : it.skip)(
    'installs the layer once, by digest, in its own script, and the runner starts from it',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cloud-run-hosted-'));
      try {
        const content = join(dir, 'content');
        execFileSync('mkdir', ['-p', content]);
        writeFileSync(
          join(content, 'pipeline-runner'),
          `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat > /dev/null\n`,
        );
        chmodSync(join(content, 'pipeline-runner'), 0o755);
        const tarball = join(dir, 'layer.tgz');
        execFileSync('tar', ['-C', content, '-czf', tarball, '.']);
        const hex = createHash('sha256')
          .update(readFileSync(tarball))
          .digest('hex');
        const digest = `sha256:${hex}`;
        const bin = join(dir, 'bin');
        execFileSync('mkdir', ['-p', bin]);
        writeFileSync(join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n');
        chmodSync(join(bin, 'sudo'), 0o755);
        const installScript = CLOUD_RUN_LAYER_INSTALL_SCRIPT.replaceAll(
          '/opt/canopy-runner-layers',
          `${dir}/layers`,
        );
        mkdirSync(join(dir, 'tmp'));
        const installEnv: NodeJS.ProcessEnv = {
          NODE_ENV: 'test',
          PATH: `${bin}:/usr/bin:/bin`,
          TMPDIR: join(dir, 'tmp'),
        };
        const install = (withDigest: string) =>
          spawnSync(
            '/bin/bash',
            [
              '-c',
              installScript,
              'cloud-run-layer',
              withDigest,
              `file://${tarball}`,
            ],
            { env: installEnv },
          );
        expect(install(`sha256:${'0'.repeat(64)}`).status).not.toBe(0);
        expect(readdirSync(join(dir, 'tmp'))).toEqual([
          'canopy-runner-layer.lock',
        ]);
        expect(
          existsSync(join(dir, 'layers'))
            ? readdirSync(join(dir, 'layers'))
            : [],
        ).toEqual([]);
        expect(install(digest).status).toBe(0);
        expect(readdirSync(join(dir, 'tmp'))).toEqual([
          'canopy-runner-layer.lock',
        ]);
        const layerDir = `${dir}/layers/sha256-${hex}`;
        expect(readFileSync(join(layerDir, '.layer-digest'), 'utf8')).toBe(
          digest,
        );
        rmSync(tarball);
        expect(install(digest).status).toBe(0);
        expect(cloudRunHostedLayerDir(digest)).toBe(
          `/opt/canopy-runner-layers/sha256-${hex}`,
        );
        expect(cloudRunHostedLayerDir('sha256:../../bin')).toBeNull();
        const env = cloudRunActivationEnv('{"kind":"activation"}') ?? {};
        const script = cloudRunLaunchScript(Object.keys(env).length, {
          layerDir: (cloudRunHostedLayerDir(digest) ?? '').replace(
            '/opt/canopy-runner-layers',
            `${dir}/layers`,
          ),
          dataDir: `${dir}/data`,
          checkoutDir: `${dir}/checkout`,
          memoryBudgetBytes: 8 * 1024 * 1024 * 1024,
          chatReserveBytes: CLOUD_RUN_CHAT_RESERVE_BYTES,
          freshData: true,
        }).replaceAll('/vercel/sandbox', dir);
        mkdirSync(join(dir, 'data', 'executions'), { recursive: true });
        writeFileSync(
          join(dir, 'data', 'executions', 'run.json'),
          '{"status":"running"}',
        );
        expect(
          spawnSync('/bin/bash', ['-c', script], {
            env: { ...installEnv, ...env },
          }).status,
        ).toBe(0);
        expect(readdirSync(join(dir, 'data'))).toEqual([]);
        expect(
          readdirSync(dir).filter((name) => name.startsWith('data.retired')),
        ).toEqual([]);
        expect(readFileSync(join(dir, 'args'), 'utf8').split('\n')).toEqual(
          expect.arrayContaining([
            'relay',
            '--chat-reserve',
            String(CLOUD_RUN_CHAT_RESERVE_BYTES),
          ]),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('waking a worktree’s or Cowork project’s sandbox (CAN-6672 part 3)', () => {
  const PROJECT = '00000000-0000-4000-8000-0000000000a1';
  const WORKTREE_PLACE = {
    coreContextAccountId: 'acct-1',
    location: {
      kind: 'worktree' as const,
      projectId: PROJECT,
      worktreeId: '00000000-0000-4000-8000-0000000000b1',
    },
  };

  function world(
    options: {
      status?: string;
      errorCode?: string | null;
      runnable?: boolean;
      gitSessionId?: string | null;
      spend?: string | null;
      claim?: string | null;
      checkouts?: readonly (HostCheckout | null)[];
      pull?: Awaited<ReturnType<CloudRunHostSandboxSource['pull']>>;
    } = {},
  ) {
    const pulls: string[] = [];
    let reads = 0;
    const core = {
      getSandbox: jest.fn(async (): Promise<CloudCoreSandboxDetail> => ({
        ...detail(options.status ?? 'STOPPED'),
        errorCode: options.errorCode ?? null,
      })),
      listSessionFiles: jest.fn(
        async () => ({ entries: [], truncated: false }) as never,
      ),
    };
    const source: CloudRunHostSandboxSource = {
      worktree: async () => ({
        id: 7,
        userId: 42,
        runnable: options.runnable ?? true,
        sandboxId: 'sbx-wt',
        gitSessionId:
          options.gitSessionId === undefined ? 'git-1' : options.gitSessionId,
        lifecycleRevision: 3,
        ownerOrganization: null,
        mount: 'app',
        repositories: ['acme/app'],
        rootRepoId: 'repo-1',
      }),
      project: async () => ({
        userId: 42,
        runnable: options.runnable ?? true,
        sandboxId: 'sbx-cowork',
        ownerOrganization: null,
        chatSessionId: 'chat-1',
      }),
      spendRefusal: async () => options.spend ?? null,
      claimed: async (_worktree, _key, wake) => {
        if (options.claim !== undefined && options.claim !== null)
          return { ok: false, reason: options.claim };
        return { ok: true, value: await wake() };
      },
      checkout: async () => {
        const answers = options.checkouts ?? [null];
        const answer = answers[Math.min(reads, answers.length - 1)] ?? null;
        reads += 1;
        return answer;
      },
      pull: async (_account, _worktree, expected, key) => {
        pulls.push(`${key} ${expected.branch}@${expected.headSha}`);
        return options.pull ?? { ok: true };
      },
    };
    return {
      hosts: createCloudRunHostSandboxes({ core, source }),
      pulls,
    };
  }

  it('refuses a worktree that can’t run work, and retries one that is only busy', async () => {
    for (const options of [
      { runnable: false },
      { spend: 'No credits.' },
      { status: 'DELETED' },
      { status: 'FAILED', errorCode: 'SANDBOX_RECOVERY_NEEDED' },
      { gitSessionId: null },
      { claim: 'archiving' },
    ])
      expect(
        await world(options).hosts.wake(REF, WORKTREE_PLACE),
      ).toMatchObject({ ok: false, error: 'refused' });
    expect(
      await world({ claim: 'stale-sandbox' }).hosts.wake(REF, WORKTREE_PLACE),
    ).toMatchObject({ ok: false, error: 'transient' });
  });

  describe('a local worktree’s run at its pushed head (CAN-6869)', () => {
    const PUSHED = 'a'.repeat(40);
    const OLDER = 'b'.repeat(40);
    const PINNED_PLACE = {
      ...WORKTREE_PLACE,
      location: {
        ...WORKTREE_PLACE.location,
        head: { branch: 'feature/x', headSha: PUSHED },
      },
    };
    const FIRST = { operationId: RUN, incarnation: 1, incarnationId: 'inc-1' };
    const at = (
      headSha: string | null,
      dirty = false,
      branch = 'feature/x',
    ) => ({
      branch,
      headSha,
      dirty,
    });

    it('refuses a first incarnation that can’t run at exactly the pushed head', async () => {
      for (const options of [
        { checkouts: [at(PUSHED, false, 'main')] },
        { checkouts: [{ branch: null, headSha: PUSHED, dirty: false }] },
        { checkouts: [at(null)] },
        { checkouts: [at(OLDER, true)] },
        { checkouts: [at(PUSHED, true)] },
        {
          checkouts: [at(OLDER)],
          pull: { ok: false as const, error: 'refused' as const, message: 'x' },
        },
        { checkouts: [at(OLDER), at('c'.repeat(40))] },
        { checkouts: [at(OLDER), at(PUSHED, true)] },
        { checkouts: [at(OLDER), at(PUSHED, false, 'other')] },
        { gitSessionId: null, status: 'READY' },
      ]) {
        const w = world(options);
        expect(await w.hosts.wake(FIRST, PINNED_PLACE)).toMatchObject({
          ok: false,
          error: 'refused',
        });
      }
      const dirty = world({ checkouts: [at(OLDER, true)] });
      await dirty.hosts.wake(FIRST, PINNED_PLACE);
      expect(dirty.pulls).toEqual([]);
      expect(
        await world({ checkouts: [null] }).hosts.wake(FIRST, PINNED_PLACE),
      ).toMatchObject({ ok: false, error: 'transient' });
      expect(
        await world({
          checkouts: [at(OLDER)],
          pull: { ok: false, error: 'transient', message: 'running' },
        }).hosts.wake(FIRST, PINNED_PLACE),
      ).toMatchObject({ ok: false, error: 'transient' });
      expect(
        await world({ checkouts: [at(OLDER), null] }).hosts.wake(
          FIRST,
          PINNED_PLACE,
        ),
      ).toMatchObject({ ok: false, error: 'transient' });
    });

    it('holds a later incarnation that starts the run to the pushed head', async () => {
      for (const options of [
        { checkouts: [at(OLDER, true)] },
        { checkouts: [at(PUSHED, true)] },
        {
          checkouts: [at(OLDER)],
          pull: { ok: false as const, error: 'refused' as const, message: 'x' },
        },
      ])
        expect(
          await world(options).hosts.wake(REF, PINNED_PLACE),
        ).toMatchObject({ ok: false, error: 'refused' });
    });
  });

  it('settles only the worktree claim its own wake admitted', async () => {
    const WORKTREE = {
      id: 7,
      userId: 42,
      runnable: true,
      sandboxId: 'sbx-wt',
      gitSessionId: 'git-1',
      lifecycleRevision: 3,
      ownerOrganization: null,
      mount: 'app',
      repositories: ['acme/app'],
      rootRepoId: 'repo-1',
    };
    function store(
      admission: Awaited<ReturnType<CloudRunWorktreeClaimStore['admit']>>,
      marked = true,
    ) {
      const calls: string[] = [];
      const claimStore: CloudRunWorktreeClaimStore = {
        admit: async (request) => {
          calls.push(`admit ${request.kind} ${request.idempotencyKey}`);
          return admission;
        },
        mark: async (_worktree, claimId) => {
          calls.push(`mark ${claimId}`);
          return marked;
        },
        settle: async (_worktree, claimId) => {
          calls.push(`settle ${claimId}`);
          return true;
        },
      };
      return { claimed: cloudRunWorktreeClaim(claimStore), calls };
    }
    const wake = async () => 'woken';
    const admitted = store({ kind: 'admitted', claim: { id: 'c-1' } });
    expect(await admitted.claimed(WORKTREE, 'cloud-run:inc-2', wake)).toEqual({
      ok: true,
      value: 'woken',
    });
    expect(admitted.calls).toEqual([
      'admit files cloud-run:inc-2',
      'mark c-1',
      'settle c-1',
    ]);
    const replayed = store({ kind: 'replayed', claim: { id: 'c-1' } });
    expect(await replayed.claimed(WORKTREE, 'cloud-run:inc-2', wake)).toEqual({
      ok: true,
      value: 'woken',
    });
    expect(replayed.calls).toEqual(['admit files cloud-run:inc-2', 'mark c-1']);
    const dropped = store({ kind: 'admitted', claim: { id: 'c-2' } }, false);
    const woke = jest.fn(wake);
    expect(await dropped.claimed(WORKTREE, 'cloud-run:inc-3', woke)).toEqual({
      ok: false,
      reason: 'stale-lifecycle',
    });
    expect(woke).not.toHaveBeenCalled();
    expect(dropped.calls).toEqual([
      'admit files cloud-run:inc-3',
      'mark c-2',
      'settle c-2',
    ]);
    const refusedClaim = store({ kind: 'refused', reason: 'archiving' });
    expect(
      await refusedClaim.claimed(WORKTREE, 'cloud-run:inc-4', wake),
    ).toEqual({ ok: false, reason: 'archiving' });
    expect(refusedClaim.calls).toEqual(['admit files cloud-run:inc-4']);
  });
});
