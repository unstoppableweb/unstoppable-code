import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOneWindowSessionPolicy } from '../one-window-session-policy';
import { PairedComputerConnections } from '../paired-computer-connections';
import type { HostBridge } from '../../host/bridge-window';
import { RemoteHostSession } from '../../host/host-session';
import { RemoteUploadStore } from '../../host/uploads';
import { REMOTE_PROTOCOL_VERSION } from '../../remote-protocol';
import type { SecureSession } from '../../transport/session-manager';
import { flushRelay, InMemoryRelayHub } from '../../__tests__/in-memory-relay';
import {
  createTestDevice,
  openControlSession,
} from '../../__tests__/session-pair';

const VERSION = {
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  appVersion: '1.4.0',
};
const NOT_CONNECTED = 'That computer is not connected.';

async function waitUntil(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (check()) return;
    await flushRelay(5);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting until ${what}.`);
}

describe("a join-only hold on a paired computer's connection (CAN-8483)", () => {
  let connections: PairedComputerConnections | null = null;
  const hosts: RemoteHostSession[] = [];

  afterEach(() => {
    connections?.closeAll();
    connections = null;
    for (const host of hosts.splice(0)) host.rpc.close('closed');
  });

  it('is refused, opening nothing, unless a session another hold keeps open is live', async () => {
    const studio = { deviceId: 'studio-device', publicKey: 'studio-key' };
    // Never finishes connecting, like a session reconnecting after a drop.
    const connect = jest.fn(() => new Promise<SecureSession>(() => undefined));
    const open = new PairedComputerConnections({
      policy: createOneWindowSessionPolicy(VERSION),
      version: VERSION,
      connect,
    });
    connections = open;
    expect(() => open.hold(studio, { joinOnly: true })).toThrow(NOT_CONNECTED);
    await Promise.resolve();
    expect(connect).not.toHaveBeenCalled();
    expect(open.connectionState(studio.deviceId)).toBeNull();

    // Another hold keeps the connection, but no session is live there.
    const other = open.hold(studio);
    await Promise.resolve();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(open.connectionState(studio.deviceId)).toEqual({
      status: 'connecting',
    });
    expect(() => open.hold(studio, { joinOnly: true })).toThrow(NOT_CONNECTED);

    // Once that hold lets go, nothing keeps the connection wanted.
    other.release();
    expect(open.connectionState(studio.deviceId)).toBeNull();
    expect(() => open.hold(studio, { joinOnly: true })).toThrow(NOT_CONNECTED);
    await Promise.resolve();
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('joins a live session another hold opened and keeps it after that hold lets go', async () => {
    const hub = new InMemoryRelayHub();
    const laptop = createTestDevice(hub, 'Laptop');
    const studio = createTestDevice(hub, 'Studio');
    await flushRelay();
    const bridge: HostBridge = {
      getChatInterest: () => undefined,
      window: null,
      invoke: () => Promise.resolve(null),
      post: () => undefined,
      onPush: () => () => undefined,
      onClosed: () => () => undefined,
      destroy: () => undefined,
    };
    const connect = jest.fn(async (): Promise<SecureSession> => {
      const { initiator, responder } = await openControlSession(laptop, studio);
      hosts.push(
        new RemoteHostSession({
          session: responder,
          kind: 'desktop',
          attributedDeviceId: responder.peerDeviceId,
          createBridge: (): Promise<HostBridge> => Promise.resolve(bridge),
          mainWindowPushes: {
            subscribe: (): (() => void) => (): void => undefined,
          },
          uploads: new RemoteUploadStore(join(tmpdir(), 'join-only-uploads')),
          readFile: (): Promise<never> =>
            Promise.reject(new Error('no reads in this test')),
          disposition: (): 'tunnel' => 'tunnel',
          isAuthorized: (): boolean => true,
          version: VERSION,
          hello: (): { name: string; platform: 'darwin' } => ({
            name: 'Studio',
            platform: 'darwin',
          }),
          onClose: (): void => undefined,
        }),
      );
      return initiator;
    });
    const live = new PairedComputerConnections({
      policy: createOneWindowSessionPolicy(VERSION),
      version: VERSION,
      connect,
      minRetryDelayMs: 1,
      maxRetryDelayMs: 5,
    });
    connections = live;
    const computer = {
      deviceId: studio.identity.deviceId,
      publicKey: studio.identity.publicKey,
    };

    const other = live.hold(computer);
    await waitUntil(
      () => live.connectionState(computer.deviceId)?.status === 'connected',
      'the session is live',
    );
    const joined = live.hold(computer, { joinOnly: true });
    expect(joined.held).toBe(true);

    other.release();
    await flushRelay();
    expect(joined.held).toBe(true);
    expect(live.connectionState(computer.deviceId)?.status).toBe('connected');
    // It shared the session the other hold opened.
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
