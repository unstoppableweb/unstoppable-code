import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  isPairedComputerId,
  requestAddressesPairedComputer,
} from '@canopy/protocol/authority-qualified-id';
import { isDeviceId } from '@canopy/protocol/device-relay';
import type {
  PairedComputerHoldResult,
  PairedComputerState,
  PairedComputerUpdateAction,
  PairedComputerWindowEvent,
} from '@canopy/desktop-shared/types';
import type {
  PairedComputerHold,
  PairedComputerListener,
} from './paired-computer-connections';

export interface PairedComputerWindowSender {
  readonly id: number;
  isDestroyed(): boolean;
}

export interface OwnWindowChecks<Sender extends PairedComputerWindowSender> {
  bridgeController: (sender: Sender) => string | null;
  showsAnotherComputer: (sender: Sender) => boolean;
  isAppWindow: (sender: Sender) => boolean;
}

export function ownWindowCheck<Sender extends PairedComputerWindowSender>(
  checks: OwnWindowChecks<Sender>,
): (sender: Sender) => boolean {
  return (sender): boolean =>
    checks.bridgeController(sender) === null &&
    !checks.showsAnotherComputer(sender) &&
    checks.isAppWindow(sender);
}

export interface PairedComputerWindowService {
  holdComputer(
    deviceId: string,
    options?: { joinOnly?: boolean },
  ): Promise<PairedComputerHold>;
  invokeComputer(
    deviceId: string,
    channel: string,
    args: unknown[],
    stillWanted?: () => boolean,
  ): Promise<unknown>;
  onComputerEvent(listener: PairedComputerListener): () => void;
  computerState(deviceId: string): PairedComputerState;
  updateComputer(
    deviceId: string,
    action: PairedComputerUpdateAction,
    allowed?: () => boolean,
  ): Promise<void>;
}

export interface PairedComputerWindowApiOptions<
  Sender extends PairedComputerWindowSender,
> {
  service: PairedComputerWindowService;
  isOwnWindow: (sender: Sender) => boolean;
  deliver: (sender: Sender, event: PairedComputerWindowEvent) => void;
  onRendererReset: (sender: Sender, listener: () => void) => void;
}

interface CheckedCall {
  deviceId: string;
  channel: string;
  args: unknown[];
  stillHeld: () => boolean;
}

interface WindowHold<Sender extends PairedComputerWindowSender> {
  readonly holdId: string;
  readonly deviceId: string;
  readonly hold: PairedComputerHold;
  readonly sender: Sender;
}

export class PairedComputerWindowApi<
  Sender extends PairedComputerWindowSender,
