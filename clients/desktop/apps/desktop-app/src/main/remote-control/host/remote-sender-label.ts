import { resolveRemoteBridgeSender } from './bridge-window';

let controllerNameOf: ((deviceId: string) => string | null) | undefined;

export function setRemoteControllerNameResolver(
  resolve: (deviceId: string) => string | null,
): void {
  controllerNameOf = resolve;
}

const REMOTE_SENDER_LABEL_MAX = 64;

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
