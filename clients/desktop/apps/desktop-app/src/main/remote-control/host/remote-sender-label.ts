import { resolveRemoteBridgeSender } from './bridge-window';

let controllerNameOf: ((deviceId: string) => string | null) | undefined;

/** Set at startup: a controller's name from this computer's pairing record. */
export function setRemoteControllerNameResolver(
  resolve: (deviceId: string) => string | null,
): void {
  controllerNameOf = resolve;
}

const REMOTE_SENDER_LABEL_MAX = 64;

/**
 * Display-only name of the controller behind a bridge sender (CAN-7947),
 * from this computer's own pairing record, never from a payload. Bounded
 * plain text; never used for lookup, routing or a decision.
 */
export function remoteBridgeSenderLabel(sender: {
  id: number;
}): string | undefined {
  const deviceId = resolveRemoteBridgeSender(sender);
  const name = deviceId ? controllerNameOf?.(deviceId) : null;
  const label = name
    ?.replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, REMOTE_SENDER_LABEL_MAX);
  return label ? label : undefined;
}
