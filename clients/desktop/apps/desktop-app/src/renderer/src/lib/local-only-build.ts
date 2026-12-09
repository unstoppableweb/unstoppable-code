/**
 * The renderer's view of the local-only and self-host build profiles
 * (docs/local-only-build.md). The renderer cannot read `process.env`, so it
 * cannot evaluate the E2E seams itself: preload evaluates each profile once
 * and exposes it as the static `window.api.localOnlyBuild` and
 * `window.api.selfHostBuild` constants. Absent (a remote window, tests, an
 * older preload) means a normal build.
 *
 * Read them only from the desktop capability adapter and the few surfaces
 * `check:local-only-egress` allows; shared components take capabilities
 * instead.
 */
export function isLocalOnlyBuild(): boolean {
  if (typeof window === 'undefined') return false;
  return window.api?.localOnlyBuild === true;
}

/**
 * True in a self-host build. Preload already reports false whenever the
 * local-only profile is on; the extra check keeps the two exclusive even if
 * an older preload exposed both.
 */
export function isSelfHostBuild(): boolean {
  if (typeof window === 'undefined') return false;
  return !isLocalOnlyBuild() && window.api?.selfHostBuild === true;
}

/** True in either profile, the builds that run the egress guard. */
export function isEgressGuardedBuild(): boolean {
  return isLocalOnlyBuild() || isSelfHostBuild();
}

/**
 * Organization projects are stored with the hosted organization, so a
 * local-only build offers none; self-host and hosted builds do. The desktop
 * client's `orgProjects` capability states the same rule. Desktop stores read
 * this predicate directly because some evaluate it while building their
 * initial state, before the client adapter module has initialized.
 */
export function organizationProjectsAvailableInBuild(): boolean {
  return !isLocalOnlyBuild();
}

/**
 * A hosted cloud account exists only outside a local-only build. The desktop
 * client's `cloudAccount` capability is off exactly when this is false: the
 * client applies its local-only overrides on `isLocalOnlyBuild()`. Feature
 * code reads the capability; only stores read this, so they stay off the
 * client adapter.
 */
export function cloudAccountAvailableInBuild(): boolean {
  return !isLocalOnlyBuild();
}
