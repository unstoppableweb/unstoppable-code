/**
 * The core daemon's build-profile egress chokepoint (CAN-9907).
 *
 * The daemon bundle carries the same `__CANOPY_LOCAL_ONLY__` and
 * `__CANOPY_SELF_HOST__` build constants as desktop main and the pipeline
 * host (scripts/build-core-daemon.mjs). This file is the only daemon source
 * that reads them; `check:local-only-egress` fails on any other reader under
 * apps/core-daemon/src, and packages/core-runtime may not read them at all.
 *
 * Every automatic (background, timer or open-a-view) outbound call the
 * daemon makes to a third party has an id below. The same policy covers
 * user-requested public skill discovery. Callers take a
 * `DaemonEgressPolicy` as a host port and ask
 * `allowsAutomaticDaemonCall(id)` before any DNS lookup or socket; the
 * allowlisted HTTPS client (`./allowlisted-https`) asks it on every request.
 * Core-runtime handlers never see the profile: the daemon injects the call
 * (for example a previewer built on that client) as an optional port, and
 * the handler only sees `unavailable`.
 *
 * Shared ids keep desktop main's dispositions (main/local-only/policy.ts).
 * The daemon-only skill.discover id mirrors main's skills.update-check
 * settings. Register new network primitives in docs/local-only/network-calls.yaml.
 * Discovery and previews use its existing allowlisted-https.ts chokepoint.
 */

declare const __CANOPY_LOCAL_ONLY__: boolean | undefined;
declare const __CANOPY_SELF_HOST__: boolean | undefined;
declare const __CANOPY_E2E__: boolean | undefined;

export type DaemonBuildProfile = 'default' | 'local-only' | 'self-host';

/** Third-party calls subject to the daemon's automatic egress policy. */
export type DaemonAutomaticCallId =
  | 'marketplace.manifest-preview'
  | 'skill.discover'
  | 'runtime.npm-download';

type DaemonCallDisposition = 'on' | 'off';

/** Local-only dispositions. `off`: the call never happens. */
const LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS = {
  // Background GitHub read when a catalog plugin detail opens (api.github.com
  // and raw.githubusercontent.com).
  'marketplace.manifest-preview': 'off',
  // User-requested public GitHub trees and raw SKILL.md files.
  'skill.discover': 'off',
  // Managed runtime downloads (CAN-9909: the pinned CLIs the daemon
  // installs); only an already installed runtime is used.
  'runtime.npm-download': 'off',
} as const satisfies Record<DaemonAutomaticCallId, DaemonCallDisposition>;

/**
 * Self-host dispositions. Only a call that goes to the configured server and
 * nowhere else may be `on`; GitHub is a third party.
 */
const SELF_HOST_DAEMON_AUTOMATIC_CALLS = {
  'marketplace.manifest-preview':
    LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS['marketplace.manifest-preview'],
  'skill.discover': LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS['skill.discover'],
  'runtime.npm-download':
    LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS['runtime.npm-download'],
} as const satisfies Record<DaemonAutomaticCallId, DaemonCallDisposition>;

/**
 * The profile this daemon was built for. Read with `typeof` guards, so
 * source runs and tests that never define the constants see `default`. The
 * E2E seams mirror execution-engine's `isLocalOnlyBuild()` and
 * `isSelfHostBuild()`; non-E2E builds define `__CANOPY_E2E__` false, so the
 * environment can never change a shipped daemon's profile. Local-only wins
 * when both are on, as in desktop main.
 */
export function daemonBuildProfile(): DaemonBuildProfile {
  if (
    (typeof __CANOPY_LOCAL_ONLY__ === 'boolean' && __CANOPY_LOCAL_ONLY__) ||
    (typeof __CANOPY_E2E__ !== 'undefined' &&
      __CANOPY_E2E__ &&
      process.env.CANOPY_E2E_LOCAL_ONLY === '1')
  )
    return 'local-only';
  if (
    (typeof __CANOPY_SELF_HOST__ === 'boolean' && __CANOPY_SELF_HOST__) ||
    (typeof __CANOPY_E2E__ !== 'undefined' &&
      __CANOPY_E2E__ &&
      process.env.CANOPY_E2E_SELF_HOST === '1')
  )
    return 'self-host';
  return 'default';
}

function isKnownCallId(id: string): id is DaemonAutomaticCallId {
  return Object.prototype.hasOwnProperty.call(
    LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS,
    id,
  );
}

/**
 * Whether an automatic third-party call may run in `profile`. Always true for
 * a known id in a default build. An id outside the table is refused in every
 * profile, so an unregistered call fails closed.
 */
export function allowsAutomaticDaemonCall(
  id: DaemonAutomaticCallId,
  profile: DaemonBuildProfile = daemonBuildProfile(),
): boolean {
  if (!isKnownCallId(id)) return false;
  // Widened, so a disposition that later turns `on` needs no change here.
  let table: Readonly<Record<DaemonAutomaticCallId, DaemonCallDisposition>>;
  switch (profile) {
    case 'default':
      return true;
    case 'local-only':
      table = LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS;
      break;
    case 'self-host':
      table = SELF_HOST_DAEMON_AUTOMATIC_CALLS;
      break;
  }
  return table[id] === 'on';
}

/** The host port daemon outbound code receives instead of the profile. */
export interface DaemonEgressPolicy {
  readonly profile: DaemonBuildProfile;
  allowsAutomaticDaemonCall(id: DaemonAutomaticCallId): boolean;
}

/**
 * Child-process telemetry and nonessential-traffic opt-outs applied whenever
 * the daemon runs in an egress-guarded build (`local-only` or `self-host`),
 * matching `@canopy/execution-engine/node/local-only-build`'s
 * `LOCAL_ONLY_CHILD_ENV`.
 */
export const DAEMON_GUARDED_CHILD_OPT_OUT_ENV: Readonly<
  Record<string, string>
> = Object.freeze({
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_TELEMETRY: '1',
  DO_NOT_TRACK: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_BUG_COMMAND: '1',
});

/**
 * Applies `DAEMON_GUARDED_CHILD_OPT_OUT_ENV` to `env` in place when `policy`
 * is egress-guarded (`local-only` or `self-host`), and returns `env`. A no-op
 * in default builds.
 */
export function applyDaemonGuardedChildEnv<
  T extends Record<string, string | undefined>,
>(env: T, policy: DaemonEgressPolicy = createDaemonEgressPolicy()): T {
  if (policy.profile === 'default') {
    return env;
  }
  return Object.assign(env, DAEMON_GUARDED_CHILD_OPT_OUT_ENV);
}

/**
 * The policy for this build's profile (or `profile`, for tests). The profile
 * is fixed at construction, so a port handed to a module cannot change.
 */
export function createDaemonEgressPolicy(
  profile: DaemonBuildProfile = daemonBuildProfile(),
): DaemonEgressPolicy {
  return Object.freeze({
    profile,
    allowsAutomaticDaemonCall: (id: DaemonAutomaticCallId): boolean =>
      allowsAutomaticDaemonCall(id, profile),
  });
}
