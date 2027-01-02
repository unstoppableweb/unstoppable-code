export function isLocalOnlyBuild(): boolean {
  return (
    (typeof __CANOPY_LOCAL_ONLY__ === 'boolean' && __CANOPY_LOCAL_ONLY__) ||
    (typeof __CANOPY_E2E__ !== 'undefined' &&
      __CANOPY_E2E__ &&
      process.env.CANOPY_E2E_LOCAL_ONLY === '1')
  );
}

export function isSelfHostBuild(): boolean {
  return (
    !isLocalOnlyBuild() &&
    ((typeof __CANOPY_SELF_HOST__ === 'boolean' && __CANOPY_SELF_HOST__) ||
      (typeof __CANOPY_E2E__ !== 'undefined' &&
        __CANOPY_E2E__ &&
        process.env.CANOPY_E2E_SELF_HOST === '1'))
  );
}

export function isEgressGuardedBuild(): boolean {
  return isLocalOnlyBuild() || isSelfHostBuild();
}

export const CLAUDE_NONESSENTIAL_TRAFFIC_OPT_OUT_ENV = Object.freeze({
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
});

export const GENERIC_TELEMETRY_OPT_OUT_ENV = Object.freeze({
  DISABLE_TELEMETRY: '1',
  DO_NOT_TRACK: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_BUG_COMMAND: '1',
});

export const LOCAL_ONLY_CHILD_ENV: Readonly<Record<string, string>> =
  Object.freeze({
    ...CLAUDE_NONESSENTIAL_TRAFFIC_OPT_OUT_ENV,
    ...GENERIC_TELEMETRY_OPT_OUT_ENV,
  });

export function applyLocalOnlyChildEnv<
  T extends Record<string, string | undefined>,
>(env: T): T {
  if (!isEgressGuardedBuild()) {
    return env;
  }
  return Object.assign(env, LOCAL_ONLY_CHILD_ENV);
}
