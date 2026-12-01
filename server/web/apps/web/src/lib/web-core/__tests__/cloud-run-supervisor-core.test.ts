// CAN-6619 (cloud pipelines CP-19) part 2: the run supervisor's Core port.
// A cloud run's sandbox is created per incarnation with the run's id, size,
// person's billing profile and the pinned runner layer; Core's answers fold
// into the supervisor's outcomes (the account limit queues the run, a 4xx
// refusal is permanent, anything else is transient); and the runner process
// starts keyed by the incarnation, with its activation only in the
// environment, moved to the runner's stdin and out of the environment its
// steps inherit, which the real launch script is run to show.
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
import type { CloudCoreSandboxDetail } from '@/lib/cloud/core-wire';
import {
  CLOUD_RUN_ACTIVATION_CHUNK_LENGTH,
  CLOUD_RUN_ACTIVATION_ENV_PREFIX,
  CLOUD_RUN_RUNNER_LAYER_ROOT,
  cloudRunActivationEnv,
  cloudRunBranchName,
  cloudRunCheckoutDir,
  cloudRunDataDir,
  cloudRunLaunchScript,
  createCloudRunSupervisorCore,
  CLOUD_RUN_CHAT_RESERVE_BYTES,
  cloudRunChatReserveBytes,
  CLOUD_RUN_LAYER_INSTALL_SCRIPT,
  CLOUD_RUN_LAYER_OWNER_TYPE,
  cloudRunHostedLayerDir,
  type CloudRunHostSandboxes,
  type CloudRunPlacement,
} from '../cloud-run-supervisor-core';
import { readCloudRunRunnerLayer } from '../cloud-run-runner-layer';
import { cloudRunPlacements } from '../cloud-run-supervisor-placement';
import {
  cloudRunCoworkWakeChatQuery,
  cloudRunWorktreeClaim,
  createCloudRunHostSandboxes,
  cloudRunCheckoutPull,
  type CloudRunHostSandboxSource,
  type CloudRunWorktreeClaimStore,
  type HostCheckout,
} from '../cloud-run-host-sandboxes';

