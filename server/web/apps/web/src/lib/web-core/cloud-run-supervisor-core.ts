import 'server-only';
import { CoreApiError, type CoreFacade } from '@/lib/agentic-core/core-facade';
import { loggerFor } from '@/lib/logger';
import { CloudRunSecretsError } from './cloud-run-secrets';
import { withCloudRunId } from './cloud-run-telemetry';
import type { CoreSandboxProcess } from '@/lib/agentic-core/core-run-sandboxes';
import type {
  CloudRunActionOutcome,
  CloudRunProcessEndCause,
  CloudRunProcessObservation,
  CloudRunSandboxState,
} from './cloud-run-supervision';
import type {
  CloudRunIncarnationRef,
  CloudRunSupervisorCore,
} from './cloud-run-supervisor';
import type { CloudRunRunnerLayer } from './cloud-run-runner-layer';
import type { CloudRunLocation } from './cloud-run-location';

const log = withCloudRunId(loggerFor('cloud-run-supervisor'));

export const CLOUD_RUN_SANDBOX_ROOT = '/vercel/sandbox';

const MOUNT_PATH =
  /^(?:workspace(?:\/repos\/[a-z0-9][a-z0-9-]*)?|(?!\.)(?!repos$)[A-Za-z0-9._-]{1,100})$/;

export const CLOUD_RUN_HOSTED_LAYERS_ROOT = '/opt/canopy-runner-layers';

export const CLOUD_RUN_CHAT_RESERVE_BYTES = 2 * 1024 * 1024 * 1024;

export function cloudRunChatReserveBytes(memoryBytes: number): number {
  return Math.min(CLOUD_RUN_CHAT_RESERVE_BYTES, Math.floor(memoryBytes / 8));
}

export const CLOUD_RUN_PROCESS_LIST_MAX_PAGES = 1000;

export const CLOUD_RUN_PROCESS_CLOCK_SLACK_MS = 10 * 60_000;

export const CLOUD_RUN_LAYER_OWNER_TYPE = 'canopy_cloud_run_layer';

export const CLOUD_RUN_LAYER_INSTALL_ATTEMPTS = 3;

export const CLOUD_RUN_LAYER_INSTALL_WAIT_MS = 2 * 60_000;
const CLOUD_RUN_LAYER_INSTALL_POLL_MS = 2_000;

export function cloudRunHostedLayerDir(digest: string): string | null {
  const match = /^sha256:([0-9a-f]{64})$/.exec(digest);
  return match === null
    ? null
    : `${CLOUD_RUN_HOSTED_LAYERS_ROOT}/sha256-${match[1]}`;
}

export function cloudRunOwnsSandbox(
  location: CloudRunLocation | undefined,
): boolean {
  return location === undefined || location.kind === 'project';
}

const RUN_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function cloudRunDataDir(
  location: CloudRunLocation | undefined,
  operationId: string,
): string | null {
  if (cloudRunOwnsSandbox(location)) return CLOUD_RUN_RUNNER_DATA_DIR;
  return RUN_ID.test(operationId)
    ? `${CLOUD_RUN_SANDBOX_ROOT}/.canopy-run/${operationId.toLowerCase()}/data`
    : null;
}

export function cloudRunBranchName(operationId: string): string {
  return `cloud-run/${operationId}`;
}

export const CLOUD_RUN_GH_CONFIG_DIR = '/vercel/sandbox/.canopy-run/gh';

export const CLOUD_RUN_GITHUB_REPOSITORIES_MAX = 16;

const GH_CONFIG = [
  'if [ -n "${GH_TOKEN:-}" ]; then',
  `  export GH_CONFIG_DIR="${CLOUD_RUN_GH_CONFIG_DIR}"`,
  '  mkdir -p "$GH_CONFIG_DIR"',
  '  chmod 700 "$GH_CONFIG_DIR"',
  '  printf \'github.com:\\n    oauth_token: %s\\n    git_protocol: https\\n\' "$GH_TOKEN" > "$GH_CONFIG_DIR/hosts.yml"',
  '  unset GH_TOKEN',
  'fi',
];

const WORKSPACE_MOUNT = 'workspace';

