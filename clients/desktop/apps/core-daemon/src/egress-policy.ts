declare const __CANOPY_LOCAL_ONLY__: boolean | undefined;
declare const __CANOPY_SELF_HOST__: boolean | undefined;
declare const __CANOPY_E2E__: boolean | undefined;

export type DaemonBuildProfile = 'default' | 'local-only' | 'self-host';

export type DaemonAutomaticCallId =
  | 'marketplace.manifest-preview'
  | 'skill.discover'
  | 'runtime.npm-download'
  | 'account-proxy.model-catalog'
  | 'github.pr-poll';

type DaemonCallDisposition = 'on' | 'off';

const LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS = {
  'marketplace.manifest-preview': 'off',
  'skill.discover': 'off',
  'runtime.npm-download': 'off',
  'account-proxy.model-catalog': 'off',
  'github.pr-poll': 'off',
} as const satisfies Record<DaemonAutomaticCallId, DaemonCallDisposition>;

const SELF_HOST_DAEMON_AUTOMATIC_CALLS = {
  'marketplace.manifest-preview':
    LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS['marketplace.manifest-preview'],
  'skill.discover': LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS['skill.discover'],
  'runtime.npm-download':
    LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS['runtime.npm-download'],
  'account-proxy.model-catalog':
    LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS['account-proxy.model-catalog'],
  'github.pr-poll': LOCAL_ONLY_DAEMON_AUTOMATIC_CALLS['github.pr-poll'],
} as const satisfies Record<DaemonAutomaticCallId, DaemonCallDisposition>;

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

export function allowsAutomaticDaemonCall(
  id: DaemonAutomaticCallId,
  profile: DaemonBuildProfile = daemonBuildProfile(),
): boolean {
  if (!isKnownCallId(id)) return false;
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

export interface DaemonEgressPolicy {
  readonly profile: DaemonBuildProfile;
  allowsAutomaticDaemonCall(id: DaemonAutomaticCallId): boolean;
}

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

export function applyDaemonGuardedChildEnv<
  T extends Record<string, string | undefined>,
>(env: T, policy: DaemonEgressPolicy = createDaemonEgressPolicy()): T {
  if (policy.profile === 'default') {
    return env;
  }
  return Object.assign(env, DAEMON_GUARDED_CHILD_OPT_OUT_ENV);
}

export function createDaemonEgressPolicy(
  profile: DaemonBuildProfile = daemonBuildProfile(),
): DaemonEgressPolicy {
  return Object.freeze({
    profile,
    allowsAutomaticDaemonCall: (id: DaemonAutomaticCallId): boolean =>
      allowsAutomaticDaemonCall(id, profile),
  });
}
