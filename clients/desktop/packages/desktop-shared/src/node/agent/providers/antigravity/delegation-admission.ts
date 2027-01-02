import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { getRawAntigravityModelId } from '@canopy/execution-engine/lib/antigravity-models';

export type AntigravityChildAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: string };

export const ANTIGRAVITY_DELEGATE_MODEL_REQUIRED =
  'Choose a Google subscription model.';

export function antigravityDelegateRawModel(
  runtimeModelId: string,
): string | undefined {
  const raw = getRawAntigravityModelId(runtimeModelId);
  return raw?.startsWith('gemini-') ? raw : undefined;
}

export type AntigravityNativeDiscoveryIsolation =
  | { readonly qualified: true }
  | { readonly qualified: false; readonly reason: string };

export function antigravityNativeDiscoveryIsolation(): AntigravityNativeDiscoveryIsolation {
  return { qualified: true };
}

export function antigravityChildAdmission(): AntigravityChildAdmission {
  if (hostOperatingSystem() !== 'darwin')
    return {
      admitted: false,
      reason:
        "Antigravity delegates aren't available on this platform yet. Choose another model.",
    };
  const isolation = antigravityNativeDiscoveryIsolation();
  if (!isolation.qualified)
    return { admitted: false, reason: isolation.reason };
  return { admitted: true };
}