export function cloudRunCheckoutDir(
  location: CloudRunLocation | undefined,
  hostedMount?: string | null,
): string | null {
  const mount = (root: string | null | undefined): string | null =>
    root === undefined || root === null || !MOUNT_PATH.test(root)
      ? null
      : `${CLOUD_RUN_SANDBOX_ROOT}/${root}`;
  switch (location?.kind) {
    case undefined:
      return CLOUD_RUN_RUNNER_CHECKOUT_DIR;
    case 'project': {
      const mounts = location.checkouts.map((checkout) => checkout.mountPath);
      if (!mounts.every((path) => MOUNT_PATH.test(path))) return null;
      if (mounts.length === 1) return mount(mounts[0]);
      return mounts.includes(WORKSPACE_MOUNT) &&
        mounts.every(
          (path) =>
            path === WORKSPACE_MOUNT ||
            path.startsWith(`${WORKSPACE_MOUNT}/repos/`),
        )
        ? `${CLOUD_RUN_SANDBOX_ROOT}/${WORKSPACE_MOUNT}`
        : null;
    }
    case 'worktree':
      return mount(hostedMount);
    case 'cowork':
      return `${CLOUD_RUN_SANDBOX_ROOT}/${WORKSPACE_MOUNT}`;
  }
}

export const CLOUD_RUN_LAYER_INSTALL_SCRIPT = [
  'set -eu',
  'digest="$1"; url="$2"; hex="${digest#sha256:}"',
  `layer="${CLOUD_RUN_HOSTED_LAYERS_ROOT}/sha256-$hex"`,
  'present() { [ "$(cat "$layer/.layer-digest" 2>/dev/null)" = "$digest" ]; }',
  'if ! present; then',
  '  exec 9>"${TMPDIR:-/tmp}/canopy-runner-layer.lock"',
  '  flock -w 300 9',
  '  if ! present; then',
  '    work="$(mktemp -d)"',
  '    stage="$layer.next.$$"',
  '    trap \'rm -rf "$work"; sudo rm -rf "$stage"\' EXIT',
  '    curl -fsSL --retry 3 --retry-delay 1 --connect-timeout 10 --max-time 240 -o "$work/layer.tgz" "$url"',
  '    echo "$hex  $work/layer.tgz" | sha256sum -c --status',
  '    sudo mkdir -p "$stage"',
  '    sudo tar -C "$stage" -xzf "$work/layer.tgz"',
  `    printf '%s' "$digest" | sudo tee "$stage/.layer-digest" >/dev/null`,
  '    sudo rm -rf "$layer"',
  '    sudo mv "$stage" "$layer"',
  '    rm -rf "$work"',
  '    trap - EXIT',
  '  fi',
  '  exec 9>&-',
  'fi',
].join('\n');

export interface CloudRunLaunchOptions {
  readonly memoryBudgetBytes?: number | null;
  readonly chatReserveBytes?: number | null;
  readonly checkoutDir?: string;
  readonly dataDir?: string;
  readonly freshData?: boolean;
  readonly layerDir?: string;
}

const CREDENTIALS_FOREGONE: ReadonlySet<string> = new Set([
  'RUN_GITHUB_CREDENTIALS_DISABLED',
  'RUN_GITHUB_CREDENTIALS_NOT_ALLOWED',
  'RUN_GITHUB_REPOSITORY_UNAVAILABLE',
  'RUN_GITHUB_REPOSITORIES_SPAN_INSTALLATIONS',
  'GITHUB_APP_NOT_CONFIGURED',
]);

export const CLOUD_RUN_RUNNER_LAYER_ROOT = '/opt/canopy-runner';
export const CLOUD_RUN_RUNNER_DATA_DIR = '/vercel/sandbox/.canopy-run/data';
export const CLOUD_RUN_RUNNER_CHECKOUT_DIR =
  '/vercel/sandbox/.canopy-run/checkout';
