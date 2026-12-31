import { classifyError } from '@canopy/protocol/app-errors/classification';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  PairedComputerUpdateAction,
  RemoteHostUpdateStatus,
} from '@canopy/desktop-shared/types';
import {
  RemoteChannelUnavailableError,
  type AppAdvisorWindowStateParams,
  type DialogOpenResult,
  type HelloParams,
  type HelloResult,
  type RemoteVersion,
} from '../remote-protocol';
import type { SecureSession } from '../transport/session-manager';
import { RemoteHostConnection } from './host-connection';
import {
  PAIRED_EXPIRY_CHANNELS,
  PAIRED_LIVE_ONLY_CHANNELS,
  pairedInvokeDeadlineMs,
} from './paired-invoke-deadlines';
import type { HostUpdateAllowed, LocalRelease } from './host-update';

export type HelloControllerProfile = NonNullable<HelloParams['controller']>;

export interface WindowlessSessionPolicy {
  controllerProfile: () => HelloControllerProfile;
  allowsChannel: (channel: string, hello: HelloResult) => boolean;
  allowsInvocation: (
    channel: string,
    args: readonly unknown[],
    hello: HelloResult,
  ) => boolean;
  prepareInvocation?: (
    channel: string,
    args: readonly unknown[],
    hello: HelloResult,
  ) => unknown[];
}

export type PairedComputerEvent =
  | {
      type: 'push';
      deviceId: string;
      channel: string;
      args: unknown[];
    }
  | { type: 'reconnected'; deviceId: string }
  | { type: 'closed'; deviceId: string }
  | { type: 'state'; deviceId: string };

export type PairedComputerConnectionState =
  | { status: 'connecting' }
  | { status: 'connected'; hello: HelloResult; version: RemoteVersion }
  | {
      status: 'needs-update';
      hello: HelloResult;
      update: RemoteHostUpdateStatus | null;
    }
  | { status: 'ended'; message: string | null }
  | { status: 'error'; message: string | null };

export type PairedComputerListener = (event: PairedComputerEvent) => void;

export interface PairedComputerHold {
  readonly deviceId: string;
  readonly held: boolean;
  release(): void;
}

export interface PairedComputer {
  deviceId: string;
  publicKey: string;
}

class Hold implements PairedComputerHold {
  private releasedValue = false;

  constructor(
    readonly deviceId: string,
    private readonly onRelease: (hold: Hold) => void,
  ) {}

  get held(): boolean {
    return !this.releasedValue;
  }

  release(): void {
    if (this.releasedValue) return;
    this.releasedValue = true;
    this.onRelease(this);
  }

  drop(): void {
    this.releasedValue = true;
  }
}

interface Entry {
  connection: RemoteHostConnection;
  holds: Set<Hold>;
}

export interface PairedComputerConnectionsOptions {
  policy: WindowlessSessionPolicy | null;
  version: RemoteVersion;
  release?: LocalRelease;
  connect: (computer: PairedComputer) => Promise<SecureSession>;
  log?: (message: string, context?: unknown) => void;
  minRetryDelayMs?: number;
  maxRetryDelayMs?: number;
}

const NO_DIALOG: DialogOpenResult = { canceled: true, filePaths: [] };
const NO_APP_ADVISOR_WINDOW: AppAdvisorWindowStateParams = {
  open: false,
  focused: false,
};

export class PairedComputerConnections {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<PairedComputerListener>();
  private readonly queued: PairedComputerEvent[] = [];
  private delivering = false;
  private policy: WindowlessSessionPolicy | null;

  constructor(private readonly options: PairedComputerConnectionsOptions) {
    this.policy = options.policy;
  }

  get enabled(): boolean {
    return this.policy !== null;
  }

  setPolicy(policy: WindowlessSessionPolicy | null): void {
    if (policy === this.policy) return;
    this.policy = policy;
    this.closeAll();
  }