> {
  private readonly holds = new Map<string, WindowHold<Sender>>();
  private readonly rendererResets = new Map<number, number>();
  private nextHoldId = 1;
  private readonly stopListening: () => void;

  constructor(
    private readonly options: PairedComputerWindowApiOptions<Sender>,
  ) {
    this.stopListening = options.service.onComputerEvent((event) => {
      switch (event.type) {
        case 'push':
          this.deliverTo(event.deviceId, {
            deviceId: event.deviceId,
            type: 'push',
            channel: event.channel,
            args: event.args,
          });
          return;
        case 'reconnected':
          this.deliverTo(event.deviceId, {
            deviceId: event.deviceId,
            type: 'reconnected',
          });
          return;
        case 'state':
          this.deliverState(event.deviceId);
          return;
        case 'closed': {
          const senders = this.holdersOf(event.deviceId);
          for (const entry of Array.from(this.holds.values())) {
            if (entry.deviceId === event.deviceId)
              this.holds.delete(entry.holdId);
          }
          const state = this.options.service.computerState(event.deviceId);
          for (const sender of senders) {
            this.deliverEvent(sender, {
              deviceId: event.deviceId,
              type: 'state',
              state,
            });
          }
          return;
        }
      }
    });
  }

  async hold(
    sender: Sender,
    deviceId: unknown,
    joinOnly?: unknown,
  ): Promise<PairedComputerHoldResult> {
    this.assertOwnWindow(sender);
    const id = parseDeviceId(deviceId);
    this.watchRenderer(sender);
    const resets = this.rendererResets.get(sender.id);
    const hold = await this.options.service.holdComputer(id, {
      joinOnly: joinOnly === true,
    });
    if (sender.isDestroyed() || this.rendererResets.get(sender.id) !== resets) {
      hold.release();
      throw classifyError(
        new Error('The window reloaded or closed.'),
        'external.state_changed',
      );
    }
    const holdId = String(this.nextHoldId++);
    this.holds.set(holdId, { holdId, deviceId: id, hold, sender });
    return { holdId, state: this.options.service.computerState(id) };
  }

  release(sender: Sender, holdId: unknown): void {
    this.assertOwnWindow(sender);
    if (typeof holdId !== 'string') return;
    const entry = this.holds.get(holdId);
    if (!entry || entry.sender.id !== sender.id) return;
    this.holds.delete(holdId);
    entry.hold.release();
  }

  invoke(
    sender: Sender,
    deviceId: unknown,
    channel: unknown,
    args: unknown,
  ): Promise<unknown> {
    const call = this.parseCall(sender, deviceId, channel, args);
    return this.options.service.invokeComputer(
      call.deviceId,
      call.channel,
      call.args,
      call.stillHeld,
    );
  }

  update(
    sender: Sender,
    deviceId: unknown,
    action: PairedComputerUpdateAction,
  ): Promise<void> {
    this.assertOwnWindow(sender);
    const id = parseDeviceId(deviceId);
    const authorizing = this.liveHolds(sender, id);
    if (authorizing.length === 0)
      throw classifyError(
        new Error('This window is not connected to that computer.'),
        'external.state_changed',
      );
    return this.options.service.updateComputer(id, action, () =>
      this.stillHeld(sender, authorizing),
    );
  }

  dispose(): void {
    this.stopListening();
    for (const entry of Array.from(this.holds.values())) entry.hold.release();
    this.holds.clear();
  }

  private parseCall(
    sender: Sender,
    deviceId: unknown,
    channel: unknown,
    args: unknown,
  ): CheckedCall {
    this.assertOwnWindow(sender);
    const id = parseDeviceId(deviceId);
    if (
      typeof channel !== 'string' ||
      channel.length === 0 ||
      channel.length > 256
    )
      throw classifyError(
        new Error('Channel must be a non-empty string.'),
        'input.not_accepted',
      );
    if (!Array.isArray(args))
      throw classifyError(
        new Error('Arguments must be an array.'),
        'input.not_accepted',
      );
    const callArgs: unknown[] = args;
    if (
      callArgs.some((arg) =>
        argumentAddressesPairedComputer(arg, ADDRESS_SEARCH_DEPTH),
      )
    )
      throw classifyError(
        new Error('Invalid id: pass the computer its own id.'),
        'input.not_accepted',
      );
    const authorizing = this.liveHolds(sender, id);
    if (authorizing.length === 0)
      throw classifyError(
        new Error('This window is not connected to that computer.'),
        'external.state_changed',
      );
    return {
      deviceId: id,
      channel,
      args: callArgs,
      stillHeld: (): boolean => this.stillHeld(sender, authorizing),
    };
  }

  private assertOwnWindow(sender: Sender): void {
    if (!this.options.isOwnWindow(sender))
      throw classifyError(
        new Error(
          "Only this computer's own windows can reach a paired computer.",
        ),
        'input.not_accepted',
      );
  }

  private stillHeld(
    sender: Sender,
    authorizing: readonly WindowHold<Sender>[],
  ): boolean {
    return (
      !sender.isDestroyed() &&
      authorizing.some(
        (entry) => entry.hold.held && this.holds.get(entry.holdId) === entry,
      )
    );
  }

  private liveHolds(sender: Sender, deviceId: string): WindowHold<Sender>[] {
    if (sender.isDestroyed()) return [];
    return Array.from(this.holds.values()).filter(
      (entry) =>
        entry.sender.id === sender.id &&
        entry.deviceId === deviceId &&
        entry.hold.held,
    );
  }

  private holdersOf(deviceId: string): Sender[] {
    const senders = new Map<number, Sender>();
    for (const entry of this.holds.values()) {
      if (entry.deviceId === deviceId)
        senders.set(entry.sender.id, entry.sender);
    }
    return Array.from(senders.values());
  }

  private deliverTo(deviceId: string, event: PairedComputerWindowEvent): void {
    for (const sender of this.holdersOf(deviceId))
      this.deliverEvent(sender, event);
  }

  private deliverState(deviceId: string): void {
    const senders = this.holdersOf(deviceId);
    if (senders.length === 0) return;
    const state = this.options.service.computerState(deviceId);
    for (const sender of senders) {
      this.deliverEvent(sender, { deviceId, type: 'state', state });
    }
  }

  private deliverEvent(sender: Sender, event: PairedComputerWindowEvent): void {
    if (!sender.isDestroyed()) this.options.deliver(sender, event);
  }

  private watchRenderer(sender: Sender): void {
    if (this.rendererResets.has(sender.id)) return;
    this.rendererResets.set(sender.id, 0);
    this.options.onRendererReset(sender, () => {
      if (sender.isDestroyed()) this.rendererResets.delete(sender.id);
      else
        this.rendererResets.set(
          sender.id,
          (this.rendererResets.get(sender.id) ?? 0) + 1,
        );
      for (const entry of Array.from(this.holds.values())) {
        if (entry.sender.id !== sender.id) continue;
        this.holds.delete(entry.holdId);
        entry.hold.release();
      }
    });
  }
}

const ADDRESS_SEARCH_DEPTH = 4;

const SNAPSHOT_SELECTOR_FIELDS: readonly string[] = [
  'workspaceLocalId',
  'worktreeLocalId',
  'standaloneChatLocalId',
];

function selectsPairedComputer(value: object): boolean {
  return SNAPSHOT_SELECTOR_FIELDS.some((field) => {
    const id: unknown = Reflect.get(value, field);
    return typeof id === 'string' && isPairedComputerId(id);
  });
}

function argumentAddressesPairedComputer(
  value: unknown,
  depth: number,
): boolean {
  if (requestAddressesPairedComputer(value)) return true;
  if (typeof value !== 'object' || value === null) return false;
  if (!Array.isArray(value) && selectsPairedComputer(value)) return true;
  if (depth === 0) return false;
  const children: unknown[] = Array.isArray(value)
    ? value
    : Object.values(value);
  return children.some((child) =>
    argumentAddressesPairedComputer(child, depth - 1),
  );
}

function parseDeviceId(value: unknown): string {
  if (typeof value !== 'string' || !isDeviceId(value))
    throw classifyError(new Error('Invalid device ID.'), 'input.not_accepted');
  return value;
}
