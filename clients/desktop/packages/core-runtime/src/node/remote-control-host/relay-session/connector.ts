import type {
  DeviceRelayDeviceInfo,
  DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import {
  RelayClient,
  createWebSocketRelaySocketFactory,
} from '@canopy/remote-session';
import type { RemoteControlRelayConnector } from './relay-port';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

function encryptedOrLocal(
  token: DeviceRelayTokenResponse,
): DeviceRelayTokenResponse {
  const { protocol, hostname } = new URL(token.relayUrl);
  if (
    protocol === 'wss:' ||
    (protocol === 'ws:' && LOOPBACK_HOSTS.has(hostname))
  )
    return token;
  throw new Error('The relay address is not encrypted.');
}

export const webSocketRelayConnector: RemoteControlRelayConnector = {
  connect: ({ host, hostInfo, mintToken, onProblem }) => {
    let relayText: string | undefined;
    let announcedName: string | undefined;
    const client = new RelayClient({
      kind: 'desktop',
      mintToken: async (): Promise<DeviceRelayTokenResponse> =>
        encryptedOrLocal(await mintToken()),
      deviceInfo: (): DeviceRelayDeviceInfo => {
        announcedName = hostInfo.name;
        return {
          ...host,
          ...hostInfo,
          name: announcedName,
          acceptsRemoteControl: true,
        };
      },
      createSocket: createWebSocketRelaySocketFactory(WebSocket),
      onRelayError: (code, message): void => {
        relayText = message;
        onProblem(`The relay answered ${code}.`);
      },
      onStatusChange: (status, detail): void => {
        if (status === 'connected') {
          onProblem(null);
          if (hostInfo.name !== announcedName) client.announce();
        } else if (detail && detail !== relayText) onProblem(detail);
        else if (status === 'unavailable') onProblem('The relay hung up.');
      },
    });
    return {
      transport: client,
      getPeer: (deviceId) => client.getPeer(deviceId),
      connected: () => client.connectionStatus === 'connected',
      announce: () => client.announce(),
      start: () => client.start(),
      stop: () => client.stop(),
    };
  },
};
