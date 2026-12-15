// ---------------------------------------------------------------------------
// The run supervisor's Core port (CAN-6619 part 2, plan CP-19): a cloud
// run's sandboxes and its runner process, through Core.
//
// - A run sandbox per incarnation (REG-3145): created for the run id (the
//   operation id) and the incarnation id, billed to the run's person's Core
//   billing profile, at the size the run recorded (CAN-6325), with the
//   runner layer the web core pins (`cloud-run-runner-layer.ts`). A global
//   run's is a scratch workspace; a run in a repository project's folder
//   (CAN-6672) gets a DIRECTORY sandbox cut from the project's template,
//   every template project checked out at its pinned commit on the run's
//   own branch. A create replayed for the same incarnation answers the same
//   sandbox and starts a FAILED one again.
// - A run in a worktree or a Cowork project (CAN-6672) runs in that place's
//   own sandbox, beside its chats: the incarnation wakes it
//   (`CloudRunHostSandboxes`), never creates or deletes it, and stops its
//   runner process at teardown. The launch script installs the pinned
//   runner layer first, as Core's install does in a run sandbox, under a
//   folder per layer digest so runs on another layer keep theirs; the run
//   keeps its data in a folder of its own; and its memory budget leaves a
//   chat's share free.
// - A folder run's GitHub credential window (REG-3149), opened on its run
//   sandbox for the project's repositories before the runner starts, so its
//   steps' git and gh reach them through Core's egress transform; the
//   process gets the window's environment (a placeholder token, never a
//   credential). Core closes it when the run sandbox is deleted. An account
//   Core doesn't open windows for, or repositories it can't reach, run
//   without one.
// - A worktree run's window (CAN-6739) opens the same way on the worktree's
//   sandbox, for the worktree's repositories, naming the incarnation's
//   runner process; Core closes it once that process ends, and teardown
//   closes it for the incarnation after its runner has stopped. A Cowork
//   run has no repositories, so it opens none.
// - The runner process in it (REG-3144), keyed by the incarnation id. Its
//   start takes the sandbox's RUN lease (REG-3140) for the same run and
//   incarnation, and Core renews it while the process runs. The runner reads
//   its bootstrap activation (CAN-6215) from stdin: it reaches the process
//   only in its environment, which Core never stores, logs or returns, and
//   the launch command takes it out of the environment before the runner
//   starts, so no step inherits it.
// - Every answer is folded into the supervisor's outcomes: 429
//   `RUN_SANDBOX_LIMIT_REACHED` queues the run, a 4xx refusal is permanent,
//   anything else (5xx, a timeout, a lost answer) is transient. Reads that
//   fail throw, which the supervisor reads as `unknown`.
// ---------------------------------------------------------------------------

import 'server-only';
import { CoreApiError, type CoreFacade } from '@/lib/agentic-core/core-facade';
import { loggerFor } from '@/lib/logger';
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

/** Where the template's checkouts are mounted in a run sandbox. */
export const CLOUD_RUN_SANDBOX_ROOT = '/vercel/sandbox';

/** A mount folder as Core lays one out, which the launch script may name. */
const MOUNT_PATH =
  /^(?:workspace(?:\/repos\/[a-z0-9][a-z0-9-]*)?|(?!\.)(?!repos$)[A-Za-z0-9._-]{1,100})$/;

/**
 * Where a run in a sandbox it doesn't own installs the runner layer: one
 * folder per layer digest, so a run on a newer layer never replaces the
 * layer another run in the same sandbox is running from.
 */
export const CLOUD_RUN_HOSTED_LAYERS_ROOT = '/opt/canopy-runner-layers';

/**
 * The most memory a worktree or Cowork sandbox keeps for its chats while a
 * run works beside them (CAN-6325's chat reserve). The runner keeps it free
 * of what the machine has available, which counts the chats.
 */
export const CLOUD_RUN_CHAT_RESERVE_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * The chat share a sandbox of `memoryBytes` keeps free while a run works
 * in it: an eighth of it, at most `CLOUD_RUN_CHAT_RESERVE_BYTES`.
 */
export function cloudRunChatReserveBytes(memoryBytes: number): number {
  return Math.min(CLOUD_RUN_CHAT_RESERVE_BYTES, Math.floor(memoryBytes / 8));
}

