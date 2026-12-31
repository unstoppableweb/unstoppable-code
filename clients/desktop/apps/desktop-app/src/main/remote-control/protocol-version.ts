import { oneWindowHostChannels } from '@canopy/protocol/remote-control/channels';
import {
  DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION,
  type HelloResult,
  type RemoteVersion,
} from './remote-protocol';

export function compatibleRemoteVersions(
  left: RemoteVersion,
  right: RemoteVersion,
): boolean {
  return left.protocolVersion === right.protocolVersion;
}

export function oneWindowHostCompatible(
  hello: HelloResult,
  local: RemoteVersion,
): boolean {
  return (
    local.protocolVersion >= DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION &&
    oneWindowHostChannels(hello, local) !== null
  );
}

export function describeHostVersionMismatch(
  hostName: string,
  hostAppVersion: string,
  host: RemoteVersion | null,
  local: RemoteVersion,
): string {
  const hostIsOlder =
    host === null || host.protocolVersion < local.protocolVersion;
  const update = hostIsOlder ? hostName : 'this computer';
  return `${hostName} runs version ${hostAppVersion}, which this computer (version ${local.appVersion}) can't control. Update ${update} to connect.`;
}

export function describeLegacyControllerRefusal(
  hostName: string,
  host: RemoteVersion,
): string {
  return `${hostName} runs version ${host.appVersion}, which this computer can't control. Update this computer to connect.`;
}

export function currentRemoteVersion(
  appVersion: string,
  env: NodeJS.ProcessEnv = process.env,
  e2e: boolean = false,
): RemoteVersion {
  const override = e2e
    ? Number(env.CANOPY_E2E_REMOTE_PROTOCOL_VERSION?.trim() ?? '')
    : Number.NaN;
  return {
    protocolVersion:
      Number.isInteger(override) && override > 0
        ? override
        : REMOTE_PROTOCOL_VERSION,
    appVersion,
  };
}