  connectionState(deviceId: string): PairedComputerConnectionState | null {
    const connection = this.entries.get(deviceId)?.connection;
    if (!connection) return null;
    const incompatible = connection.incompatibleHostInfo;
    if (incompatible) {
      return {
        status: 'needs-update',
        hello: incompatible,
        update: connection.update,
      };
    }
    if (connection.status === 'connected' && connection.hasOpenSession) {
      const hello = connection.hostInfo;
      if (hello?.version)
        return { status: 'connected', hello, version: hello.version };
    }
    if (connection.ended) return { status: 'ended', message: connection.error };
    if (connection.status === 'error')
      return { status: 'error', message: connection.error };
    return { status: 'connecting' };
  }

  noteStatesChanged(): void {
    for (const deviceId of Array.from(this.entries.keys())) {
      this.emit({ type: 'state', deviceId });
    }
  }

  hold(
    computer: PairedComputer,
    options?: { joinOnly?: boolean },
  ): PairedComputerHold {
    const policy = this.policy;
    if (!policy) {
      throw classifyError(
        new Error('Connecting to another computer without its window is off.'),
        'external.state_changed',
      );
    }
    const existing = this.entries.get(computer.deviceId);
    if (
      options?.joinOnly === true &&
      this.connectionState(computer.deviceId)?.status !== 'connected'
    ) {
      throw classifyError(
        new Error('That computer is not connected.'),
        'external.state_changed',
      );
    }
    const hold = new Hold(computer.deviceId, (released) =>
      this.released(released),
    );
    if (existing) {
      existing.holds.add(hold);
      return hold;
    }
    const connection = this.createConnection(computer, policy);
    this.entries.set(computer.deviceId, {
      connection,
      holds: new Set([hold]),
    });
    connection.keepConnected();
    return hold;
  }