/**
 * Pages of a sandbox's processes a read follows (100 each) when nothing
 * bounds it: a guard against a cursor that never ends, far past any history
 * a read needs, since a read stops at the incarnation's placement.
 */
export const CLOUD_RUN_PROCESS_LIST_MAX_PAGES = 1000;

/**
 * How much older than its placement a record of the incarnation may look:
 * Core's clock and ours may disagree by this much.
 */
export const CLOUD_RUN_PROCESS_CLOCK_SLACK_MS = 10 * 60_000;

/** The owner a layer install process names: its incarnation's. */
export const CLOUD_RUN_LAYER_OWNER_TYPE = 'canopy_cloud_run_layer';

/** Install attempts an incarnation makes before it gives up. */
export const CLOUD_RUN_LAYER_INSTALL_ATTEMPTS = 3;

/**
 * How long one start waits for a layer install; a slower one is waited for
 * again on the next attempt.
 */
export const CLOUD_RUN_LAYER_INSTALL_WAIT_MS = 2 * 60_000;
const CLOUD_RUN_LAYER_INSTALL_POLL_MS = 2_000;

/**
 * The folder a layer is installed in when the run's sandbox is shared; null
 * for a digest the launch script must not name.
 */
export function cloudRunHostedLayerDir(digest: string): string | null {
  const match = /^sha256:([0-9a-f]{64})$/.exec(digest);
  return match === null
    ? null
    : `${CLOUD_RUN_HOSTED_LAYERS_ROOT}/sha256-${match[1]}`;
}

/**
 * Whether the run has a sandbox of its own, which it creates and deletes: a
 * global run's, or a repository folder run's. A worktree or Cowork run
 * works in that place's sandbox.
 */
export function cloudRunOwnsSandbox(
  location: CloudRunLocation | undefined,
): boolean {
  return location === undefined || location.kind === 'project';
}

const RUN_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The run's data folder: the run sandbox's own, or one per run in a sandbox
 * other runs and chats share, the same on every incarnation, as the
 * handoff's absolute state paths need. The launch empties a shared one
 * first (`CloudRunLaunchOptions.freshData`). Null for a run id the launch
 * script must not name.
 */
export function cloudRunDataDir(
  location: CloudRunLocation | undefined,
  operationId: string,
): string | null {
  if (cloudRunOwnsSandbox(location)) return CLOUD_RUN_RUNNER_DATA_DIR;
  return RUN_ID.test(operationId)
    ? `${CLOUD_RUN_SANDBOX_ROOT}/.canopy-run/${operationId.toLowerCase()}/data`
    : null;
}

/** The branch a folder run's checkouts start on: the run's own. */
export function cloudRunBranchName(operationId: string): string {
  return `cloud-run/${operationId}`;
}

/**
 * Where a folder run's gh finds its GitHub window's placeholder token: the
 * pipeline executor keeps inherited `*_TOKEN` variables from its steps, so
 * the token reaches them as gh's own configuration instead (`GH_CONFIG_DIR`,
 * which the runner passes on with the no-prompt switches). The placeholder
 * is never a credential: Core's egress transform replaces it.
 */
export const CLOUD_RUN_GH_CONFIG_DIR = '/vercel/sandbox/.canopy-run/gh';

/** The most repositories Core scopes one run's GitHub window to (REG-3149). */
export const CLOUD_RUN_GITHUB_REPOSITORIES_MAX = 16;

/** Writes `GH_TOKEN` into gh's configuration and out of the environment. */
const GH_CONFIG = [
  'if [ -n "${GH_TOKEN:-}" ]; then',
  `  export GH_CONFIG_DIR="${CLOUD_RUN_GH_CONFIG_DIR}"`,
  '  mkdir -p "$GH_CONFIG_DIR"',
  '  chmod 700 "$GH_CONFIG_DIR"',
  '  printf \'github.com:\\n    oauth_token: %s\\n    git_protocol: https\\n\' "$GH_TOKEN" > "$GH_CONFIG_DIR/hosts.yml"',
  '  unset GH_TOKEN',
  'fi',
];

/** The project folder a multi-repository template mounts its repositories in. */
const WORKSPACE_MOUNT = 'workspace';

