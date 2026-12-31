import type { CoreUpdateRemotePolicy } from '@canopy/core-runtime/update';

let provider: CoreUpdateRemotePolicy | null = null;
const listeners = new Set<() => void>();

export function notifyRemoteUpdatePolicyChanged(): void {
  for (const listener of [...listeners]) listener();
}

export function setRemoteUpdatePolicy(
  policy: CoreUpdateRemotePolicy | null,
): void {
  provider = policy;
  notifyRemoteUpdatePolicyChanged();
}

export const remoteUpdatePolicy: CoreUpdateRemotePolicy = {
  allowed: () => provider?.allowed() ?? false,
  nameOf: (principalId) => provider?.nameOf(principalId) ?? null,
  subscribe: (listener) => {
    listeners.add(listener);
    return (): void => {
      listeners.delete(listener);
    };
  },
};