  async invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    stillWanted: () => boolean = () => true,
  ): Promise<unknown> {
    const { connection, policy } = this.usable(deviceId, channel);
    if (
      PAIRED_LIVE_ONLY_CHANNELS.has(channel) &&
      (connection.status !== 'connected' || !connection.hasOpenSession)
    )
      throw resumingError();
    await connection.ensure();
    const usable = (): void => {
      if (!this.isCurrent(deviceId, connection) || !stillWanted())
        throw closedError();
      if (!connection.hasOpenSession) throw closedError();
      if (connection.status !== 'connected') throw resumingError();
    };
    usable();
    if (PAIRED_EXPIRY_CHANNELS.has(channel)) {
      const suspensions = connection.suspensions;
      await connection.clockSettled();
      usable();
      if (connection.suspensions !== suspensions) throw resumingError();
    }
    const hello = connection.hostInfo;
    if (!hello) throw unavailable(channel);
    const outgoing = policy.prepareInvocation?.(channel, args, hello) ?? args;
    if (!policy.allowsInvocation(channel, outgoing, hello)) {
      throw unavailable(channel);
    }
    return connection.invokeOnOpenSession(
      channel,
      outgoing,
      pairedInvokeDeadlineMs(channel, outgoing),
    );
  }

  updateComputer(
    deviceId: string,
    action: PairedComputerUpdateAction,
    allowed?: HostUpdateAllowed,
  ): Promise<void> {
    const entry = this.policy ? this.entries.get(deviceId) : undefined;
    if (!entry) {
      return Promise.reject(
        classifyError(
          new Error('This computer is not connected to that computer.'),
          'external.state_changed',
        ),
      );
    }
    if (action === 'reconnect') {
      entry.connection.keepConnected();
      this.emit({ type: 'state', deviceId });
      return Promise.resolve();
    }
    return entry.connection.updateHost(action, allowed);
  }

  addListener(listener: PairedComputerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  retryNow(isOnline: (deviceId: string) => boolean): void {
    this.entries.forEach(({ connection }, deviceId) => {
      if (isOnline(deviceId)) connection.retryNow();
    });
  }

  close(deviceId: string): void {
    const entry = this.entries.get(deviceId);
    if (!entry) return;
    this.entries.delete(deviceId);
    entry.holds.forEach((hold) => hold.drop());
    entry.connection.release();
    this.emit({ type: 'closed', deviceId });
  }

  closeAll(): void {
    for (const deviceId of Array.from(this.entries.keys())) {
      this.close(deviceId);
    }
  }

  private isCurrent(
    deviceId: string,
    connection: RemoteHostConnection,
  ): boolean {
    return this.entries.get(deviceId)?.connection === connection;
  }

  private usable(
    deviceId: string,
    channel: string,
  ): { connection: RemoteHostConnection; policy: WindowlessSessionPolicy } {
    const policy = this.policy;
    if (
      !policy ||
      channel === IPC_CHANNELS.fileOpenExternal ||
      getRemoteChannelDisposition(channel) !== 'tunnel'
    ) {
      throw unavailable(channel);
    }
    const entry = this.entries.get(deviceId);
    if (!entry) {
      throw classifyError(
        new Error('This computer is not connected to that computer.'),
        'external.state_changed',
      );
    }
    return { connection: entry.connection, policy };
  }

  private createConnection(
    computer: PairedComputer,
    policy: WindowlessSessionPolicy,
  ): RemoteHostConnection {
    const { deviceId } = computer;
    const connection: RemoteHostConnection = new RemoteHostConnection({
      version: this.options.version,
      ...(this.options.release ? { release: this.options.release } : {}),
      ...(this.options.log ? { log: this.options.log } : {}),
      ...(this.options.minRetryDelayMs !== undefined
        ? { minRetryDelayMs: this.options.minRetryDelayMs }
        : {}),
      ...(this.options.maxRetryDelayMs !== undefined
        ? { maxRetryDelayMs: this.options.maxRetryDelayMs }
        : {}),
      controllerProfile: policy.controllerProfile,
      connect: (): Promise<SecureSession> => this.options.connect(computer),
      onPush: (channel, args, surface, fromLiveSession): void => {
        if (surface === 'app-advisor' || this.listeners.size === 0) return;
        if (!fromLiveSession) return;
        const hello = connection.hostInfo;
        if (!hello || !policy.allowsChannel(channel, hello)) return;
        this.emit({ type: 'push', deviceId, channel, args });
      },
      onDialogOpen: (): Promise<DialogOpenResult> => Promise.resolve(NO_DIALOG),
      onAppAdvisorWindow: (): Promise<AppAdvisorWindowStateParams> =>
        Promise.resolve(NO_APP_ADVISOR_WINDOW),
      onStatusChange: (): void => {
        if (this.isCurrent(deviceId, connection))
          this.emit({ type: 'state', deviceId });
      },
      onReconnected: (): void => this.emit({ type: 'reconnected', deviceId }),
      onSessionEnded: (reason): void => {
        this.options.log?.('Remote control windowless connection ended', {
          reason,
        });
      },
    });
    return connection;
  }

  private released(hold: Hold): void {
    const entry = this.entries.get(hold.deviceId);
    if (!entry?.holds.delete(hold) || entry.holds.size > 0) return;
    this.close(hold.deviceId);
  }

  private emit(event: PairedComputerEvent): void {
    this.queued.push(event);
    if (this.delivering) return;
    this.delivering = true;
    try {
      for (
        let next = this.queued.shift();
        next !== undefined;
        next = this.queued.shift()
      ) {
        this.deliver(next);
      }
    } finally {
      this.delivering = false;
    }
  }

  private deliver(event: PairedComputerEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch (error) {
        this.options.log?.('Paired computer listener failed', {
          type: event.type,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

function closedError(): Error {
  return classifyError(
    new Error('The connection to that computer was closed.'),
    'external.state_changed',
  );
}

function resumingError(): Error {
  return classifyError(
    new Error('The connection to that computer is resuming. Try again.'),
    'external.state_changed',
  );
}

function unavailable(channel: string): Error {
  return classifyError(
    new RemoteChannelUnavailableError(channel),
    'external.state_changed',
  );
}