/**
 * The folder the runner works in: a folder run's single repository mount,
 * or a manifest project's root repository (`workspace`), which holds its
 * children's `workspace/repos/<id>` mounts; a worktree's root mount
 * (`hostedMount`, read when the incarnation was placed); a Cowork project's
 * shared folder; else the global run's scratch checkout folder. Null for a
 * layout with no root repository holding every mount (a combined project's,
 * which the start refuses), or a mount folder the launch script must not
 * name.
 */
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
      // Where the project's chats work: Core's shared session folder.
      return `${CLOUD_RUN_SANDBOX_ROOT}/${WORKSPACE_MOUNT}`;
  }
}

/**
 * Installs the runner layer the script's `$1` (digest) and `$2` (URL) name
 * under its own folder, unless it is there, as Core installs it in a run
 * sandbox (agentic-core `libs/open-sandbox/src/runner-layer.ts`): download
 * to a scratch file, check the digest, unpack into a staging folder, move
 * it in and write the marker last; concurrent launches serialize on a lock.
 * An attempt that fails or is stopped removes its scratch and staging
 * folders, so none piles up in a sandbox chats share.
 *
 * It runs as a process of its own before the runner's, with no
 * environment: no activation or credential is in any process while a
 * download from the network is unpacked and installed.
 */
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

/** How the launch script starts the runner. */
export interface CloudRunLaunchOptions {
  /** The memory the run's steps may take together, if recorded. */
  readonly memoryBudgetBytes?: number | null;
  /**
   * Of the machine's available memory, what the runner keeps free for the
   * chats sharing its sandbox; below the budget, or not passed.
   */
  readonly chatReserveBytes?: number | null;
  /** The folder the run works in; see `cloudRunCheckoutDir`. */
  readonly checkoutDir?: string;
  /** The run's data folder; see `cloudRunDataDir`. */
  readonly dataDir?: string;
  /**
   * Empties the data folder before the runner starts, as a run sandbox of
   * its own starts empty: in a sandbox the run shares, the folder outlives
   * an incarnation, and a new one must never adopt the execution state one
   * that died left there. The supervisor restores the saved handoff and
   * pipeline data into it after the runner starts.
   */
  readonly freshData?: boolean;
  /**
   * The installed layer folder the runner starts from in a sandbox the run
   * doesn't own (`cloudRunHostedLayerDir`); the image's layer otherwise.
   */
  readonly layerDir?: string;
}

/**
 * GitHub credential refusals a run starts without (REG-3149): Core opens no
 * window for the account or reaches none of its repositories. Anything else
 * (a sandbox not ready yet, GitHub not answering) is asked again.
 */
const CREDENTIALS_FOREGONE: ReadonlySet<string> = new Set([
  'RUN_GITHUB_CREDENTIALS_DISABLED',
  'RUN_GITHUB_CREDENTIALS_NOT_ALLOWED',
  'RUN_GITHUB_REPOSITORY_UNAVAILABLE',
  'RUN_GITHUB_REPOSITORIES_SPAN_INSTALLATIONS',
  'GITHUB_APP_NOT_CONFIGURED',
]);

/** Where the runner layer is unpacked in every run sandbox (REG-3145). */
export const CLOUD_RUN_RUNNER_LAYER_ROOT = '/opt/canopy-runner';
/**
 * The runner's data root and checkout: the same paths on every incarnation
 * of a run, since state paths are absolute (docs/pipelines-cloud-runner.md,
 * Resuming on a fresh incarnation).
 */
export const CLOUD_RUN_RUNNER_DATA_DIR = '/vercel/sandbox/.canopy-run/data';
export const CLOUD_RUN_RUNNER_CHECKOUT_DIR =
  '/vercel/sandbox/.canopy-run/checkout';
/**
 * The environment variables the activation reaches the launch command in,
 * `CANOPY_RUNNER_ACTIVATION_0` and on: Core takes at most 64 variables of at
 * most 8,192 characters each, and an activation with its relay token and a
 * secrets grant can be longer than one.
 */
export const CLOUD_RUN_ACTIVATION_ENV_PREFIX = 'CANOPY_RUNNER_ACTIVATION_';
export const CLOUD_RUN_ACTIVATION_CHUNK_LENGTH = 8_000;
export const CLOUD_RUN_ACTIVATION_CHUNKS_MAX = 48;
/**
 * The largest process start body sent: Core's runner refuses a control
 * request over 65,535 bytes, which also carries Core's own envelope.
 */
