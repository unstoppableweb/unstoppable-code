export * from '@canopy/protocol/remote-control';
import {
  CHANNEL_UNAVAILABLE_CODE,
  UNKNOWN_METHOD_CODE,
  unknownMethodMessage,
} from '@canopy/protocol/remote-control';
import { RpcRemoteError } from './transport/rpc-peer';

export function isUnknownRemoteMethodError(
  error: unknown,
  method: string,
): boolean {
  return (
    error instanceof RpcRemoteError &&
    (error.code === UNKNOWN_METHOD_CODE ||
      error.message === unknownMethodMessage(method))
  );
}

export function isRemoteChannelUnavailableError(error: unknown): boolean {
  return (
    error instanceof RpcRemoteError && error.code === CHANNEL_UNAVAILABLE_CODE
  );
}
