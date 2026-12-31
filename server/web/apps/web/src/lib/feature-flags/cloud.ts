import {
  isAgenticCoreConfigured,
  isAgenticCoreEnabledByDeployment,
} from '../agentic-core/config';

export type CloudSurfaceState = 'available' | 'unconfigured' | 'disabled';

function cloudSurfaceState(): CloudSurfaceState {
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

export function resolveCloudSurface(): Promise<CloudSurfaceState> {
  return Promise.resolve(cloudSurfaceState());
}

export function isCloudAgentsEnabledForBrowserUser(): Promise<boolean> {
  return Promise.resolve(cloudSurfaceState() === 'available');
}
