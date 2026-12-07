import { CanopyClientError } from '@canopy/core-client';
import type { CanopyOperationError } from '@canopy/core-runtime';

/**
 * The key of the own property that carries the daemon's client error on an
 * error rebuilt from it (CAN-8606). Module-local, so nothing else can set it.
 * Only main's reference lookup reads it; presentation never does.
 */
const DAEMON_CLIENT_ERROR: unique symbol = Symbol('canopy.daemonClientError');

/** The daemon's client error this value is, or carries. */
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
    // A value that cannot be read carries nothing.
    return undefined;
  }
}

/**
 * Carries the daemon's client error from the error a refusal was rebuilt
 * from onto the rebuilt one, as an own, non-enumerable, read-only property.
 * Anything else leaves the rebuilt error as it is.
 */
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

/**
 * The plain error a legacy IPC handler throws for a typed failure with no
 * host cause: its message, carrying the daemon's client error when the
 * failure came from the daemon.
 */
export function legacyOperationError(error: CanopyOperationError): Error {
  return carryDaemonError(new Error(error.payload.message), error);
}
