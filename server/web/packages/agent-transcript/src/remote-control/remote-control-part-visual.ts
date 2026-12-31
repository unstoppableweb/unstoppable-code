import {
  readRemoteControlChatPartVisual,
  type RemoteControlChatPart,
} from '@canopy/protocol/remote-control/shell';

export function remoteControlPartHasVisual(
  part: RemoteControlChatPart,
): boolean {
  return readRemoteControlChatPartVisual(part) !== null;
}