export const CLOUD_RUN_PROCESS_START_MAX_BYTES = 56_000;
/** Who runs the process, as Core records it on the process and lease. */
export const CLOUD_RUN_PROCESS_OWNER_TYPE = 'canopy_cloud_run';
/**
 * The RUN lease Core keeps for the runner process: renewed every 45 s by
 * Core's supervision tick, so it lapses only once Core stops supervising.
 */
export const CLOUD_RUN_PROCESS_LEASE_TTL_MS = 10 * 60_000;

/**
 * The activation as the process environment carries it, in order; null
 * when it does not fit.
 */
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
    // Never split a surrogate pair: Core's daemon encodes each value on its
    // own, and a lone surrogate cannot be encoded.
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

/** The shell the launch script runs in; bash, for process substitution. */
export const CLOUD_RUN_LAUNCH_SHELL = '/bin/bash';

/**
 * The launch command for an activation in `chunks` variables. It moves the
 * activation from the environment to the runner's stdin, and out of the
 * environment the runner's steps inherit. The script names only the
 * variables, never a value.
 *
 * The runner replaces the shell Core started (`exec` at the top level, not
 * in a pipeline), so no process whose recorded environment still holds the
 * chunks (`/proc/<pid>/environ`, which `unset` does not change) outlives the
 * launch. Its stdin is always a pipe (process substitution), never a file:
 * a file would stay readable through `/proc/<runner>/fd/0` to the steps the
 * runner starts, where a drained pipe gives nothing. The pipe's writer is a
 * builtin `printf` in a subshell that writes the whole activation (well
 * under a pipe's buffer, `CLOUD_RUN_PROCESS_START_MAX_BYTES`) and exits as
 * the runner starts, long before the runner starts any step.
 */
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
          // A rename is atomic, so the runner never sees part of the old
          // folder; a runner of a superseded incarnation still writing there
          // writes into the retired copy, which is removed.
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

/** Where a run's sandboxes are billed, and their size. */
export interface CloudRunPlacement {
  /** The run's person's Core context account. */
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
  /** The size the run recorded (CAN-6325); Core's default when absent. */
  readonly vcpus: 1 | 2 | 4 | 8 | null;
  /**
   * The memory the recorded size gives the run's steps (CAN-6325), passed
   * to the runner as its budget; none for a run that recorded no size. A
   * global run's sandbox keeps no chat reserve.
   */
  readonly memoryBytes?: number | null;
  /** Where the run executes (CAN-6672); absent for a global run. */
  readonly location?: CloudRunLocation;
  /** A worktree run's root mount folder, read when it was placed. */
  readonly hostedMount?: string | null;
  /** When an incarnation in a sandbox it doesn't own was placed. */
  readonly placedAt?: string;
}

/**
 * The sandboxes worktree and Cowork runs work in (CAN-6672): that place's
 * own, which the run never creates or deletes.
 */