export const CLOUD_RUN_ACTIVATION_ENV_PREFIX = 'CANOPY_RUNNER_ACTIVATION_';
export const CLOUD_RUN_ACTIVATION_CHUNK_LENGTH = 8_000;
export const CLOUD_RUN_ACTIVATION_CHUNKS_MAX = 48;
export const CLOUD_RUN_PROCESS_START_MAX_BYTES = 56_000;
export const CLOUD_RUN_PROCESS_OWNER_TYPE = 'canopy_cloud_run';
export const CLOUD_RUN_PROCESS_LEASE_TTL_MS = 10 * 60_000;

export function cloudRunActivationEnv(
  activation: string,
): Readonly<Record<string, string>> | null {
  const env: Record<string, string> = {};
  let index = 0;
  let offset = 0;
  while (offset < activation.length) {
    if (index >= CLOUD_RUN_ACTIVATION_CHUNKS_MAX) return null;
    let end = Math.min(
      offset + CLOUD_RUN_ACTIVATION_CHUNK_LENGTH,
      activation.length,
    );
    const last = activation.charCodeAt(end - 1);
    if (end < activation.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    env[`${CLOUD_RUN_ACTIVATION_ENV_PREFIX}${index}`] = activation.slice(
      offset,
      end,
    );
    offset = end;
    index += 1;
  }
  return index === 0 ? null : env;
}

export const CLOUD_RUN_LAUNCH_SHELL = '/bin/bash';

export function cloudRunLaunchScript(
  chunks: number,
  options: CloudRunLaunchOptions = {},
): string {
  const memoryBudgetBytes = options.memoryBudgetBytes ?? null;
  const checkoutDir = options.checkoutDir ?? CLOUD_RUN_RUNNER_CHECKOUT_DIR;
  const dataDir = options.dataDir ?? CLOUD_RUN_RUNNER_DATA_DIR;
  const runner = `"${options.layerDir ?? CLOUD_RUN_RUNNER_LAYER_ROOT}/pipeline-runner"`;
  const budgeted =
    memoryBudgetBytes !== null &&
    Number.isSafeInteger(memoryBudgetBytes) &&
    memoryBudgetBytes > 0;
  const reserve = options.chatReserveBytes ?? null;
  const budget = budgeted
    ? ` --memory-budget ${String(memoryBudgetBytes)}${
        reserve !== null &&
        Number.isSafeInteger(reserve) &&
        reserve > 0 &&
        reserve < memoryBudgetBytes
          ? ` --chat-reserve ${String(reserve)}`
          : ''
      }`
    : '';
  const names = Array.from(
    { length: chunks },
    (_, index) => `${CLOUD_RUN_ACTIVATION_ENV_PREFIX}${index}`,
  );
  return [
    'set -eu',
    `activation="${names.map((name) => `\${${name}}`).join('')}"`,
    `unset ${names.join(' ')}`,
    ...GH_CONFIG,
    ...(options.freshData === true
      ? [
          `if [ -e "${dataDir}" ]; then`,
          `  retired="${dataDir}.retired.$$"`,
          `  mv "${dataDir}" "$retired"`,
          '  rm -rf "$retired"',
          'fi',
        ]
      : []),
    `mkdir -p "${dataDir}" "${checkoutDir}"`,
    `exec ${runner} relay --activation - --data "${dataDir}" --checkout "${checkoutDir}"${budget} < <(printf '%s' "$activation")`,
  ].join('\n');
}

export interface CloudRunPlacement {
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
  readonly vcpus: 1 | 2 | 4 | 8 | null;
  readonly memoryBytes?: number | null;
  readonly location?: CloudRunLocation;
  readonly hostedMount?: string | null;
  readonly placedAt?: string;
}

export interface CloudRunHostSandboxes {
  mount(
    placement: Pick<CloudRunPlacement, 'coreContextAccountId' | 'location'>,
  ): Promise<string | null>;
  repositories(
    placement: Pick<CloudRunPlacement, 'coreContextAccountId' | 'location'>,
  ): Promise<readonly string[]>;
  wake(
    incarnation: CloudRunIncarnationRef,
    placement: Pick<CloudRunPlacement, 'coreContextAccountId' | 'location'>,
  ): Promise<CloudRunActionOutcome>;
}

export interface CloudRunSupervisorCoreDeps {
  readonly core: Pick<
    CoreFacade,
    | 'createRunSandbox'
    | 'openRunGitHubCredentials'
    | 'closeRunGitHubCredentials'
    | 'deleteRunSandbox'
    | 'getSandbox'
    | 'startSandboxProcess'
    | 'getSandboxProcess'
    | 'stopSandboxProcess'
    | 'listSandboxProcesses'
  >;
  readonly hosts?: CloudRunHostSandboxes;
  placement(operationId: string): Promise<CloudRunPlacement | null>;
  runnerLayer(): CloudRunRunnerLayer | null;
  activation(incarnation: CloudRunIncarnationRef): Promise<string>;
  readonly recordSandbox?: (
    incarnation: CloudRunIncarnationRef,
    sandboxId: string,
  ) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const LIMIT_CODE = 'RUN_SANDBOX_LIMIT_REACHED';
const RETRYABLE_CONFLICTS: ReadonlySet<string> = new Set([
  'SANDBOX_NOT_READY',
  'SANDBOX_SESSION_EXPIRED',
]);

function failure(
  error: 'transient' | 'limit' | 'refused',
  message: string,
  cause?: unknown,
): CloudRunActionOutcome {
  return cause === undefined
    ? { ok: false, error, message }
    : { ok: false, error, message, cause };
}

export function cloudRunCoreOutcome(error: unknown): CloudRunActionOutcome {
  if (error instanceof CloudRunSecretsError && error.code === 'not_granted')
    return {
      ok: false,
      error: 'refused',
      message: error.message,
      endsRun: true,
    };
  if (error instanceof CoreApiError) {
    if (error.status === 429 && error.code === LIMIT_CODE)
      return failure('limit', 'The account holds its most run sandboxes.');
    if (
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408 &&
      error.status !== 429 &&
      !(error.code !== undefined && RETRYABLE_CONFLICTS.has(error.code))
    )
      return failure(
        'refused',
        `Core refused it (${error.status}${error.code === undefined ? '' : ` ${error.code}`}).`,
      );
  }
  return failure(
    'transient',
    error instanceof CoreApiError
      ? `Core answered ${error.status}.`
      : 'Core did not answer.',
    error,
  );
}

export function cloudRunSandboxStateOf(status: string): CloudRunSandboxState {
  switch (status) {
    case 'PENDING':
    case 'MATERIALIZING':
    case 'STARTING':
      return 'starting';
    case 'READY':
      return 'ready';
    case 'FAILED':
      return 'failed';
    case 'STOPPING':
    case 'STOPPED':
    case 'DELETED':
      return 'gone';
    default:
      return 'unknown';
  }
}

const END_CAUSES: readonly CloudRunProcessEndCause[] = [
  'owner',
  'deadline',
  'provider_stop',
  'crash',
  'exited',
  'daemon_lost',
  'start_failed',
  'supervision_lost',
];

function endCauseOf(process: CoreSandboxProcess): CloudRunProcessEndCause {
  if (process.state === 'FAILED') return 'start_failed';
  const cause = process.cause;
  const known = END_CAUSES.find((value) => value === cause);
  if (known !== undefined) return known;
  if (cause === 'lost' || process.state === 'LOST') return 'daemon_lost';
  return 'exited';
}

export function cloudRunProcessObservationOf(
  process: CoreSandboxProcess,
): CloudRunProcessObservation {
  switch (process.state) {
    case 'STARTING':
      return { state: 'starting', deadlineWarned: process.deadlineWarned };
    case 'RUNNING':
      return { state: 'running', deadlineWarned: process.deadlineWarned };
    case 'STOPPING':
      return { state: 'stopping', deadlineWarned: process.deadlineWarned };
    case 'EXITED':
    case 'LOST':
    case 'FAILED':
      return { state: 'ended', cause: endCauseOf(process) };
  }
}

function runnerProcessOwner(
  ref: CloudRunIncarnationRef,
  owned: boolean,
): { readonly ownerType: string; readonly ownerId: string } {
  return {
    ownerType: CLOUD_RUN_PROCESS_OWNER_TYPE,
    ownerId: owned ? ref.operationId : ref.incarnationId,
  };
}

export function createCloudRunSupervisorCore(
  deps: CloudRunSupervisorCoreDeps,
): CloudRunSupervisorCore {
  async function placed(
    ref: CloudRunIncarnationRef,
  ): Promise<CloudRunPlacement | CloudRunActionOutcome> {
    if (ref.placement !== null && ref.placement !== undefined)
      return ref.placement;
    const placement = await deps.placement(ref.operationId);
    return (
      placement ??
      failure('refused', 'The run has no person whose account can hold it.')
    );
  }

  async function githubEnvironment(
    ref: CloudRunIncarnationRef,
    placement: CloudRunPlacement,
    sandboxId: string,
  ): Promise<
    | { readonly env: Readonly<Record<string, string>> }
    | { readonly failed: CloudRunActionOutcome }
  > {
    const location = placement.location;
    let repositories: readonly string[];
    if (location?.kind === 'project')
      repositories = [
        ...new Set(location.checkouts.map((checkout) => checkout.repository)),
      ];
    else if (location?.kind === 'worktree' && deps.hosts !== undefined)
      repositories = [
        ...new Set(
          (await deps.hosts.repositories(placement)).map((name) =>
            name.toLowerCase(),
          ),
        ),
      ];
    else return { env: {} };
    if (repositories.length === 0) return { env: {} };
    if (repositories.length > CLOUD_RUN_GITHUB_REPOSITORIES_MAX) {
      log.warn('cloud_run.github_credentials_foregone', {
        operationId: ref.operationId,
        code: 'too_many_repositories',
      });
      return { env: {} };
    }
    try {
      const window = await deps.core.openRunGitHubCredentials(
        placement.coreContextAccountId,
        sandboxId,
        {
          runId: ref.operationId,
          incarnationId: ref.incarnationId,
          repositories,
          ...(location.kind === 'worktree' && {
            processOwner: runnerProcessOwner(ref, false),
          }),
        },
      );
      if (window.status === 'OPEN' && window.installed)
        return { env: window.environment };
      if (window.status === 'CLOSED') {
        log.warn('cloud_run.github_credentials_foregone', {
          operationId: ref.operationId,
          code: 'closed',
        });
        return { env: {} };
      }
      return {
        failed: failure(
          'transient',
          "The run's GitHub window isn't installed yet.",
        ),
      };
    } catch (error) {
      if (
        error instanceof CoreApiError &&
        error.code !== undefined &&
        (CREDENTIALS_FOREGONE.has(error.code) ||
          (error.code === 'RUN_GITHUB_CREDENTIALS_UNAVAILABLE' &&
            error.status === 409))
      ) {
        log.warn('cloud_run.github_credentials_foregone', {
          operationId: ref.operationId,
          code: error.code,
        });
        return { env: {} };
      }
      if (
        location.kind === 'worktree' &&
        error instanceof CoreApiError &&
        error.code === 'RUN_GITHUB_CREDENTIALS_CONFLICT'
      )
        return {
          failed: failure(
            'limit',
            'Another run in the worktree holds its GitHub window; this run waits for it.',
          ),
        };
      const outcome = cloudRunCoreOutcome(error);
      return {
        failed:
          outcome.ok || outcome.error !== 'refused'
            ? outcome
            : failure('transient', outcome.message),
      };
    }
  }

  async function closeGitHubWindow(
    ref: CloudRunIncarnationRef,
    accountId: string,
    sandboxId: string,
  ): Promise<CloudRunActionOutcome> {
    try {
      await deps.core.closeRunGitHubCredentials(
        accountId,
        sandboxId,
        ref.incarnationId,
      );
      return { ok: true };
    } catch (error) {
      if (
        error instanceof CoreApiError &&
        (error.status === 404 ||
          error.code === 'RUN_GITHUB_CREDENTIALS_RUN_MISMATCH')
      )
        return { ok: true };
      const outcome = cloudRunCoreOutcome(error);
      return outcome.ok || outcome.error !== 'refused'
        ? outcome
        : failure('transient', outcome.message);
    }
  }

  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = deps.now ?? Date.now;

  function memoryOf(
    placement: CloudRunPlacement,
    sandboxMemoryBytes?: number,
  ): {
    readonly memoryBudgetBytes: number | null;
    readonly chatReserveBytes: number | null;
  } {
    const recorded = placement.memoryBytes ?? null;
    if (cloudRunOwnsSandbox(placement.location))
      return { memoryBudgetBytes: recorded, chatReserveBytes: null };
    const memory = sandboxMemoryBytes ?? recorded;
    if (memory === null)
      return { memoryBudgetBytes: null, chatReserveBytes: null };
    const reserve = cloudRunChatReserveBytes(memory);
    return {
      memoryBudgetBytes: memory - reserve,
      chatReserveBytes: reserve,
    };
  }

  async function processesOf(
    accountId: string,
    sandboxId: string,
    placedAt: string | undefined,
  ): Promise<readonly CoreSandboxProcess[]> {
    const placed = placedAt === undefined ? Number.NaN : Date.parse(placedAt);
    const since = Number.isFinite(placed)
      ? placed - CLOUD_RUN_PROCESS_CLOCK_SLACK_MS
      : null;
    const processes: CoreSandboxProcess[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < CLOUD_RUN_PROCESS_LIST_MAX_PAGES; page += 1) {
      const answer = await deps.core.listSandboxProcesses(
        accountId,
        sandboxId,
        cursor === undefined ? undefined : { cursor },
      );
      processes.push(...answer.processes);
      if (answer.nextCursor === null) return processes;
      const oldest = answer.processes.at(-1)?.createdAt ?? null;
      const oldestAt = oldest === null ? Number.NaN : Date.parse(oldest);
      if (since !== null && Number.isFinite(oldestAt) && oldestAt < since)
        return processes;
      cursor = answer.nextCursor;
    }
    throw new Error("The sandbox's processes don't fit one read.");
  }

  function ended(process: CoreSandboxProcess): boolean {
    return (
      process.state === 'EXITED' ||
      process.state === 'LOST' ||
      process.state === 'FAILED'
    );
  }

  async function installLayer(
    ref: CloudRunIncarnationRef,
    accountId: string,
    sandboxId: string,
    layer: CloudRunRunnerLayer,
  ): Promise<CloudRunActionOutcome | null> {
    const attempts = (
      await processesOf(accountId, sandboxId, ref.placement?.placedAt)
    ).filter(
      (process) =>
        process.ownerType === CLOUD_RUN_LAYER_OWNER_TYPE &&
        process.ownerId === ref.incarnationId,
    );
    let install = attempts[0] ?? null;
    const failed = (process: CoreSandboxProcess) =>
      ended(process) && !(process.state === 'EXITED' && process.exitCode === 0);
    if (install === null || failed(install)) {
      if (attempts.length >= CLOUD_RUN_LAYER_INSTALL_ATTEMPTS)
        return failure(
          'refused',
          "The runner couldn't be installed in the run's sandbox.",
        );
      install = await deps.core.startSandboxProcess(accountId, sandboxId, {
        idempotencyKey: `${ref.incarnationId}.layer.${String(attempts.length)}`,
        command: CLOUD_RUN_LAUNCH_SHELL,
        args: [
          '-c',
          CLOUD_RUN_LAYER_INSTALL_SCRIPT,
          'cloud-run-layer',
          layer.digest,
          layer.url,
        ],
        ownerType: CLOUD_RUN_LAYER_OWNER_TYPE,
        ownerId: ref.incarnationId,
        leaseTtlMs: CLOUD_RUN_PROCESS_LEASE_TTL_MS,
      });
    }
    const deadline = now() + CLOUD_RUN_LAYER_INSTALL_WAIT_MS;
    while (!ended(install)) {
      if (now() >= deadline)
        return failure('transient', 'The runner is still being installed.');
      await sleep(CLOUD_RUN_LAYER_INSTALL_POLL_MS);
      install = await deps.core.getSandboxProcess(
        accountId,
        sandboxId,
        install.processId,
      );
    }
    return failed(install)
      ? failure('transient', "The runner layer didn't install.")
      : null;
  }

  return {
    async place(ref) {
      const layer = deps.runnerLayer();
      if (layer === null)
        return failure('transient', 'No runner layer is configured.');
      try {
        const placement = await deps.placement(ref.operationId);
        if (placement === null)
          return failure(
            'refused',
            'The run has no person whose account can hold it.',
          );
        const hostedMount =
          placement.location?.kind === 'worktree'
            ? await deps.hosts?.mount(placement)
            : undefined;
        if (hostedMount === null)
          return failure('refused', "The run's worktree can't be reached.");
        return {
          ok: true,
          placement: {
            coreContextAccountId: placement.coreContextAccountId,
            coreBillingProfileId: placement.coreBillingProfileId,
            vcpus: placement.vcpus,
            memoryBytes: placement.memoryBytes ?? null,
            runnerLayer: { digest: layer.digest, url: layer.url },
            ...(placement.location === undefined
              ? {}
              : { location: placement.location }),
            ...(hostedMount === undefined ? {} : { hostedMount }),
            ...(cloudRunOwnsSandbox(placement.location)
              ? {}
              : { placedAt: new Date(now()).toISOString() }),
          },
        };
      } catch (error) {
        return failure('transient', 'The run could not be placed.', error);
      }
    },

    async createSandbox(ref) {
      const layer = ref.placement?.runnerLayer ?? deps.runnerLayer();
      if (layer === null)
        return failure('transient', 'No runner layer is configured.');
      try {
        const placement = await placed(ref);
        if ('ok' in placement) return placement;
        const location = placement.location;
        if (location !== undefined && location.kind !== 'project')
          return deps.hosts === undefined
            ? failure('refused', 'The run has no sandbox to run in.')
            : await deps.hosts.wake(ref, placement);
        const common = {
          runId: ref.operationId,
          incarnationId: ref.incarnationId,
          contextAccountBillingProfileId: placement.coreBillingProfileId,
          ...(placement.vcpus === null ? {} : { vcpus: placement.vcpus }),
          runnerLayer: { digest: layer.digest, url: layer.url },
        };
        const sandbox = await deps.core.createRunSandbox(
          placement.coreContextAccountId,
          location === undefined
            ? { ...common, scope: 'GLOBAL' }
            : {
                ...common,
                scope: 'DIRECTORY',
                contextAccountSandboxTemplateId: location.templateId,
                projectCheckoutOverrides: location.checkouts.map(
                  (checkout) => ({
                    templateProjectId: checkout.templateProjectId,
                    newBranch: cloudRunBranchName(ref.operationId),
                    baseRef: checkout.baseRef,
                    baseSha: checkout.baseSha,
                  }),
                ),
              },
        );
        await deps.recordSandbox?.(ref, sandbox.sandboxId);
        return { ok: true, sandboxId: sandbox.sandboxId };
      } catch (error) {
        return cloudRunCoreOutcome(error);
      }
    },

    async sandboxState(ref, sandboxId) {
      const placement = await placed(ref);
      if ('ok' in placement) return 'unknown';
      try {
        const sandbox = await deps.core.getSandbox(
          placement.coreContextAccountId,
          sandboxId,
        );
        return cloudRunSandboxStateOf(sandbox.status);
      } catch (error) {
        if (error instanceof CoreApiError && error.status === 404)
          return 'gone';
        throw error;
      }
    },

    async deleteSandbox(ref, sandboxId, processId = null) {
      try {
        const placement = await placed(ref);
        if ('ok' in placement) return { ok: true };
        if (!cloudRunOwnsSandbox(placement.location)) {
          const account = placement.coreContextAccountId;
          const ids =
            processId !== null
              ? [processId]
              : (await processesOf(account, sandboxId, placement.placedAt))
                  .filter(
                    (process) =>
                      (process.ownerType === CLOUD_RUN_PROCESS_OWNER_TYPE ||
                        process.ownerType === CLOUD_RUN_LAYER_OWNER_TYPE) &&
                      process.ownerId === ref.incarnationId &&
                      !ended(process),
                  )
                  .map((process) => process.processId);
          let stopping = false;
          for (const id of ids) {
            let process: CoreSandboxProcess;
            try {
              process = await deps.core.getSandboxProcess(
                account,
                sandboxId,
                id,
              );
            } catch (error) {
              if (error instanceof CoreApiError && error.status === 404)
                continue;
              throw error;
            }
            if (ended(process)) continue;
            stopping = true;
            if (process.state !== 'STOPPING')
              await deps.core.stopSandboxProcess(account, sandboxId, id);
          }
          if (stopping)
            return failure('transient', "The run's runner is still stopping.");
          if (placement.location?.kind === 'worktree')
            return await closeGitHubWindow(ref, account, sandboxId);
          return { ok: true };
        }
        await deps.core.deleteRunSandbox(
          placement.coreContextAccountId,
          sandboxId,
        );
        return { ok: true };
      } catch (error) {
        if (error instanceof CoreApiError && error.status === 404)
          return { ok: true };
        const outcome = cloudRunCoreOutcome(error);
        return outcome.ok || outcome.error !== 'refused'
          ? outcome
          : failure('transient', outcome.message);
      }
    },

    async startProcess(ref, sandboxId) {
      try {
        const placement = await placed(ref);
        if ('ok' in placement) return placement;
        const location = placement.location;
        const owned = cloudRunOwnsSandbox(location);
        const checkoutDir = cloudRunCheckoutDir(
          location,
          placement.hostedMount,
        );
        const dataDir = cloudRunDataDir(location, ref.operationId);
        if (checkoutDir === null || dataDir === null)
          return failure('refused', "The run's folders can't be named.");
        let layerDir: string | undefined;
        let sandboxMemoryBytes: number | undefined;
        if (!owned) {
          if (deps.hosts === undefined)
            return failure('refused', 'The run has nowhere to run.');
          const woken = await deps.hosts.wake(ref, placement);
          if (!woken.ok) return woken;
          if (woken.sandboxId !== undefined && woken.sandboxId !== sandboxId)
            return failure('refused', "The place's sandbox changed.");
          sandboxMemoryBytes = woken.memoryBytes;
          const layer = ref.placement?.runnerLayer ?? deps.runnerLayer();
          if (layer === null)
            return failure('transient', 'No runner layer is configured.');
          const dir = cloudRunHostedLayerDir(layer.digest);
          if (dir === null)
            return failure('refused', "The runner layer can't be named.");
          const installed = await installLayer(
            ref,
            placement.coreContextAccountId,
            sandboxId,
            layer,
          );
          if (installed !== null) return installed;
          layerDir = dir;
        }
        const activation = cloudRunActivationEnv(await deps.activation(ref));
        if (activation === null)
          return failure('refused', 'The runner activation is too large.');
        const github = await githubEnvironment(ref, placement, sandboxId);
        if ('failed' in github) return github.failed;
        const env = { ...github.env, ...activation };
        const request = {
          idempotencyKey: ref.incarnationId,
          command: CLOUD_RUN_LAUNCH_SHELL,
          args: [
            '-c',
            cloudRunLaunchScript(Object.keys(activation).length, {
              ...memoryOf(placement, sandboxMemoryBytes),
              checkoutDir,
              dataDir,
              freshData: !owned,
              ...(layerDir === undefined ? {} : { layerDir }),
            }),
          ],
          env,
          ...runnerProcessOwner(ref, owned),
          leaseTtlMs: CLOUD_RUN_PROCESS_LEASE_TTL_MS,
        };
        if (
          Buffer.byteLength(JSON.stringify(request), 'utf8') >
          CLOUD_RUN_PROCESS_START_MAX_BYTES
        )
          return failure('refused', 'The runner activation is too large.');
        const process = await deps.core.startSandboxProcess(
          placement.coreContextAccountId,
          sandboxId,
          request,
        );
        return { ok: true, processId: process.processId };
      } catch (error) {
        return cloudRunCoreOutcome(error);
      }
    },

    async processState(ref, sandboxId, processId) {
      const placement = await placed(ref);
      if ('ok' in placement) return { state: 'unknown' };
      const process = await deps.core.getSandboxProcess(
        placement.coreContextAccountId,
        sandboxId,
        processId,
      );
      return cloudRunProcessObservationOf(process);
    },
  };
}
