import { CanopyClientError } from '@canopy/core-client';
import type { CanopyOperationError } from '@canopy/core-runtime';

const DAEMON_CLIENT_ERROR: unique symbol = Symbol('canopy.daemonClientError');

export function carriedDaemonError(
  value: unknown,
): CanopyClientError | undefined {
  try {
    if (value instanceof CanopyClientError) return value;
    if (typeof value !== 'object' || value === null) return undefined;
    const carried: unknown = Object.getOwnPropertyDescriptor(
      value,
      DAEMON_CLIENT_ERROR,
    )?.value;
    return carried instanceof CanopyClientError ? carried : undefined;
  } catch {
    return undefined;
  }
}

export function carryDaemonError<Rebuilt extends Error>(
  rebuilt: Rebuilt,
  original: unknown,
): Rebuilt {
  const daemon = carriedDaemonError(original);
  if (daemon)
    Object.defineProperty(rebuilt, DAEMON_CLIENT_ERROR, {
      value: daemon,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  return rebuilt;
}

export function legacyOperationError(error: CanopyOperationError): Error {
  return carryDaemonError(new Error(error.payload.message), error);
}