const GIB = 1024 * 1024 * 1024;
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
    layer?: typeof LAYER | null;
    activation?: string;
    /** How Core answers a run's GitHub credential window (REG-3149). */
    github?: () => Promise<CoreRunGitHubCredentials>;
    /** Worktree and Cowork sandboxes (CAN-6672 part 3). */
    hosts?: CloudRunHostSandboxes;
    /** The sandbox's processes, as Core lists them. */
    processes?: readonly CoreSandboxProcess[];
    /** How Core answers a worktree window's close (CAN-6739). */
    closeGitHub?: () => Promise<void>;
    /** A layer install process as Core reads it; installed by default. */
    install?: (processId: string) => CoreSandboxProcess;
    now?: () => number;
    /** Records a run sandbox for billing (CAN-6881). */
    recordSandbox?: (
      ref: { operationId: string; incarnation: number },
      sandboxId: string,
    ) => Promise<void>;
  } = {},
) {
  const stops: Array<{ sandboxId: string; processId: string }> = [];
  /** A supervised process's state as Core reads it: a stop makes it STOPPING. */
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
    getSandbox: jest.fn(
      async (): Promise<CloudCoreSandboxDetail> => detail('READY'),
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
          ? (options.install?.(processId) ??
            processOf({
              processId,
              state: 'EXITED',
              exitCode: 0,
              ownerType: CLOUD_RUN_LAYER_OWNER_TYPE,
            }))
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
        // Core's pages, two processes each, so a read follows the cursor.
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
        await options.closeGitHub?.();
      },
    ),
  };
  const port = createCloudRunSupervisorCore({
    core,
    placement: async () =>
      options.placement === undefined ? PLACEMENT : options.placement,
    runnerLayer: () => (options.layer === undefined ? LAYER : options.layer),
    activation: async () =>
      options.activation ??
      '{"kind":"activation","relay":{"token":"t0k3n-value"}}',
    ...(options.hosts === undefined ? {} : { hosts: options.hosts }),
    sleep: async () => undefined,
    ...(options.now === undefined ? {} : { now: options.now }),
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
    // A run that recorded no size takes Core's default.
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
    // A record that fails leaves the create unanswered: retried, Core answers
    // the same sandbox and the record lands.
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

  it('pins an incarnation’s placement once, so its retries and teardown never look it up again', async () => {
    const h = harness();
    const placed = await h.port.place(REF);
    expect(placed).toEqual({
      ok: true,
      placement: {
        coreContextAccountId: 'acct-1',
        coreBillingProfileId: 'bp-1',
        vcpus: 4,
        memoryBytes: null,
        runnerLayer: LAYER,
      },
    });
    if (!placed.ok || placed.placement === undefined)
      throw new Error('Not placed.');
    // The layer rolls out and the person leaves: the pinned incarnation is
    // created, read and torn down as it was placed.
    const moved = harness({
      placement: null,
      layer: {
        digest: `sha256:${'b'.repeat(64)}`,
        url: 'https://elsewhere/layer.tar.gz',
      },
    });
    const pinned = { ...REF, placement: placed.placement };
    expect(await moved.port.createSandbox(pinned)).toEqual({
      ok: true,
      sandboxId: 'sbx-1',
    });
    expect(moved.creates[0]).toMatchObject({
      account: 'acct-1',
      request: { runnerLayer: LAYER },
    });
    expect(await moved.port.deleteSandbox(pinned, 'sbx-1')).toEqual({
      ok: true,
    });
    expect(moved.deletes).toEqual(['sbx-1']);
    // With nothing pinned and no person, a teardown goes on: Core's orphan
    // sweep deletes what no RUN lease holds.
    expect(await moved.port.deleteSandbox(REF, 'sbx-1')).toEqual({ ok: true });
    // Placing needs a layer and a person.
    expect(await moved.port.place(REF)).toMatchObject({
      ok: false,
      error: 'refused',
    });
    expect(await harness({ layer: null }).port.place(REF)).toMatchObject({
      ok: false,
      error: 'transient',
    });
  });

  it('folds Core’s answers into the supervisor’s outcomes', async () => {
    const answer = async (error: unknown) => {
      const h = harness();
      h.core.createRunSandbox.mockRejectedValueOnce(error);
      return h.port.createSandbox(REF);
    };
    expect(
      await answer(new CoreApiError(429, 'limit', 'RUN_SANDBOX_LIMIT_REACHED')),
    ).toMatchObject({
      ok: false,
      error: 'limit',
    });
    expect(
      await answer(
        new CoreApiError(409, 'no image', 'RUN_SANDBOX_IMAGE_UNAVAILABLE'),
      ),
    ).toMatchObject({
      ok: false,
      error: 'refused',
    });
    expect(
      await answer(new CoreApiError(400, 'bad', 'VALIDATION_FAILED')),
    ).toMatchObject({ error: 'refused' });
    // Any other 429, a 5xx, our own unreadable answer or no answer is transient.
    expect(await answer(new CoreApiError(429, 'busy'))).toMatchObject({
      error: 'transient',
    });
    expect(
      await answer(new CoreApiError(409, 'not ready', 'SANDBOX_NOT_READY')),
    ).toMatchObject({
      error: 'transient',
    });
    expect(await answer(new CoreApiError(503, 'down'))).toMatchObject({
      error: 'transient',
    });
    expect(await answer(new CoreApiError(502, 'unreadable'))).toMatchObject({
      error: 'transient',
    });
    expect(await answer(new TypeError('fetch failed'))).toMatchObject({
      error: 'transient',
    });
    // No pinned layer: nothing is created and the run waits.
    const unpinned = harness({ layer: null });
    expect(await unpinned.port.createSandbox(REF)).toMatchObject({
      ok: false,
      error: 'transient',
    });
    expect(unpinned.creates).toEqual([]);
    // No person to bill: refused for good.
    const unplaced = harness({ placement: null });
    expect(await unplaced.port.createSandbox(REF)).toMatchObject({
      ok: false,
      error: 'refused',
    });
  });

  it('reads Core’s sandbox status as the supervisor’s sandbox state', async () => {
    const h = harness();
    const states: Record<string, string> = {};
    for (const status of [
      'PENDING',
      'MATERIALIZING',
      'STARTING',
      'READY',
      'FAILED',
      'STOPPING',
      'STOPPED',
      'DELETED',
      'NEW',
    ]) {
      h.core.getSandbox.mockResolvedValueOnce(detail(status));
      states[status] = await h.port.sandboxState(REF, 'sbx-1');
    }
    expect(states).toEqual({
      PENDING: 'starting',
      MATERIALIZING: 'starting',
      STARTING: 'starting',
      READY: 'ready',
      FAILED: 'failed',
      STOPPING: 'gone',
      STOPPED: 'gone',
      DELETED: 'gone',
      NEW: 'unknown',
    });
    h.core.getSandbox.mockRejectedValueOnce(new CoreApiError(404, 'gone'));
    expect(await h.port.sandboxState(REF, 'sbx-1')).toBe('gone');
    // Any other failure is for the supervisor to read as unknown.
    h.core.getSandbox.mockRejectedValueOnce(new CoreApiError(503, 'down'));
    await expect(h.port.sandboxState(REF, 'sbx-1')).rejects.toThrow('down');
  });

  it('reads Core’s process record as the supervisor’s process state', async () => {
    const h = harness();
    const read = async (patch: Partial<CoreSandboxProcess>) => {
      h.core.getSandboxProcess.mockResolvedValueOnce(processOf(patch));
      return h.port.processState(REF, 'sbx-1', 'proc-1');
    };
    expect(await read({ state: 'RUNNING', deadlineWarned: true })).toEqual({
      state: 'running',
      deadlineWarned: true,
    });
    expect(await read({ state: 'EXITED', cause: 'crash' })).toEqual({
      state: 'ended',
      cause: 'crash',
    });
    expect(await read({ state: 'LOST', cause: 'provider_stop' })).toEqual({
      state: 'ended',
      cause: 'provider_stop',
    });
    expect(await read({ state: 'LOST', cause: null })).toEqual({
      state: 'ended',
      cause: 'daemon_lost',
    });
    expect(await read({ state: 'EXITED', cause: 'deadline' })).toEqual({
      state: 'ended',
      cause: 'deadline',
    });
    expect(
      await read({
        state: 'FAILED',
        errorCode: 'SANDBOX_PROCESS_START_UNCONFIRMED',
      }),
    ).toEqual({
      state: 'ended',
      cause: 'start_failed',
    });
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

  it('refuses an activation whose start Core could not forward', async () => {
    const h = harness({ activation: 'x'.repeat(60_000) });
    expect(await h.port.startProcess(REF, 'sbx-1')).toMatchObject({
      ok: false,
      error: 'refused',
    });
    expect(h.starts).toEqual([]);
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
    // Core stores and logs the command and args, so neither carries it.
    expect(JSON.stringify(start?.request.args)).not.toContain('t0k3n');
    expect(start?.request.command).not.toContain('t0k3n');
  });

  it('splits a long activation into Core’s variable limit, and refuses one too long', () => {
    const long = 'x'.repeat(CLOUD_RUN_ACTIVATION_CHUNK_LENGTH * 2 + 5);
    const env = cloudRunActivationEnv(long);
    expect(Object.keys(env ?? {})).toEqual(
      ['0', '1', '2'].map((i) => `${CLOUD_RUN_ACTIVATION_ENV_PREFIX}${i}`),
    );
    expect(Object.values(env ?? {}).join('')).toBe(long);
    expect(
      Object.values(env ?? {}).every((value) => value.length <= 8192),
    ).toBe(true);
    expect(
      cloudRunActivationEnv(
        'x'.repeat(CLOUD_RUN_ACTIVATION_CHUNK_LENGTH * 48 + 1),
      ),
    ).toBeNull();
    expect(cloudRunActivationEnv('')).toBeNull();
    // A pair split by the boundary stays whole in one chunk.
    const emoji = `${'a'.repeat(CLOUD_RUN_ACTIVATION_CHUNK_LENGTH - 1)}\u{1F600}tail`;
    const split = Object.values(cloudRunActivationEnv(emoji) ?? {});
    expect(split.join('')).toBe(emoji);
    expect(split.every((chunk) => chunk.isWellFormed())).toBe(true);
  });

  it('runs the launch script: the runner replaces the launch shell, reads the activation on stdin and its environment no longer holds it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-run-launch-'));
    try {
      // A stand-in runner that records its pid, stdin, args and environment.
      const runner = join(dir, 'pipeline-runner');
      writeFileSync(
        runner,
        // Its recorded environment where the kernel shows it (Linux), and
        // what it inherited elsewhere.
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
      // The runner is the process the launch started: no shell that still
      // holds the chunks in its recorded environment outlives the launch.
      expect(readFileSync(join(dir, 'pid'), 'utf8').trim()).toBe(
        String(launched.pid),
      );
      expect(readFileSync(join(dir, 'stdin'), 'utf8')).toBe(activation);
      // Its stdin is a pipe, which a step cannot read again through
      // /proc/<runner>/fd/0 once the runner drained it.
      expect(readFileSync(join(dir, 'stdin-kind'), 'utf8').trim()).toBe('pipe');
      expect(
        readFileSync(join(dir, 'args'), 'utf8').split('\n').slice(0, 2),
      ).toEqual(['relay', '--activation']);
      expect(readFileSync(join(dir, 'env'), 'utf8')).not.toContain(
        CLOUD_RUN_ACTIVATION_ENV_PREFIX,
      );
      expect(readFileSync(join(dir, 'env'), 'utf8')).not.toContain('ssss');
      expect(script).not.toContain('ssss');
      // A run with a recorded size hands the runner its memory budget
      // (part 9).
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
      // A digest that does not name the artifact.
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
      // The recorded size's memory is the runner's budget (part 9).
      memoryBytes: 17179869184,
    });
    await placements(RUN);
    expect(accountOf).toHaveBeenCalledTimes(1);
    expect(accountOf).toHaveBeenCalledWith(42);
    // A run without a person gets no placement.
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
    // A place the run doesn't own a sandbox in waits for part 3.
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

  it('opens the run’s GitHub window for its repositories before the runner starts, in the root checkout', async () => {
    const h = harness({ placement: FOLDER });
    expect(await h.port.startProcess(REF, 'sbx-1')).toEqual({
      ok: true,
      processId: 'proc-1',
    });
    expect(h.opens).toEqual([
      {
        account: 'acct-1',
        sandboxId: 'sbx-1',
        request: {
          runId: RUN,
          incarnationId: 'inc-2',
          repositories: ['acme/app', 'acme/lib'],
        },
      },
    ]);
    const request = h.starts[0]?.request;
    // The window's environment, never a token, reaches the runner's steps.
    expect(request?.env).toMatchObject({
      GH_TOKEN: 'canopy-run-placeholder',
      GH_PROMPT_DISABLED: '1',
      GIT_TERMINAL_PROMPT: '0',
    });
    expect(request?.args?.[1]).toContain(
      '--checkout "/vercel/sandbox/workspace"',
    );
    // A global run opens none and works in its scratch checkout.
    const global = harness();
    await global.port.startProcess(REF, 'sbx-1');
    expect(global.opens).toEqual([]);
    expect(global.starts[0]?.request.env).not.toHaveProperty('GH_TOKEN');
    expect(cloudRunCheckoutDir(undefined)).toBe(
      '/vercel/sandbox/.canopy-run/checkout',
    );
  });

  it('starts without a window Core won’t open, and asks again for one it couldn’t yet', async () => {
    for (const code of [
      'RUN_GITHUB_CREDENTIALS_DISABLED',
      'RUN_GITHUB_CREDENTIALS_NOT_ALLOWED',
      'RUN_GITHUB_REPOSITORY_UNAVAILABLE',
    ]) {
      const h = harness({
        placement: FOLDER,
        github: () => Promise.reject(new CoreApiError(403, 'no', code)),
      });
      expect(await h.port.startProcess(REF, 'sbx-1')).toEqual({
        ok: true,
        processId: 'proc-1',
      });
      expect(h.starts[0]?.request.env).not.toHaveProperty('GH_TOKEN');
    }
    for (const error of [
      new CoreApiError(409, 'not ready', 'RUN_SANDBOX_NOT_READY'),
      new CoreApiError(502, 'no token', 'RUN_GITHUB_CREDENTIALS_UNAVAILABLE'),
      new CoreApiError(409, 'busy', 'RUN_GITHUB_CREDENTIALS_CONFLICT'),
      new Error('socket hang up'),
    ]) {
      const h = harness({
        placement: FOLDER,
        github: () => Promise.reject(error),
      });
      expect(await h.port.startProcess(REF, 'sbx-1')).toMatchObject({
        ok: false,
        error: 'transient',
      });
      expect(h.starts).toEqual([]);
    }
  });

  it('works in the root repository that holds every other of a multi-repository project', () => {
    const checkout = {
      templateProjectId: '00000000-0000-4000-8000-0000000000d1',
      repository: 'acme/app',
      installationId: '42',
      baseRef: 'main',
      baseSha: 'a'.repeat(40),
    };
    const at = (...mounts: string[]): string | null =>
      cloudRunCheckoutDir({
        kind: 'project',
        projectId: '00000000-0000-4000-8000-0000000000a1',
        templateId: '00000000-0000-4000-8000-0000000000c1',
        checkouts: mounts.map((mountPath) => ({ ...checkout, mountPath })),
      });
    expect(at('app')).toBe('/vercel/sandbox/app');
    // A manifest project's root holds its children.
    expect(at('workspace', 'workspace/repos/lib')).toBe(
      '/vercel/sandbox/workspace',
    );
    // A combined project has no root repository to work in.
    expect(at('workspace/repos/app', 'workspace/repos/lib')).toBeNull();
    // Sibling mounts have no folder that holds them all.
    expect(at('app', 'lib')).toBeNull();
  });

  it('gives a folder run’s steps the window’s placeholder as gh’s own configuration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-run-gh-'));
    try {
      const runner = join(dir, 'pipeline-runner');
      writeFileSync(runner, `#!/bin/sh\nenv > "${dir}/env"\ncat > /dev/null\n`);
      chmodSync(runner, 0o755);
      const env = cloudRunActivationEnv('{"kind":"activation"}') ?? {};
      const script = cloudRunLaunchScript(Object.keys(env).length)
        .replaceAll(`${CLOUD_RUN_RUNNER_LAYER_ROOT}/pipeline-runner`, runner)
        .replaceAll('/vercel/sandbox', dir);
      const launched = spawnSync('/bin/bash', ['-c', script], {
        env: {
          NODE_ENV: 'test',
          PATH: '/usr/bin:/bin',
          GH_TOKEN: 'canopy-run-placeholder',
          GH_PROMPT_DISABLED: '1',
          GIT_TERMINAL_PROMPT: '0',
          ...env,
        },
      });
      expect(launched.status).toBe(0);
      const seen = readFileSync(join(dir, 'env'), 'utf8').split('\n');
      // The executor keeps inherited *_TOKEN variables from steps, so the
      // runner gets gh's configuration folder instead, and no GH_TOKEN.
      expect(seen).toContain(`GH_CONFIG_DIR=${dir}/.canopy-run/gh`);
      expect(seen).toContain('GH_PROMPT_DISABLED=1');
      expect(seen.some((line) => line.startsWith('GH_TOKEN='))).toBe(false);
      expect(readFileSync(join(dir, '.canopy-run/gh/hosts.yml'), 'utf8')).toBe(
        'github.com:\n    oauth_token: canopy-run-placeholder\n    git_protocol: https\n',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
    // A closed one is not the run's any more: it starts without one.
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

  it('places a run where its start pinned it, and none whose place can’t be read', async () => {
    const location = FOLDER.location;
    const placements = cloudRunPlacements({
      operation: async (id) => ({
        initiatorId: 'user:5b1e7c9a-0000-4000-8000-000000000001',
        startParams:
          id === RUN ? { location } : { location: { kind: 'elsewhere' } },
      }),
      userIdOf: async () => 42,
      accountOf: async () => ({
        coreContextAccountId: 'acct-9',
        coreBillingProfileId: 'bp-9',
      }),
    });
    expect(await placements(RUN)).toMatchObject({ location });
    expect(await placements('7a0e9f3c-1111-4222-8333-444455556666')).toBeNull();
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
    // The worktree's sandbox is billed as the worktree's, never the run's
    // (CAN-6881).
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
    // A worktree the run's person can't reach any more places nothing.
    const gone = harness({
      placement: IN_WORKTREE,
      hosts: hosts({ mount: async () => null }).port,
    });
    expect(await gone.port.place(REF)).toMatchObject({
      ok: false,
      error: 'refused',
    });
    // Without the host port, such a run has nowhere to go.
    const unhosted = harness({ placement: IN_WORKTREE });
    expect(await unhosted.port.createSandbox(REF)).toMatchObject({
      ok: false,
      error: 'refused',
    });
  });

  it('starts the runner beside the chats: its layer installed first, its own data folder, a chat’s share of memory kept', async () => {
    const h = harness({ placement: IN_WORKTREE, hosts: hosts().port });
    const placed = await h.port.place(REF);
    if (!placed.ok || placed.placement === undefined)
      throw new Error('Not placed.');
    const pinned = { ...REF, placement: placed.placement };
    expect(await h.port.startProcess(pinned, 'sbx-worktree')).toEqual({
      ok: true,
      processId: 'proc-1',
    });
    // The layer installs in a process of its own, with no environment,
    // before the runner's process holds any activation or credential.
    const [install, runner] = h.starts.map((start) => start.request);
    expect(install).toEqual({
      idempotencyKey: 'inc-2.layer.0',
      command: '/bin/bash',
      args: [
        '-c',
        CLOUD_RUN_LAYER_INSTALL_SCRIPT,
        'cloud-run-layer',
        LAYER.digest,
        LAYER.url,
      ],
      ownerType: CLOUD_RUN_LAYER_OWNER_TYPE,
      ownerId: 'inc-2',
      leaseTtlMs: expect.any(Number),
    });
    // Its runner is the incarnation's, in a sandbox other incarnations share.
    expect(runner).toMatchObject({
      ownerType: 'canopy_cloud_run',
      ownerId: 'inc-2',
    });
    const script = runner?.args?.[1] ?? '';
    expect(runner?.args).toHaveLength(2);
    expect(script).toContain(
      `"${cloudRunHostedLayerDir(LAYER.digest) ?? ''}/pipeline-runner" relay`,
    );
    expect(script).not.toContain('curl');
    expect(script).not.toContain(LAYER.url);
    // The run's data folder, the same on every incarnation (the handoff's
    // state paths are absolute), emptied before the runner starts.
    expect(script).toContain(
      `--data "/vercel/sandbox/.canopy-run/${RUN}/data"`,
    );
    expect(script).toContain(
      `mv "/vercel/sandbox/.canopy-run/${RUN}/data" "$retired"`,
    );
    expect(cloudRunDataDir(IN_WORKTREE.location, '../x')).toBeNull();
    expect(script).toContain('--checkout "/vercel/sandbox/app"');
    // Without Core's size the recorded 8 GiB stands in: an eighth kept
    // free for the chats of what the machine has available, the rest the
    // steps' budget.
    expect(script).toContain(
      `--memory-budget ${String(7 * GIB)} --chat-reserve ${String(GIB)}`,
    );
    // A worktree with no GitHub repositories opens no run GitHub window.
    expect(h.opens).toEqual([]);
    // The sandbox's own size, as Core states it, wins over the run's
    // recorded one: a 2-vCPU Cowork sandbox (4 GiB) keeps 512 MiB for its
    // chats, so a step can start beside them (with a fixed 2 GiB it waited
    // for memory forever in staging); a 16 GiB one keeps the whole 2 GiB.
    for (const [memoryBytes, budget, reserve] of [
      [4 * GIB, 3.5 * GIB, 0.5 * GIB],
      [16 * GIB, 14 * GIB, CLOUD_RUN_CHAT_RESERVE_BYTES],
    ] as const) {
      const sized = harness({
        placement: IN_WORKTREE,
        hosts: hosts({
          wake: async () => ({
            ok: true,
            sandboxId: 'sbx-worktree',
            memoryBytes,
          }),
        }).port,
      });
      const sizedPlaced = await sized.port.place(REF);
      if (!sizedPlaced.ok || sizedPlaced.placement === undefined)
        throw new Error('Not placed.');
      await sized.port.startProcess(
        { ...REF, placement: sizedPlaced.placement },
        'sbx-worktree',
      );
      expect(sized.starts[1]?.request.args?.[1]).toContain(
        `--memory-budget ${String(budget)} --chat-reserve ${String(reserve)}`,
      );
    }
    expect(cloudRunChatReserveBytes(4 * GIB)).toBe(0.5 * GIB);
    expect(cloudRunChatReserveBytes(64 * GIB)).toBe(
      CLOUD_RUN_CHAT_RESERVE_BYTES,
    );
  });

  it('wakes the place again on every start, so an expired session is renewed before the retry', async () => {
    const host = hosts();
    const h = harness({ placement: IN_WORKTREE, hosts: host.port });
    const placed = await h.port.place(REF);
    if (!placed.ok || placed.placement === undefined)
      throw new Error('Not placed.');
    const pinned = { ...REF, placement: placed.placement };
    // Core still says READY, but the provider session expired: the start
    // is refused for now.
    h.core.startSandboxProcess.mockRejectedValueOnce(
      new CoreApiError(409, 'expired', 'SANDBOX_SESSION_EXPIRED'),
    );
    expect(await h.port.startProcess(pinned, 'sbx-worktree')).toMatchObject({
      ok: false,
      error: 'transient',
    });
    expect(await h.port.startProcess(pinned, 'sbx-worktree')).toEqual({
      ok: true,
      processId: 'proc-1',
    });
    // One wake per attempt, each before anything starts in the sandbox.
    expect(host.woken).toEqual(['inc-2', 'inc-2']);
    // A place whose sandbox changed meanwhile starts nothing.
    const moved = harness({
      placement: IN_WORKTREE,
      hosts: hosts({
        wake: async () => ({ ok: true, sandboxId: 'sbx-recovered' }),
      }).port,
    });
    expect(await moved.port.startProcess(pinned, 'sbx-worktree')).toMatchObject(
      { ok: false, error: 'refused' },
    );
    expect(moved.starts).toEqual([]);
  });

  it('reads a long-lived shared sandbox’s process history only back to the incarnation’s placement', async () => {
    const PLACED = Date.parse('2026-11-13T10:00:00.000Z');
    // Thousands of ended records from earlier runs, as Core keeps them.
    const history = Array.from({ length: 6000 }, (_, index) =>
      processOf({
        processId: `proc-old-${String(index)}`,
        state: 'EXITED',
        exitCode: 0,
        ownerType:
          index % 2 === 0 ? 'canopy_cloud_run' : CLOUD_RUN_LAYER_OWNER_TYPE,
        ownerId: `run-${String(index)}.1`,
        createdAt: new Date(PLACED - 86_400_000 - index * 1000).toISOString(),
      }),
    );
    const h = harness({
      placement: IN_WORKTREE,
      hosts: hosts().port,
      processes: history,
      now: () => PLACED,
    });
    const placed = await h.port.place(REF);
    if (!placed.ok || placed.placement === undefined)
      throw new Error('Not placed.');
    expect(placed.placement).toMatchObject({
      placedAt: '2026-11-13T10:00:00.000Z',
    });
    const pinned = { ...REF, placement: placed.placement };
    expect(await h.port.startProcess(pinned, 'sbx-worktree')).toEqual({
      ok: true,
      processId: 'proc-1',
    });
    // The first page already reaches back past the placement.
    expect(h.core.listSandboxProcesses).toHaveBeenCalledTimes(1);
    expect(h.starts.map((start) => start.request.idempotencyKey)).toEqual([
      'inc-2.layer.0',
      'inc-2',
    ]);
    // A teardown with no recorded process reads it the same way.
    expect(await h.port.deleteSandbox(pinned, 'sbx-worktree', null)).toEqual({
      ok: true,
    });
    expect(h.core.listSandboxProcesses).toHaveBeenCalledTimes(2);
    // A record a little older than the placement on our clock is still
    // read: Core's clock may be behind.
    const skewed = harness({
      placement: IN_WORKTREE,
      hosts: hosts().port,
      now: () => PLACED,
      processes: [
        processOf({
          processId: 'proc-skew-1',
          state: 'EXITED',
          exitCode: 1,
          ownerType: CLOUD_RUN_LAYER_OWNER_TYPE,
          ownerId: 'inc-2',
          createdAt: new Date(PLACED - 60_000).toISOString(),
        }),
        processOf({
          processId: 'proc-skew-0',
          state: 'EXITED',
          exitCode: 1,
          ownerType: CLOUD_RUN_LAYER_OWNER_TYPE,
          ownerId: 'inc-2',
          createdAt: new Date(PLACED - 120_000).toISOString(),
        }),
        ...history.slice(0, 4),
      ],
    });
    const skewPlaced = await skewed.port.place(REF);
    if (!skewPlaced.ok || skewPlaced.placement === undefined)
      throw new Error('Not placed.');
    await skewed.port.startProcess(
      { ...REF, placement: skewPlaced.placement },
      'sbx-worktree',
    );
    // Both failed attempts were found: the next is the third.
    expect(skewed.starts[0]?.request.idempotencyKey).toBe('inc-2.layer.2');
  });

  it('waits for the layer install in flight, follows a failed one with the next, and gives up after three', async () => {
    const start = async (
      processes: readonly CoreSandboxProcess[],
      install?: (processId: string) => CoreSandboxProcess,
      now?: () => number,
    ) => {
      const h = harness({
        placement: IN_WORKTREE,
        hosts: hosts().port,
        processes,
        ...(install === undefined ? {} : { install }),
        ...(now === undefined ? {} : { now }),
      });
      const placed = await h.port.place(REF);
      if (!placed.ok || placed.placement === undefined)
        throw new Error('Not placed.');
      const outcome = await h.port.startProcess(
        { ...REF, placement: placed.placement },
        'sbx-worktree',
      );
      return { outcome, starts: h.starts.map((s) => s.request.idempotencyKey) };
    };
    const attempt = (n: number, patch: Partial<CoreSandboxProcess>) =>
      processOf({
        processId: `proc-inc-2.layer.${String(n)}`,
        ownerType: CLOUD_RUN_LAYER_OWNER_TYPE,
        ownerId: 'inc-2',
        ...patch,
      });
    // One in flight (a retry after a lost answer) is waited for.
    let reads = 0;
    const inFlight = await start([attempt(0, { state: 'RUNNING' })], (id) =>
      ++reads < 3
        ? processOf({ processId: id, state: 'RUNNING' })
        : processOf({ processId: id, state: 'EXITED', exitCode: 0 }),
    );
    expect(inFlight).toEqual({
      outcome: { ok: true, processId: 'proc-1' },
      starts: ['inc-2'],
    });
    // Another incarnation's or another run's install is not this one's.
    const others = await start([
      processOf({
        processId: 'proc-x',
        state: 'EXITED',
        exitCode: 0,
        ownerType: CLOUD_RUN_LAYER_OWNER_TYPE,
        ownerId: 'inc-1',
      }),
    ]);
    expect(others.starts).toEqual(['inc-2.layer.0', 'inc-2']);
    // A failed one is followed by the next attempt.
    const retried = await start([attempt(0, { state: 'EXITED', exitCode: 1 })]);
    expect(retried.starts).toEqual(['inc-2.layer.1', 'inc-2']);
    // One that fails again starts no runner, and is asked again.
    const failing = await start([], (id) =>
      processOf({ processId: id, state: 'EXITED', exitCode: 1 }),
    );
    expect(failing).toMatchObject({
      outcome: { ok: false, error: 'transient' },
      starts: ['inc-2.layer.0'],
    });
    // Three failed attempts give up.
    const spent = await start([
      attempt(2, { state: 'FAILED' }),
      attempt(1, { state: 'EXITED', exitCode: 1 }),
      attempt(0, { state: 'LOST' }),
    ]);
    expect(spent).toMatchObject({
      outcome: { ok: false, error: 'refused' },
      starts: [],
    });
    // One still installing past the wait is asked again later, no runner.
    let clock = 0;
    const slow = await start(
      [],
      (id) => processOf({ processId: id, state: 'RUNNING' }),
      () => (clock += 30_000),
    );
    expect(slow).toMatchObject({
      outcome: { ok: false, error: 'transient' },
      starts: ['inc-2.layer.0'],
    });
  });

  it('stops its runner at teardown and never deletes the sandbox', async () => {
    const h = harness({ placement: IN_WORKTREE, hosts: hosts().port });
    // Core acknowledges the stop before the runner exits, and the runner
    // checkpoints on TERM into the run's data folder, which the next
    // incarnation empties and reuses: teardown holds until it has ended.
    expect(
      await h.port.deleteSandbox(REF, 'sbx-worktree', 'proc-7'),
    ).toMatchObject({ ok: false, error: 'transient' });
    expect(h.stops).toEqual([
      { sandboxId: 'sbx-worktree', processId: 'proc-7' },
    ]);
    // Still STOPPING: asked again, it sends no second stop.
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
    // With no process recorded (a start whose answer was lost), the run's
    // live processes there are found by their owner and stopped; another
    // run's, a chat's or an ended one are left alone.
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
        // On Core's next page: the read follows every page.
        processOf({
          processId: 'proc-older',
          state: 'RUNNING',
          ownerType: 'canopy_cloud_run',
          ownerId: 'inc-2',
        }),
        // A newer incarnation's runner beside it, started while this
        // teardown was delayed: never this incarnation's to stop.
        processOf({
          processId: 'proc-newer-incarnation',
          state: 'RUNNING',
          ownerType: 'canopy_cloud_run',
          ownerId: 'inc-3',
        }),
        // The incarnation's layer install, still holding the install lock;
        // another incarnation's is its own teardown's.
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
    // Once all three have ended, the teardown is done.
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
    // Its repositories, once each, for the incarnation's runner, which is
    // started under the same owner with the window's environment.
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
    // Teardown closes the incarnation's window only once its runner ended,
    // so a checkpoint on TERM can still push.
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

  it('waits in line while another run in the worktree holds its GitHub window (CAN-6739)', async () => {
    const h = harness({
      placement: IN_WORKTREE,
      hosts: hosts({ repositories: async () => ['acme/web'] }).port,
      github: () =>
        Promise.reject(
          new CoreApiError(409, 'held', 'RUN_GITHUB_CREDENTIALS_CONFLICT'),
        ),
    });
    const placed = await h.port.place(REF);
    if (!placed.ok || placed.placement === undefined)
      throw new Error('Not placed.');
    // A wait, not a failed attempt: the run's start retries stay whole.
    expect(
      await h.port.startProcess(
        { ...REF, placement: placed.placement },
        'sbx-worktree',
      ),
    ).toMatchObject({ ok: false, error: 'limit' });
    expect(
      h.starts.filter(
        (start) => start.request.ownerType === 'canopy_cloud_run',
      ),
    ).toEqual([]);
  });

  it('treats a window that is gone or a newer incarnation’s as closed, and asks again otherwise (CAN-6739)', async () => {
    const teardown = async (error: Error) => {
      const h = harness({
        placement: IN_WORKTREE,
        hosts: hosts().port,
        closeGitHub: async () => {
          throw error;
        },
      });
      h.states.set('proc-7', 'EXITED');
      return h.port.deleteSandbox(REF, 'sbx-worktree', 'proc-7');
    };
    expect(
      await teardown(
        new CoreApiError(404, 'gone', 'RUN_GITHUB_CREDENTIALS_NOT_FOUND'),
      ),
    ).toEqual({ ok: true });
    expect(
      await teardown(
        new CoreApiError(409, 'newer', 'RUN_GITHUB_CREDENTIALS_RUN_MISMATCH'),
      ),
    ).toEqual({ ok: true });
    expect(
      await teardown(new CoreApiError(503, 'down', 'UNAVAILABLE')),
    ).toMatchObject({ ok: false, error: 'transient' });
  });

  it('runs a place with more repositories than one window covers without one (CAN-6739)', async () => {
    const many = Array.from({ length: 17 }, (_, index) => `acme/r${index}`);
    const h = harness({
      placement: IN_WORKTREE,
      hosts: hosts({ repositories: async () => many }).port,
    });
    const placed = await h.port.place(REF);
    if (!placed.ok || placed.placement === undefined)
      throw new Error('Not placed.');
    expect(
      await h.port.startProcess(
        { ...REF, placement: placed.placement },
        'sbx-worktree',
      ),
    ).toMatchObject({ ok: true });
    expect(h.opens).toEqual([]);
  });

  it('works in a Cowork project’s shared folder', () => {
    // The folder Core's shared sessions, and so the project's chats, work in.
    expect(cloudRunCheckoutDir({ kind: 'cowork', projectId: PROJECT })).toBe(
      '/vercel/sandbox/workspace',
    );
    expect(
      cloudRunCheckoutDir(
        { kind: 'worktree', projectId: PROJECT, worktreeId: WORKTREE },
        '../escape',
      ),
    ).toBeNull();
  });

  // The installer runs in Core's Linux sandboxes; it needs flock and
  // sha256sum, which macOS doesn't ship.
  (process.platform === 'linux' ? it : it.skip)(
    'installs the layer once, by digest, in its own script, and the runner starts from it',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cloud-run-hosted-'));
      try {
        // A layer with a stand-in runner, served as a file and checked by digest.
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
        // sudo is the caller's own in this test.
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
        // A layer whose digest doesn't match is never unpacked, and the failed
        // attempt leaves no scratch or staging folder behind.
        expect(install(`sha256:${'0'.repeat(64)}`).status).not.toBe(0);
        // Only the install lock, in the TMPDIR it was given.
        expect(readdirSync(join(dir, 'tmp'))).toEqual([
          'canopy-runner-layer.lock',
        ]);
        expect(
          existsSync(join(dir, 'layers'))
            ? readdirSync(join(dir, 'layers'))
            : [],
        ).toEqual([]);
        expect(install(digest).status).toBe(0);
        // Only the install lock, in the TMPDIR it was given.
        expect(readdirSync(join(dir, 'tmp'))).toEqual([
          'canopy-runner-layer.lock',
        ]);
        const layerDir = `${dir}/layers/sha256-${hex}`;
        expect(readFileSync(join(layerDir, '.layer-digest'), 'utf8')).toBe(
          digest,
        );
        // Another install finds it there and downloads nothing.
        rmSync(tarball);
        expect(install(digest).status).toBe(0);
        // The runner starts from the installed folder, with the reserve.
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
        // An incarnation that died left a running execution record there.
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
        // The runner starts on an empty folder at the same path, as a run
        // sandbox's own; nothing retired is left behind.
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
  const COWORK_PLACE = {
    coreContextAccountId: 'acct-1',
    location: { kind: 'cowork' as const, projectId: PROJECT },
  };

  function world(
    options: {
      status?: string;
      errorCode?: string | null;
      runnable?: boolean;
      gitSessionId?: string | null;
      chatSessionId?: string | null;
      spend?: string | null;
      claim?: string | null;
      /** The checkouts each read answers in turn (CAN-6869); the last repeats. */
      checkouts?: readonly (HostCheckout | null)[];
      pull?: Awaited<ReturnType<CloudRunHostSandboxSource['pull']>>;
      /** The sandbox's size as Core states it. */
      size?: { vcpus?: number; memoryMb?: number };
    } = {},
  ) {
    const wakes: string[] = [];
    const claims: string[] = [];
    const pulls: string[] = [];
    let reads = 0;
    const core = {
      getSandbox: jest.fn(
        async (): Promise<CloudCoreSandboxDetail> => ({
          ...detail(options.status ?? 'STOPPED'),
          errorCode: options.errorCode ?? null,
          ...options.size,
        }),
      ),
      listSessionFiles: jest.fn(
        async (
          _account: string,
          sessionId: string,
          request: { wake?: boolean },
        ) => {
          if (request.wake === true) wakes.push(sessionId);
          return { entries: [], truncated: false } as never;
        },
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
        chatSessionId:
          options.chatSessionId === undefined
            ? 'chat-1'
            : options.chatSessionId,
      }),
      spendRefusal: async () => options.spend ?? null,
      claimed: async (_worktree, key, wake) => {
        claims.push(key);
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
      wakes,
      claims,
      pulls,
    };
  }

  it('wakes a sleeping worktree through its Git session under the worktree’s claim', async () => {
    const w = world();
    expect(await w.hosts.wake(REF, WORKTREE_PLACE)).toEqual({
      ok: true,
      sandboxId: 'sbx-wt',
    });
    expect(w.claims).toEqual(['cloud-run:inc-2']);
    expect(w.wakes).toEqual(['git-1']);
    expect(await w.hosts.mount(WORKTREE_PLACE)).toBe('app');
    // Its GitHub repositories name its run's window (CAN-6739).
    expect(await w.hosts.repositories(WORKTREE_PLACE)).toEqual(['acme/app']);
    // READY may have outlived its provider session, which a process
    // start doesn't renew: it is woken through the session all the same.
    const awake = world({ status: 'READY' });
    expect(await awake.hosts.wake(REF, WORKTREE_PLACE)).toEqual({
      ok: true,
      sandboxId: 'sbx-wt',
    });
    expect(awake.wakes).toEqual(['git-1']);
    expect(awake.claims).toEqual(['cloud-run:inc-2']);
    // With no session to wake it through, a READY one is used as it is.
    const sessionless = world({ status: 'READY', gitSessionId: null });
    expect(await sessionless.hosts.wake(REF, WORKTREE_PLACE)).toEqual({
      ok: true,
      sandboxId: 'sbx-wt',
    });
    expect(sessionless.wakes).toEqual([]);
  });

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

    it('runs at the pushed head, fast-forwarding a worktree behind it', async () => {
      // Already there: nothing is pulled.
      const there = world({ checkouts: [at(PUSHED)] });
      expect(await there.hosts.wake(FIRST, PINNED_PLACE)).toEqual({
        ok: true,
        sandboxId: 'sbx-wt',
      });
      expect(there.pulls).toEqual([]);
      // Behind: one keyed fast-forward from GitHub, then exactly the head.
      const behind = world({ checkouts: [at(OLDER), at(PUSHED)] });
      expect(await behind.hosts.wake(FIRST, PINNED_PLACE)).toEqual({
        ok: true,
        sandboxId: 'sbx-wt',
      });
      expect(behind.pulls).toEqual([`cloud-run-head:inc-1 feature/x@${OLDER}`]);
      expect(behind.wakes).toEqual(['git-1']);
    });

    it('refuses a first incarnation that can’t run at exactly the pushed head', async () => {
      for (const options of [
        // Another branch, a detached HEAD, or no commit.
        { checkouts: [at(PUSHED, false, 'main')] },
        { checkouts: [{ branch: null, headSha: PUSHED, dirty: false }] },
        { checkouts: [at(null)] },
        // Uncommitted changes in the cloud worktree: never pulled over, and
        // never run as the pushed snapshot even at its head.
        { checkouts: [at(OLDER, true)] },
        { checkouts: [at(PUSHED, true)] },
        // A pull that can't fast-forward.
        {
          checkouts: [at(OLDER)],
          pull: { ok: false as const, error: 'refused' as const, message: 'x' },
        },
        // The branch moved on past the pushed head meanwhile.
        { checkouts: [at(OLDER), at('c'.repeat(40))] },
        // Written to while it pulled: not the pushed snapshot either.
        { checkouts: [at(OLDER), at(PUSHED, true)] },
        // The pull reached another branch (a rename meanwhile).
        { checkouts: [at(OLDER), at(PUSHED, false, 'other')] },
        // No Git session to sample the checkout or pull through.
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
      // A checkout that can't be read yet, or a pull still running, is
      // retried under the same key.
      expect(
        await world({ checkouts: [null] }).hosts.wake(FIRST, PINNED_PLACE),
      ).toMatchObject({ ok: false, error: 'transient' });
      expect(
        await world({
          checkouts: [at(OLDER)],
          pull: { ok: false, error: 'transient', message: 'running' },
        }).hosts.wake(FIRST, PINNED_PLACE),
      ).toMatchObject({ ok: false, error: 'transient' });
      // A checkout read that fails after a pull is unreadable, not moved:
      // the next attempt replays the pull and reads again.
      expect(
        await world({ checkouts: [at(OLDER), null] }).hosts.wake(
          FIRST,
          PINNED_PLACE,
        ),
      ).toMatchObject({ ok: false, error: 'transient' });
    });

    it('holds a later incarnation that starts the run to the pushed head', async () => {
      // Incarnation 2 with no stored handoff starts the run afresh: an
      // earlier one never ran its steps, so nothing it did is the run's.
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

    it('lets an incarnation resuming from its handoff go on from the run’s own commits', async () => {
      const RESUME = { ...REF, resumes: true };
      // Its own commits or uncommitted work moved the head: no pull.
      const dirty = world({ checkouts: [at(OLDER, true)] });
      expect(await dirty.hosts.wake(RESUME, PINNED_PLACE)).toMatchObject({
        ok: true,
      });
      expect(dirty.pulls).toEqual([]);
      // Clean and elsewhere: fast-forwarded when it can be, else as it is.
      const ahead = world({
        checkouts: [at(OLDER)],
        pull: { ok: false, error: 'refused', message: 'not fast-forward' },
      });
      expect(await ahead.hosts.wake(RESUME, PINNED_PLACE)).toMatchObject({
        ok: true,
      });
      expect(ahead.pulls).toEqual([`cloud-run-head:inc-2 feature/x@${OLDER}`]);
      // A run with no pinned head never reads its checkout.
      const unpinned = world({ checkouts: [at(OLDER, true, 'main')] });
      expect(await unpinned.hosts.wake(FIRST, WORKTREE_PLACE)).toMatchObject({
        ok: true,
      });
      expect(unpinned.pulls).toEqual([]);
    });

    it('posts a read lease’s conflict once more under a fresh key', async () => {
      const keys: string[] = [];
      const leaseConflict = new CoreApiError(
        409,
        'busy',
        'SANDBOX_LEASE_CONFLICT',
        { metadata: { blockingLeaseMode: 'READONLY' } },
      );
      const conflicting = (outcomes: readonly ('throw' | 'ok')[]) => ({
        postSessionGitPull: jest.fn(
          async (_a: string, _s: string, key: string) => {
            keys.push(key);
            if (outcomes[keys.length - 1] === 'throw') throw leaseConflict;
            return {
              id: 'op-1',
              type: 'PULL',
              status: 'SUCCEEDED',
              result: null,
              error: null,
            } as never;
          },
        ),
      });
      const expected = { branch: 'feature/x', headSha: OLDER };
      expect(
        await cloudRunCheckoutPull(
          conflicting(['throw', 'ok']),
          'acct-1',
          'git-1',
          'repo-1',
          expected,
          'k',
          () => 7,
        ),
      ).toEqual({ ok: true });
      expect(keys).toEqual(['k', 'k:retry:7']);
      // A second conflict, or a lease a chat's turn holds, is transient: the
      // next attempt pulls again.
      keys.length = 0;
      expect(
        await cloudRunCheckoutPull(
          conflicting(['throw', 'throw']),
          'acct-1',
          'git-1',
          'repo-1',
          expected,
          'k',
          () => 8,
        ),
      ).toMatchObject({ ok: false, error: 'transient' });
      const exclusive = {
        postSessionGitPull: jest.fn(async () => {
          throw new CoreApiError(409, 'busy', 'SANDBOX_LEASE_CONFLICT', {
            metadata: { blockingLeaseMode: 'HARNESS_TURN' },
          });
        }),
      };
      expect(
        await cloudRunCheckoutPull(
          exclusive,
          'acct-1',
          'git-1',
          'repo-1',
          expected,
          'k',
        ),
      ).toMatchObject({ ok: false, error: 'transient' });
      expect(exclusive.postSessionGitPull).toHaveBeenCalledTimes(1);
      // Core's other busy answers end on their own too.
      for (const code of [
        'SANDBOX_COMMAND_TERMINATION_PENDING',
        'SANDBOX_GITHUB_AUTH_CONFLICT',
      ]) {
        const busy = {
          postSessionGitPull: jest.fn(async () => {
            throw new CoreApiError(409, 'busy', code);
          }),
        };
        expect(
          await cloudRunCheckoutPull(
            busy,
            'acct-1',
            'git-1',
            'repo-1',
            expected,
            'k',
          ),
        ).toMatchObject({ ok: false, error: 'transient' });
      }
    });

    it('pulls again under a fresh key after a failure that may clear', async () => {
      const keys: string[] = [];
      const answers = ['GIT_FETCH_FAILED', 'SUCCEEDED'];
      const timedOut = ['TIMED_OUT', 'SUCCEEDED'];
      const core = {
        postSessionGitPull: jest.fn(
          async (_a: string, _s: string, key: string) => {
            keys.push(key);
            const answer = answers[keys.length - 1];
            return {
              id: `op-${keys.length}`,
              type: 'PULL',
              result: null,
              ...(answer === 'SUCCEEDED'
                ? { status: 'SUCCEEDED', error: null }
                : { status: 'FAILED', error: { code: answer } }),
            } as never;
          },
        ),
      };
      expect(
        await cloudRunCheckoutPull(
          core,
          'acct-1',
          'git-1',
          'repo-1',
          { branch: 'feature/x', headSha: OLDER },
          'cloud-run-head:inc-1',
          () => 9,
        ),
      ).toEqual({ ok: true });
      // Core keeps the first key's failure: the pull goes again under one
      // derived from it rather than replaying that failure.
      expect(keys).toEqual([
        'cloud-run-head:inc-1',
        'cloud-run-head:inc-1:retry:9',
      ]);
      // A receipt Core timed out is settled too: the pull goes again.
      keys.length = 0;
      const timing = {
        postSessionGitPull: jest.fn(
          async (_a: string, _s: string, key: string) => {
            keys.push(key);
            return {
              id: `op-${keys.length}`,
              type: 'PULL',
              result: null,
              status: timedOut[keys.length - 1],
              error: null,
            } as never;
          },
        ),
      };
      expect(
        await cloudRunCheckoutPull(
          timing,
          'acct-1',
          'git-1',
          'repo-1',
          { branch: 'feature/x', headSha: OLDER },
          'cloud-run-head:inc-1',
          () => 9,
        ),
      ).toEqual({ ok: true });
      expect(keys).toHaveLength(2);
    });

    it('pulls once per key and reads Core’s refusals', async () => {
      const posts: unknown[] = [];
      const core = (receipt: {
        status: string;
        error?: { code: string } | null;
      }) => ({
        postSessionGitPull: jest.fn(async (...args: unknown[]) => {
          posts.push(args);
          return {
            id: 'op-1',
            type: 'PULL',
            result: null,
            error: null,
            ...receipt,
          } as never;
        }),
      });
      const expected = { branch: 'feature/x', headSha: OLDER };
      expect(
        await cloudRunCheckoutPull(
          core({ status: 'SUCCEEDED' }),
          'acct-1',
          'git-1',
          'repo-1',
          expected,
          'cloud-run-head:inc-1',
        ),
      ).toEqual({ ok: true });
      expect(posts[0]).toEqual([
        'acct-1',
        'git-1',
        'cloud-run-head:inc-1',
        {
          repoId: 'repo-1',
          expectedHeadSha: OLDER,
          expectedBranch: 'feature/x',
        },
        { wake: true, waitMs: 20_000 },
      ]);
      expect(
        await cloudRunCheckoutPull(
          core({ status: 'RUNNING' }),
          'acct-1',
          'git-1',
          'repo-1',
          expected,
          'k',
        ),
      ).toMatchObject({ ok: false, error: 'transient' });
      expect(
        await cloudRunCheckoutPull(
          core({
            status: 'FAILED',
            error: { code: 'GIT_PULL_NOT_FAST_FORWARD' },
          }),
          'acct-1',
          'git-1',
          'repo-1',
          expected,
          'k',
        ),
      ).toMatchObject({ ok: false, error: 'refused' });
      expect(
        await cloudRunCheckoutPull(
          core({ status: 'FAILED', error: { code: 'SANDBOX_NOT_READY' } }),
          'acct-1',
          'git-1',
          'repo-1',
          expected,
          'k',
        ),
      ).toMatchObject({ ok: false, error: 'transient' });
    });
  });

  it('wakes a Cowork project’s sandbox through its newest chat', async () => {
    const w = world();
    expect(await w.hosts.wake(REF, COWORK_PLACE)).toEqual({
      ok: true,
      sandboxId: 'sbx-cowork',
    });
    expect(w.wakes).toEqual(['chat-1']);
    expect(await w.hosts.mount(COWORK_PLACE)).toBeNull();
    expect(await w.hosts.repositories(COWORK_PLACE)).toEqual([]);
    // The wake reports the sandbox's memory as Core states its size: its
    // memory, else 2 GiB per vCPU.
    expect(
      await world({ size: { vcpus: 2 } }).hosts.wake(REF, COWORK_PLACE),
    ).toEqual({ ok: true, sandboxId: 'sbx-cowork', memoryBytes: 4 * GIB });
    expect(
      await world({ size: { vcpus: 2, memoryMb: 3072 } }).hosts.wake(
        REF,
        COWORK_PLACE,
      ),
    ).toEqual({ ok: true, sandboxId: 'sbx-cowork', memoryBytes: 3 * GIB });
    expect(
      await world({ size: { vcpus: 4 } }).hosts.wake(REF, WORKTREE_PLACE),
    ).toMatchObject({ ok: true, memoryBytes: 8 * GIB });
    expect(
      await world({ chatSessionId: null }).hosts.wake(REF, COWORK_PLACE),
    ).toMatchObject({ ok: false, error: 'refused' });
    // A READY one is woken through its chat too, its session renewed.
    const ready = world({ status: 'READY' });
    expect(await ready.hosts.wake(REF, COWORK_PLACE)).toMatchObject({
      ok: true,
    });
    expect(ready.wakes).toEqual(['chat-1']);
    // Cowork chats never record a sandbox binding: the lookup takes the
    // project's newest live chat outside any worktree.
    const query = cloudRunCoworkWakeChatQuery(9);
    expect(query.where).toEqual({
      workspaceId: 9,
      cloudWorktreeId: null,
      archivedAt: null,
      purgedAt: null,
      provisioningState: 'READY',
    });
    expect(query.orderBy).toEqual({ updatedAt: 'desc' });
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
    // The attempt that admitted the claim settles it, after the wake.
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
    // A retry rides the first attempt's claim and leaves it to its owner.
    const replayed = store({ kind: 'replayed', claim: { id: 'c-1' } });
    expect(await replayed.claimed(WORKTREE, 'cloud-run:inc-2', wake)).toEqual({
      ok: true,
      value: 'woken',
    });
    expect(replayed.calls).toEqual(['admit files cloud-run:inc-2', 'mark c-1']);
    // A claim the worktree's lifecycle dropped is a stale read: no wake.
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
    // A refusal admits nothing to settle.
    const refusedClaim = store({ kind: 'refused', reason: 'archiving' });
    expect(
      await refusedClaim.claimed(WORKTREE, 'cloud-run:inc-4', wake),
    ).toEqual({ ok: false, reason: 'archiving' });
    expect(refusedClaim.calls).toEqual(['admit files cloud-run:inc-4']);
  });
});
