export const CLOUD_SANDBOX_NOT_AWAKE_CODES = [
  'SANDBOX_NOT_READY',
  'SANDBOX_STOPPING',
  'SANDBOX_MATERIALIZATION_FAILED',
  'SANDBOX_SESSION_EXPIRED',
] as const;
export type CloudSandboxNotAwakeCode =
  (typeof CLOUD_SANDBOX_NOT_AWAKE_CODES)[number];
export function isCloudSandboxNotAwakeCode(
  code: unknown,
): code is CloudSandboxNotAwakeCode {
  return (
    typeof code === 'string' &&
    CLOUD_SANDBOX_NOT_AWAKE_CODES.some((candidate) => candidate === code)
  );
}

export type CloudSandboxStatus =
  | { readonly kind: 'ready' }
  | { readonly kind: 'waking' }
  | { readonly kind: 'sleeping' }
  | { readonly kind: 'no-sandbox' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'expired' };

export function sandboxStatusOf(
  notAwake: {
    readonly code: CloudSandboxNotAwakeCode;
    readonly wakeAllowed: boolean;
  },
  wakePending: boolean,
): CloudSandboxStatus {
  switch (notAwake.code) {
    case 'SANDBOX_SESSION_EXPIRED':
      return { kind: wakePending ? 'waking' : 'sleeping' };
    case 'SANDBOX_MATERIALIZATION_FAILED':
      return { kind: wakePending ? 'waking' : 'failed' };
    case 'SANDBOX_STOPPING':
      return { kind: wakePending ? 'waking' : 'sleeping' };
    case 'SANDBOX_NOT_READY':
      return {
        kind: wakePending
          ? 'waking'
          : !notAwake.wakeAllowed
            ? 'no-sandbox'
            : 'sleeping',
      };
  }
}

export function cloudSandboxWakeAllowed(
  code: CloudSandboxNotAwakeCode,
  details: unknown,
): boolean {
  return (
    code === 'SANDBOX_STOPPING' ||
    (code === 'SANDBOX_NOT_READY' && wakeAllowedFromDetails(details))
  );
}

export function wakeAllowedFromDetails(details: unknown): boolean {
  if (
    typeof details === 'object' &&
    details !== null &&
    'wakeAllowed' in details &&
    details.wakeAllowed === false
  ) {
    return false;
  }
  return true;
}

export const CLOUD_SANDBOX_SLEEPING_REASON = 'sandbox_sleeping';

export function cloudSandboxNotAwakeFromDetails(details: unknown): {
  readonly code: CloudSandboxNotAwakeCode;
  readonly wakeAllowed: boolean;
} | null {
  if (
    typeof details !== 'object' ||
    details === null ||
    !('reason' in details) ||
    details.reason !== CLOUD_SANDBOX_SLEEPING_REASON
  )
    return null;
  const cloudCode = 'cloudCode' in details ? details.cloudCode : undefined;
  return {
    code: isCloudSandboxNotAwakeCode(cloudCode)
      ? cloudCode
      : 'SANDBOX_NOT_READY',
    wakeAllowed: wakeAllowedFromDetails(details),
  };
}