export interface CloudRunHostSandboxes {
  /**
   * A worktree's root mount folder; null for a Cowork project, or a
   * worktree that isn't the run person's any more.
   */
  mount(
    placement: Pick<CloudRunPlacement, 'coreContextAccountId' | 'location'>,
  ): Promise<string | null>;
  /**
   * A worktree's GitHub repositories as `owner/name` (CAN-6739), for its run's
   * credential window; empty for a Cowork project, or a worktree that isn't
   * the run person's any more.
   */
  repositories(
    placement: Pick<CloudRunPlacement, 'coreContextAccountId' | 'location'>,
  ): Promise<readonly string[]>;
  /**
   * The place's sandbox id, woken when it sleeps: `{ ok: true, sandboxId }`,
   * or `refused` when the place can't run work now (archived, being
   * recovered, lost, or its owner can't pay for a wake).
   */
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
  /** Worktree and Cowork sandboxes; without it, those runs are refused. */
  readonly hosts?: CloudRunHostSandboxes;
  /** Null when the run has no person whose account can hold it. */
  placement(operationId: string): Promise<CloudRunPlacement | null>;
  /** The pinned runner layer; null when none is configured. */
  runnerLayer(): CloudRunRunnerLayer | null;
  /**
   * The incarnation's bootstrap activation, serialized: its relay token,
   * session key and secrets grant. Never logged; it reaches the process
   * only in its environment.
   */
  activation(incarnation: CloudRunIncarnationRef): Promise<string>;
  /**
   * Records a run sandbox Core created for the incarnation (CAN-6881), so the
   * sandbox settlement sweep bills its compute to the run once it stops.
   * Called again for a create a retry replays; keyed by the sandbox.
   */
  readonly recordSandbox?: (
    incarnation: CloudRunIncarnationRef,
    sandboxId: string,
  ) => Promise<void>;
  /** Waits between layer install reads; a timer by default. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const LIMIT_CODE = 'RUN_SANDBOX_LIMIT_REACHED';
/** 409s that clear on their own (REG-3144 process starts). */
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

/** A Core failure as the supervisor's outcome. */
export function cloudRunCoreOutcome(error: unknown): CloudRunActionOutcome {
  if (error instanceof CoreApiError) {
    if (error.status === 429 && error.code === LIMIT_CODE)
      return failure('limit', 'The account holds its most run sandboxes.');
    // A 502 is our own unreadable answer, which a retry may read; a 408, any
    // other 429 (a gateway's rate limit) and a sandbox not ready yet or
    // between provider sessions are worth asking again.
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

/** Core's sandbox status as the supervisor reads it. */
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

/** Core's process record as the supervisor reads it. */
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

/**
 * Who a runner process belongs to, as its start and (CAN-6739) a worktree
 * run's GitHub window name it: the run in a sandbox the run owns, the
 * incarnation in one it shares.
 */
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
  /**
   * The incarnation's pinned placement. One pinned before this part (or
   * lost) is looked up again from the run's person, the way `place` pins it.
   */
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

  /**
   * A folder or worktree run's GitHub credential window (REG-3149,
   * CAN-6739), opened for its repositories, and the environment its
   * processes get; nothing for a global or Cowork run, or one Core opens no
   * window for. A replay with the same repositories answers the open window.
   * A worktree's names the incarnation's runner process, which is started
   * with the same owner.
   */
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
    // Core scopes one window to at most 16 repositories: a larger place
    // runs without one, as an account Core opens none for does.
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
      // A window opened, but not yet with its transform in place (a replay
      // of an open that hasn't finished), or one closing, is asked again:
      // the runner must not start before its git and gh are authenticated.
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
          // The sandbox's egress policy can't reach GitHub by host; a 502
          // with the same code is GitHub not issuing a token, asked again.
          (error.code === 'RUN_GITHUB_CREDENTIALS_UNAVAILABLE' &&
            error.status === 409))
      ) {
        log.warn('cloud_run.github_credentials_foregone', {
          operationId: ref.operationId,
          code: error.code,
        });
        return { env: {} };
      }
      // A worktree sandbox holds one window at a time: another run in the
      // worktree (or an earlier incarnation's window still closing) holds it
      // until its runner ends. This run waits in line for it, as for Core's
      // sandbox limit, without spending its start's retries.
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
      // Asked again until it opens or is foregone: a window refused for
      // another reason (a conflict) never ends the launch for good.
      return {
        failed:
          outcome.ok || outcome.error !== 'refused'
            ? outcome
            : failure('transient', outcome.message),
      };
    }
  }

  /**
   * Closes one incarnation's GitHub window on a worktree sandbox. A window
   * that is gone (or never opened, or an older Core's 404) or that belongs to
   * a newer incarnation is done; anything else is asked again, and Core
   * closes it anyway once the runner process is gone.
   */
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

  /**
   * The run's memory (CAN-6325). A run in its own sandbox gets the recorded
   * size's as its budget. In a worktree's or Cowork project's sandbox, which
   * its chats share and whose size the place chose, the sandbox's own memory
   * as Core states it is what there is: the runner keeps a chat's share free
   * of what the machine has available, and its steps may take the rest. The
   * share is an eighth of the sandbox, at most 2 GiB (2 GiB on the 16 GiB
   * sandboxes REG-3141 measured), so a small sandbox's chats and runner can
   * leave its steps room to start; a fixed 2 GiB kept the steps of a 4 GiB
   * Cowork sandbox waiting for memory forever. Without Core's size the
   * recorded size stands in. None for a run that recorded no size.
   */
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

  /**
   * The sandbox's supervised processes an incarnation may own, newest
   * first, page by page. Core keeps ended records, so a shared sandbox's
   * history only grows: the read stops at the first page that reaches back
   * before the incarnation was placed (less the clock slack), as nothing
   * of the incarnation's is older. Without a placement time it reads every
   * page. It throws rather than decide from part of the list.
   */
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

  /**
   * Installs the layer in a sandbox the run shares, in a process of its own
   * with no environment, before the runner's process exists: null once it
   * is there. Its attempts are the incarnation's install processes, which
   * Core lists by owner, so a retry waits for the one in flight and a
   * failed one is followed by the next, up to
   * `CLOUD_RUN_LAYER_INSTALL_ATTEMPTS`.
   */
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
        // The layer reaches the script as its `$1` and `$2`, never inside it.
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
        // A worktree's mount, read once per incarnation as it is placed.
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
            // Bounds the incarnation's reads of a shared sandbox's history.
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
      // Every create of the incarnation sends the layer it pinned, so a
      // retry matches the first even after a rollout.
      const layer = ref.placement?.runnerLayer ?? deps.runnerLayer();
      if (layer === null)
        return failure('transient', 'No runner layer is configured.');
      try {
        const placement = await placed(ref);
        if ('ok' in placement) return placement;
        const location = placement.location;
        // A worktree or Cowork run wakes its place's sandbox instead.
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
        // Recorded before the create is answered, so no sandbox of the run
        // settles unattributed. A record that fails is retried with the
        // create, which Core answers with the same sandbox.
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
        // A sandbox Core no longer has is gone; anything else is unknown.
        if (error instanceof CoreApiError && error.status === 404)
          return 'gone';
        throw error;
      }
    },

    async deleteSandbox(ref, sandboxId, processId = null) {
      try {
        const placement = await placed(ref);
        // No account to ask: Core's orphan sweep deletes a sandbox no RUN
        // lease holds, so the release goes on rather than wait forever.
        if ('ok' in placement) return { ok: true };
        // A worktree's or Cowork project's sandbox is never deleted: its
        // runner stops, and its RUN lease with it. With no process recorded
        // (a start whose answer was lost), every process the incarnation
        // started there is found by its owner. Teardown holds (transient,
        // asked again) until each has ended: a runner checkpoints on TERM
        // into the run's data folder, which the next incarnation's launch
        // empties and reuses, so it must be gone first.
        if (!cloudRunOwnsSandbox(placement.location)) {
          const account = placement.coreContextAccountId;
          const ids =
            processId !== null
              ? [processId]
              : (await processesOf(account, sandboxId, placement.placedAt))
                  .filter(
                    (process) =>
                      // This incarnation's runner or its layer install
                      // (which holds the sandbox's install lock); another
                      // incarnation's are its own teardown's.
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
              // A process Core no longer has is gone.
              if (error instanceof CoreApiError && error.status === 404)
                continue;
              throw error;
            }
            if (ended(process)) continue;
            stopping = true;
            // A stop already sent keeps its signal and grace.
            if (process.state !== 'STOPPING')
              await deps.core.stopSandboxProcess(account, sandboxId, id);
          }
          if (stopping)
            return failure('transient', "The run's runner is still stopping.");
          // Its runner gone, the worktree run's GitHub window closes now
          // rather than when Core next sees no process (CAN-6739); Cowork
          // runs open none.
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
        // Already gone counts as deleted.
        if (error instanceof CoreApiError && error.status === 404)
          return { ok: true };
        const outcome = cloudRunCoreOutcome(error);
        // A delete is never refused for good: Core's orphan sweep is the
        // backstop, and the supervisor keeps asking.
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
          // Each attempt wakes the place's sandbox again: a session that
          // expired since the incarnation's wake (Core answers a start
          // SANDBOX_SESSION_EXPIRED, which is retried) is renewed first.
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
          // Before any activation or credential exists in the sandbox.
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
          // In a sandbox the run shares, the incarnation (`<run>.<n>`): a
          // late teardown of one incarnation finds only its own runner,
          // never a newer incarnation's beside it. A worktree run's GitHub
          // window names the same owner (CAN-6739).
          ...runnerProcessOwner(ref, owned),
          leaseTtlMs: CLOUD_RUN_PROCESS_LEASE_TTL_MS,
        };
        // What Core can forward to its runner, envelope included.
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
