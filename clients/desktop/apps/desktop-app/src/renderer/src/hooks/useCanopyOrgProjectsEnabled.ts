import { organizationProjectsAvailableInBuild } from '@/lib/local-only-build';

/**
 * Whether this desktop offers organization projects (CAN-611): the
 * Personal/organization context switcher, org project catalog rows, and the
 * org-mode Add project flow. Off in a local-only build, matching the desktop
 * client's `orgProjects` capability. Renderer reads are presentation only;
 * the main process and the server re-check at every operation boundary.
 *
 * The value is fixed for the window's lifetime, so stores and action
 * handlers call it directly, including while a store builds its initial
 * state.
 */
export function organizationProjectsAvailable(): boolean {
  return organizationProjectsAvailableInBuild();
}

/** Hook form of {@link organizationProjectsAvailable}. */
export function useCanopyOrgProjectsEnabled(): boolean {
  return organizationProjectsAvailable();
}
