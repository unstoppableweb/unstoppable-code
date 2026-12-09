import {
  isAgenticCoreConfigured,
  isAgenticCoreEnabledByDeployment,
} from '../agentic-core/config';

/** {@link resolveCloudSurface}'s answer for this runtime. */
export type CloudSurfaceState = 'available' | 'unconfigured' | 'disabled';

function cloudSurfaceState(): CloudSurfaceState {
  // The Portal browser harness is hermetic and runs without Agentic Core.
  // Under the harness marker this opt-in is the ONLY input: a spec that sets
  // it exercises the cloud surface, and every other spec sees it off. The
  // harness owns both variables; ordinary local development never sets the
  // marker. The `NODE_ENV` test sits in the same expression as the marker read
  // so a production build strips the seam (CAN-8179). It stays ahead of the
  // configuration check, so development harness specs need no
  // `AGENTIC_CORE_*` values.
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1'
  ) {
    return process.env.CANOPY_PORTAL_E2E_CLOUD_AGENTS === '1'
      ? 'available'
      : 'disabled';
  }
  if (!isAgenticCoreEnabledByDeployment()) return 'disabled';
  if (!isAgenticCoreConfigured()) return 'unconfigured';
  return 'available';
}

/**
 * Whether the cloud (Agentic Core) surface is open (CAN-7958). It is the same
 * for every caller, guests included, as the retired `canopy-cloud-agents` flag
 * was. Guests are refused before this runs: `/api/cloud/*` through
 * `getCurrentSessionUser`'s default policy (`cloudSurfaceRefusal`), MCP tools
 * through `loadMcpPrincipal`, and `/portal/workflows` through
 * `resolveWebWorkflowsUser`.
 *
 * 1. Under the portal E2E harness, outside a production build, its opt-in is
 *    the only input. A production build compiles this step out (CAN-8179).
 * 2. `AGENTIC_CORE_ENABLED=false` (Helm's kill switch) → `disabled`.
 * 3. Any of the three `AGENTIC_CORE_*` connection settings missing →
 *    `unconfigured`. The API answers 501 `capability_unavailable` and pages
 *    hide the cloud UI, instead of rendering it and failing every call.
 * 4. Otherwise → `available`.
 */
export function resolveCloudSurface(): Promise<CloudSurfaceState> {
  return Promise.resolve(cloudSurfaceState());
}

/**
 * Whether the cloud surface is `available` to a browser (Chat tab) user: the
 * `/chat` page resolves this server-side and threads the boolean down so the
 * Cloud sidebar section and the cloud bootstrap hook stay inert when it is
 * off, and `cloudRoute` re-checks it so every `/api/cloud/*` endpoint 404s
 * while the surface is off.
 */
export function isCloudAgentsEnabledForBrowserUser(): Promise<boolean> {
  return Promise.resolve(cloudSurfaceState() === 'available');
}
