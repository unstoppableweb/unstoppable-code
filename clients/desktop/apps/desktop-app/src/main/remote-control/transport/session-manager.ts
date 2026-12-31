import { classifyError } from '@canopy/protocol/app-errors/classification';
import { randomBytes } from 'node:crypto';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import type {
  HostedDelegation,
  HostedFirstPartyClient,
} from '@canopy/protocol/remote-control';
import type { DeviceKeyPair } from '../crypto/device-key';
import {
  assertHello1Sender,
  HandshakeError,
  HandshakeInitiator,
  HandshakeResponder,
  Hello1Schema,
  Hello2Schema,
  Hello3Schema,
  Hello4Schema,
  type Hello1,
  type Hello4,
  type HandshakePurpose,
  type HandshakeResult,
} from '../crypto/handshake';
import { SecureChannel, sealedFrameCounter } from '../crypto/secure-channel';
import {
  buildResume1,
  buildResume2,
  createResumeNonce,
  openResume1,
  openResume2,
  Resume1Schema,
  Resume2Schema,
} from '../crypto/session-resume';
import {
  decodeEnvelope,
  encodeEnvelope,
  envelopeHeader,
  SESSION_ID_BYTES,
} from './envelope';
import {
  decodeAckFragment,
  decodeMessage,
  deflateSmallMessage,
  encodeAckFragment,
  fragmentPayload,
  inflateSmallMessage,
  isTransportControlFragment,
  MAX_MESSAGE_BYTES,
  MessageAssembler,
  serializeMessage,
  SYNC_CODEC_BYTES,
  wantsCompression,
  zlibMessageCompressor,
  type AssembledMessage,
  type MessageCodecOptions,
  type MessageCompressor,
} from './message-codec';

export type RelayFrameSendFailure = 'disconnected' | 'queue-full' | 'too-large';

const WITH_FAILURE_REASON: RelayFrameSendOptions = {
  includeFailureReason: true,
};

export interface RelayFrameSendOptions {
  readonly includeFailureReason: true;
}

export interface RelayTransport {
  sendFrame(
    peerDeviceId: string,
    payload: Uint8Array,
    options: RelayFrameSendOptions,
  ): boolean | RelayFrameSendFailure;
  sendFrame(peerDeviceId: string, payload: Uint8Array): boolean;
  onFrame(
    listener: (peerDeviceId: string, payload: Buffer) => void,
  ): () => void;
  onPeerOffline(listener: (peerDeviceId: string) => void): () => void;
  onPeerOnline(listener: (peerDeviceId: string) => void): () => void;
  onUndeliverable(listener: (peerDeviceId: string) => void): () => void;
}

export type SessionCloseReason =
  | 'closed'
  | 'peer_closed'
  | 'peer_offline'
  | 'protocol_error'
  | 'transport_error'
  | 'timeout'
  | 'revoked'
  | 'shutdown';

export type SessionRole = 'initiator' | 'responder';

export interface SessionClosedEvent {
  purpose: HandshakePurpose;
  role: SessionRole;
  reason: SessionCloseReason;
  durationMs: number;
}

export type SessionState = 'active' | 'suspended' | 'resuming' | 'closed';

export const RESEND_BUFFER_BYTES = 16 * 1024 * 1024;
export const SEND_BACKLOG_BYTES = 4 * RESEND_BUFFER_BYTES;
export const SEND_CHAIN_BYTES = MAX_MESSAGE_BYTES + SEND_BACKLOG_BYTES;

export interface SendBudget {
  used: number;
  readonly limit: number;
}
const SEND_BATCH_MESSAGES = 256;
export const RECEIVE_CHAIN_BYTES = MAX_MESSAGE_BYTES;
const RECEIVE_ENTRY_MIN_BYTES = 1024;

function receiveChainCharge(payload: Buffer): number {
  return Math.max(payload.byteLength, RECEIVE_ENTRY_MIN_BYTES);
}

const RECEIVE_BATCH_MESSAGES = 256;

class Fifo<T> {
  private items: Array<T | undefined> = [];
  private head = 0;

  get length(): number {
    return this.items.length - this.head;
  }

  peek(): T | undefined {
    return this.items[this.head];
  }

  push(item: T): void {
    this.items.push(item);
  }

  shift(): void {
    if (this.head >= this.items.length) return;
    this.items[this.head] = undefined;
    this.head += 1;
    if (this.head === this.items.length) {
      this.clear();
    } else if (this.head >= 1024 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }

  clear(): void {
    this.items = [];
    this.head = 0;
  }

  takeAll(): T[] {
    const taken: T[] = [];
    for (let index = this.head; index < this.items.length; index += 1) {
      const item = this.items[index];
      if (item !== undefined) taken.push(item);
    }
    this.clear();
    return taken;
  }

  retainWhere(keep: (item: T) => boolean): void {
    const kept = this.takeAll().filter(keep);
    this.items = kept;
  }

  [Symbol.iterator](): Iterator<T> {
    const items = this.items.slice(this.head);
    let index = 0;
    return {
      next: (): IteratorResult<T> => {
        while (index < items.length) {
          const item = items[index];
          index += 1;
          if (item !== undefined) return { value: item, done: false };
        }
        return { value: undefined, done: true };
      },
    };
  }
}
const ACK_INTERVAL_MS = 250;

class InflateGate {
  private running = false;
  private readonly waiting = new Set<() => void>();

  run(task: () => Promise<void>): (() => void) | null {
    if (!this.running) {
      this.start(task);
      return null;
    }
    const job = (): void => this.start(task);
    this.waiting.add(job);
    return () => {
      this.waiting.delete(job);
    };
  }

  private start(task: () => Promise<void>): void {
    this.running = true;
    let work: Promise<void>;
    try {
      work = task();
    } catch {
      this.next();
      return;
    }
    work.then(
      () => this.next(),
      () => this.next(),
    );
  }

  private next(): void {
    const next = this.waiting.values().next();
    if (next.done) {
      this.running = false;
      return;
    }
    this.waiting.delete(next.value);
    next.value();
  }
}

const inflateGate = new InflateGate();

const ACK_BYTES = 1024 * 1024;
export const CONTROLLER_RESUME_DEADLINE_MS = 120_000;
export const HOST_RESUME_DEADLINE_MS = 150_000;
const RESUME_RETRY_MS = 5_000;

const HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_PENDING_HANDSHAKES_PER_PEER = 4;
const MAX_SESSIONS_PER_PEER = 8;
const UNKNOWN_SESSION_ABORT_WINDOW_MS = 5_000;
const MAX_TRACKED_UNKNOWN_SESSIONS = 256;
const IN_BAND_CLOSE_QUIET_MS = 10_000;
const MAX_TRACKED_IN_BAND_CLOSES = 256;

export const UNKNOWN_SESSION_MESSAGE = 'unknown_session';

export interface SessionGrant {
  readonly kind: DeviceKind;
  readonly kindAuthenticated: boolean;
  readonly rootDeviceId: string | null;
  readonly expiresAt: number | null;
  readonly firstPartyClient?: HostedFirstPartyClient;
}

export interface HandshakeAdmission {
  stage: 'hello1' | 'hello3' | 'resume';
  purpose: HandshakePurpose;
  initiatorKey: string;
  peerDeviceId: string;
  delegation: HostedDelegation | null;
}

function sameGrant(left: SessionGrant, right: SessionGrant): boolean {
  return (
    left.kind === right.kind &&
    left.kindAuthenticated === right.kindAuthenticated &&
    left.rootDeviceId === right.rootDeviceId &&
    left.firstPartyClient === right.firstPartyClient
  );
}

export interface AckCadence {
  bytes: number;
  intervalMs: number;
}

export interface SecureSessionOptions {
  ackCadence?: AckCadence;
  compressor?: MessageCompressor;
  sendBudget?: SendBudget;
  receiveChainBytes?: number;
}

interface QueuedSend {
  serialized: Buffer;
  compress: boolean;
  keepOnDiscard: boolean;
  keepOnRevoke: boolean;
  revocable: boolean;
  deflated: Buffer | null | undefined;
}

interface QueuedReceive {
  payload: Buffer;
  compressed: boolean;
  endCounter: bigint;
  ackBytes: number;
  inflated: Buffer | undefined;
  inflating: boolean;
  failed: boolean;
}

interface RetainedFrame {
  counter: bigint;
  envelope: Buffer;
}

export class SecureSession {
  private readonly channel: SecureChannel;
  private readonly assembler = new MessageAssembler();
  private readonly dataHeader: Buffer;
  private readonly messageListeners = new Set<(value: unknown) => void>();
  private readonly closeListeners = new Set<
    (reason: SessionCloseReason) => void
  >();
  private readonly stateListeners = new Set<(state: SessionState) => void>();
  private readonly heldReleaseListeners = new Set<() => void>();
  private closedReason: SessionCloseReason | null = null;
  private lastReceivedAtValue = Date.now();
  readonly establishedAt = Date.now();
  private stateValue: Exclude<SessionState, 'closed'> = 'active';
  private resumeNegotiatedValue = false;
  private resumeEverNegotiated = false;
  private retaining: boolean;
  private retained: RetainedFrame[] = [];
  private retainedBytes = 0;
  private unackedBytes = 0;
  private readonly ackCadence: AckCadence;
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private lingering = false;
  private heldAtOverflowValue: {
    state: SessionState;
    heldBytes: number;
  } | null = null;
  private readonly compressor: MessageCompressor;
  private readonly sendBudget: SendBudget;
  private readonly sendChain = new Fifo<QueuedSend>();
  private sendChainBytes = 0;
  private sendYield: ReturnType<typeof setImmediate> | null = null;
  private deflating: QueuedSend | null = null;
  private revocableRevoked = false;
  private droppedDeflateBytes = 0;
  private sending = false;
  private handingOver = false;
  private closingAfterDelivery: SessionCloseReason | null = null;
  private deliveryEnded = false;
  private inBandCloseSent = false;
  private closedInBandValue = false;
  private readonly receiveChain = new Fifo<QueuedReceive>();
  private receiveChainBytes = 0;
  private readonly receiveChainLimit: number;
  private receiveYield: ReturnType<typeof setImmediate> | null = null;
  private delivering = false;
  private cancelQueuedInflate: (() => void) | null = null;
  private ackableReceiveCounter = BigInt(0);
  private assemblerAckBytes = 0;

  constructor(
    readonly sessionId: Buffer,
    readonly handshake: HandshakeResult,
    private readonly transport: RelayTransport,
    readonly grant: SessionGrant | null = null,
    options: SecureSessionOptions = {},
  ) {
    this.channel = new SecureChannel(handshake.sendKey, handshake.receiveKey);
    this.dataHeader = envelopeHeader('data', sessionId);
    this.ackCadence = options.ackCadence ?? {
      bytes: ACK_BYTES,
      intervalMs: ACK_INTERVAL_MS,
    };
    this.compressor = options.compressor ?? zlibMessageCompressor;
    this.sendBudget = options.sendBudget ?? {
      used: 0,
      limit: SEND_CHAIN_BYTES,
    };
    this.receiveChainLimit = options.receiveChainBytes ?? RECEIVE_CHAIN_BYTES;
    this.retaining = handshake.purpose === 'control';
  }

  get peerDeviceId(): string {
    return this.handshake.peerDeviceId;
  }

  get purpose(): HandshakePurpose {
    return this.handshake.purpose;
  }

  get role(): SessionRole {
    return this.grant === null ? 'initiator' : 'responder';
  }

  get isClosed(): boolean {
    return this.closedReason !== null;
  }

  get isEnding(): boolean {
    return this.closedReason !== null || this.closingAfterDelivery !== null;
  }

  get state(): SessionState {
    return this.closedReason === null ? this.stateValue : 'closed';
  }

  get resumeNegotiated(): boolean {
    return this.resumeNegotiatedValue;
  }

  get resumable(): boolean {
    return (
      this.closedReason === null && this.resumeNegotiatedValue && this.retaining
    );
  }

  get isLingering(): boolean {
    return this.lingering;
  }

  get nextReceiveCounter(): bigint {
    return this.ackableReceiveCounter;
  }

  get closedInBand(): boolean {
    return this.closedInBandValue;
  }

  get lastReceivedAt(): number {
    return this.lastReceivedAtValue;
  }

  onMessage(listener: (value: unknown) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onClose(listener: (reason: SessionCloseReason) => void): () => void {
    if (this.closedReason !== null) {
      listener(this.closedReason);
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  get heldBytes(): number {
    return this.holdsFrames
      ? this.retainedBytes + this.sendChainBytes
      : this.retainedBytes;
  }

  get heldAtOverflow(): {
    state: SessionState;
    heldBytes: number;
  } | null {
    return this.heldAtOverflowValue;
  }

  private get holdsFrames(): boolean {
    return this.retaining || this.resumeNegotiatedValue;
  }

  onHeldBytesReleased(listener: () => void): () => void {
    this.heldReleaseListeners.add(listener);
    return () => this.heldReleaseListeners.delete(listener);
  }

  onStateChange(listener: (state: SessionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  setResumeNegotiated(negotiated: boolean): void {
    if (this.closedReason !== null) return;
    if (!negotiated || this.purpose !== 'control') {
      this.resumeNegotiatedValue = false;
      this.retaining = false;
      this.dropRetained();
      return;
    }
    this.resumeNegotiatedValue = true;
    this.resumeEverNegotiated = true;
  }

  sendMessage(
    value: unknown,
    options: Pick<MessageCodecOptions, 'onSerialized' | 'compress'> & {
      keepOnDiscard?: boolean;
      keepOnRevoke?: boolean;
      revocable?: boolean;
    } = {},
  ): boolean {
    if (this.closedReason !== null || this.closingAfterDelivery !== null)
      return false;
    if (options.revocable === true && this.revocableRevoked) return false;
    const serialized = serializeMessage(value, options);
    const compress = wantsCompression(serialized, options);
    const sealsAtOnce =
      this.sendChain.length === 0 &&
      this.sendYield === null &&
      !this.sending &&
      (!compress || serialized.byteLength <= SYNC_CODEC_BYTES);
    if (
      !sealsAtOnce &&
      this.sendBudget.used + serialized.byteLength > this.sendBudget.limit
    ) {
      this.close('transport_error');
      return false;
    }
    if (
      this.stateValue !== 'active' &&
      this.holdsFrames &&
      this.sendChain.length > 0 &&
      this.retainedBytes + this.bytesBehindChainHead() + serialized.byteLength >
        RESEND_BUFFER_BYTES
    ) {
      this.closeOnOverflow();
      return false;
    }
    this.sendChain.push({
      serialized,
      compress,
      keepOnDiscard: options.keepOnDiscard === true,
      keepOnRevoke: options.keepOnRevoke === true,
      revocable: options.revocable === true,
      deflated: undefined,
    });
    this.setQueuedBytes(this.sendChainBytes + serialized.byteLength);
    this.pumpSendChain();
    return this.closedReason === null;
  }

  private pumpSendChain(): void {
    if (this.sending || this.sendYield !== null) return;
    let sealed = 0;
    while (this.sendChain.length > 0 && this.closedReason === null) {
      const head = this.sendChain.peek();
      if (!head) return;
      if (sealed >= SEND_BATCH_MESSAGES) {
        this.yieldSend();
        return;
      }
      if (head.compress && head.deflated === undefined) {
        if (head.serialized.byteLength > SYNC_CODEC_BYTES) {
          this.startDeflate(head);
          return;
        }
        head.deflated = this.deflateSmall(head.serialized);
      }
      this.sendChain.shift();
      this.setQueuedBytes(this.sendChainBytes - head.serialized.byteLength);
      sealed += 1;
      this.transmit(
        head.deflated
          ? fragmentPayload(head.deflated, true)
          : fragmentPayload(head.serialized, false),
      );
      if (this.closedReason === null && this.holdsFrames)
        this.notifyHeldReleased();
    }
    if (
      this.sendChain.length === 0 &&
      this.closingAfterDelivery !== null &&
      this.closedReason === null
    ) {
      this.finishCloseAfterDelivery(this.closingAfterDelivery);
    }
  }

  private keepDroppedDeflateCharged(): void {
    const running = this.deflating;
    if (
      running === null ||
      this.droppedDeflateBytes !== 0 ||
      this.sendChain.peek() === running
    )
      return;
    this.droppedDeflateBytes = running.serialized.byteLength;
    this.sendBudget.used += this.droppedDeflateBytes;
  }

  private closeOnOverflow(): void {
    this.heldAtOverflowValue = {
      state: this.stateValue,
      heldBytes: this.heldBytes,
    };
    this.close('transport_error');
  }

  private bytesBehindChainHead(): number {
    return (
      this.sendChainBytes - (this.sendChain.peek()?.serialized.byteLength ?? 0)
    );
  }

  private setQueuedBytes(bytes: number): void {
    this.sendBudget.used += bytes - this.sendChainBytes;
    this.sendChainBytes = bytes;
  }

  private yieldSend(): void {
    if (this.sendYield !== null) return;
    this.sendYield = setImmediate(() => {
      this.sendYield = null;
      try {
        this.pumpSendChain();
      } catch {}
    });
  }

  private deflateSmall(serialized: Buffer): Buffer | null {
    try {
      return deflateSmallMessage(serialized);
    } catch {
      return null;
    }
  }

  private startDeflate(entry: QueuedSend): void {
    if (this.deflating !== null) return;
    this.deflating = entry;
    this.compressor.deflate(entry.serialized).then(
      (deflated) => this.deflated(entry, deflated),
      () => this.deflated(entry, null),
    );
  }

  private deflated(entry: QueuedSend, deflated: Buffer | null): void {
    this.deflating = null;
    this.sendBudget.used -= this.droppedDeflateBytes;
    this.droppedDeflateBytes = 0;
    if (this.closedReason !== null) return;
    if (this.sendChain.peek() === entry) entry.deflated = deflated;
    try {
      this.pumpSendChain();
    } catch {}
  }

  revokeRevocable(): void {
    this.revocableRevoked = true;
    this.sendChain.retainWhere((entry) => !entry.revocable);
    let kept = 0;
    for (const entry of this.sendChain) kept += entry.serialized.byteLength;
    this.setQueuedBytes(kept);
    this.keepDroppedDeflateCharged();
    if (this.sendChain.length === 0 && this.sendYield !== null) {
      clearImmediate(this.sendYield);
      this.sendYield = null;
    }
    this.pumpSendChain();
  }

  discardUnsent(options: { revoked?: boolean } = {}): void {
    const keeps = (entry: QueuedSend): boolean =>
      options.revoked === true ? entry.keepOnRevoke : entry.keepOnDiscard;
    this.sendChain.retainWhere(
      (entry) =>
        keeps(entry) && entry.serialized.byteLength <= SYNC_CODEC_BYTES,
    );
    let kept = 0;
    for (const entry of this.sendChain) kept += entry.serialized.byteLength;
    this.setQueuedBytes(kept);
    this.keepDroppedDeflateCharged();
    if (this.sendChain.length === 0 && this.sendYield !== null) {
      clearImmediate(this.sendYield);
      this.sendYield = null;
    }
    this.closingAfterDelivery = null;
    this.inBandCloseSent = false;
    this.pumpSendChain();
  }

  private handOverQueued(): void {
    if (this.sending || this.sendChain.length === 0) return;
    const queued = this.sendChain.takeAll();
    this.setQueuedBytes(0);
    this.keepDroppedDeflateCharged();
    this.handingOver = true;
    try {
      for (const entry of queued) {
        if (entry.compress && entry.deflated === undefined) {
          if (entry.serialized.byteLength > SYNC_CODEC_BYTES) continue;
          entry.deflated = this.deflateSmall(entry.serialized);
        }
        const sent = this.transmit(
          entry.deflated
            ? fragmentPayload(entry.deflated, true)
            : fragmentPayload(entry.serialized, false),
        );
        if (!sent || this.closedReason !== null) return;
      }
    } finally {
      this.handingOver = false;
    }
  }

  private transmit(fragments: Buffer[]): boolean {
    this.sending = true;
    try {
      for (const fragment of fragments) {
        if (!this.sendFragment(fragment)) return false;
      }
      return true;
    } catch {
      this.close('transport_error');
      return false;
    } finally {
      this.sending = false;
    }
  }

  private sendFragment(fragment: Buffer): boolean {
    const counter = this.channel.nextSendCounter;
    const envelope = Buffer.concat([
      this.dataHeader,
      this.channel.seal(fragment, this.dataHeader),
    ]);
    if (this.holdsFrames) this.retain(counter, envelope);
    if (this.closedReason !== null) return false;
    if (this.stateValue !== 'active') return true;
    const sent = this.transport.sendFrame(
      this.peerDeviceId,
      envelope,
      WITH_FAILURE_REASON,
    );
    if (sent === true) return true;
    if (this.handingOver) return false;
    if (sent !== 'too-large' && this.suspendAfterFailedSend()) return true;
    this.close('transport_error');
    return false;
  }

  private suspendAfterFailedSend(): boolean {
    return this.role === 'initiator' && this.suspend();
  }

  private retain(counter: bigint, envelope: Buffer): void {
    if (this.retainedBytes + envelope.byteLength > RESEND_BUFFER_BYTES) {
      if (this.stateValue !== 'active') {
        this.closeOnOverflow();
        return;
      }
      this.retaining = false;
      this.dropRetained();
      return;
    }
    this.retained.push({ counter, envelope });
    this.retainedBytes += envelope.byteLength;
  }

  private dropRetained(): void {
    const held = this.retainedBytes;
    this.retained = [];
    this.retainedBytes = 0;
    if (held > 0) this.notifyHeldReleased();
  }

  private notifyHeldReleased(): void {
    for (const listener of Array.from(this.heldReleaseListeners)) {
      try {
        listener();
      } catch {}
    }
  }

  private releaseRetained(nextExpected: bigint): void {
    let index = 0;
    while (
      index < this.retained.length &&
      (this.retained[index]?.counter ?? nextExpected) < nextExpected
    ) {
      this.retainedBytes -= this.retained[index]?.envelope.byteLength ?? 0;
      index += 1;
    }
    if (index === 0) return;
    this.retained = this.retained.slice(index);
    this.notifyHeldReleased();
  }

  receive(body: Buffer): void {
    if (this.closedReason !== null) return;
    if (this.resumeNegotiatedValue) {
      const counter = sealedFrameCounter(body);
      const expected = this.channel.nextReceiveCounter;
      if (counter !== null && counter < expected) return;
      if (
        counter !== null &&
        counter > expected &&
        this.stateValue !== 'active'
      )
        return;
    }
    let fragment: Buffer;
    let assembled: AssembledMessage | null;
    try {
      fragment = this.channel.open(body, this.dataHeader);
      this.lastReceivedAtValue = Date.now();
      if (isTransportControlFragment(fragment)) {
        this.handleAck(decodeAckFragment(fragment));
        if (
          this.closedReason === null &&
          !this.deliveryEnded &&
          this.receiveChain.length === 0 &&
          !this.delivering &&
          this.assembler.bufferedBytes === 0 &&
          this.channel.nextReceiveCounter > this.ackableReceiveCounter
        ) {
          this.ackableReceiveCounter = this.channel.nextReceiveCounter;
        }
        return;
      }
      if (this.deliveryEnded) return;
      const payloadBytes = Math.max(0, fragment.byteLength - 1);
      if (
        this.receiveChainBytes + this.assembler.bufferedBytes + payloadBytes >
        this.receiveChainLimit
      ) {
        this.close('protocol_error');
        return;
      }
      assembled = this.assembler.pushFragment(fragment);
    } catch {
      this.close('protocol_error');
      return;
    }
    if (assembled === null) {
      if (this.receiveChain.length === 0 && !this.delivering) {
        if (this.channel.nextReceiveCounter > this.ackableReceiveCounter) {
          this.ackableReceiveCounter = this.channel.nextReceiveCounter;
        }
        const ackBytes = this.assemblerAckBytes + fragment.byteLength;
        this.assemblerAckBytes = 0;
        this.noteReceived(ackBytes);
      } else {
        this.assemblerAckBytes += fragment.byteLength;
      }
      return;
    }
    const ackBytes = this.assemblerAckBytes + fragment.byteLength;
    this.assemblerAckBytes = 0;
    const charged = receiveChainCharge(assembled.payload);
    if (this.receiveChainBytes + charged > this.receiveChainLimit) {
      this.close('protocol_error');
      return;
    }
    this.receiveChain.push({
      payload: assembled.payload,
      compressed: assembled.compressed,
      endCounter: this.channel.nextReceiveCounter,
      ackBytes,
      inflated: undefined,
      inflating: false,
      failed: false,
    });
    this.receiveChainBytes += charged;
    this.pumpReceiveChain();
  }

  private pumpReceiveChain(): void {
    if (this.delivering || this.receiveYield !== null) return;
    this.delivering = true;
    let delivered = 0;
    try {
      while (
        this.receiveChain.length > 0 &&
        this.closedReason === null &&
        !this.deliveryEnded
      ) {
        const head = this.receiveChain.peek();
        if (!head) return;
        if (delivered >= RECEIVE_BATCH_MESSAGES) {
          this.yieldReceive();
          return;
        }
        if (head.failed) {
          this.close('protocol_error');
          return;
        }
        if (head.compressed && head.inflated === undefined) {
          if (head.inflating) return;
          const inflated = inflateSmallMessage(
            head.payload,
            this.assembler.maxMessageBytes,
          );
          if (inflated === null) {
            this.startInflate(head);
            return;
          }
          head.inflated = inflated;
        }
        this.receiveChain.shift();
        this.receiveChainBytes -= receiveChainCharge(head.payload);
        let value: unknown;
        try {
          value = decodeMessage(head.inflated ?? head.payload);
        } catch {
          this.close('protocol_error');
          return;
        }
        delivered += 1;
        for (const listener of Array.from(this.messageListeners)) {
          if (this.closedReason !== null || this.deliveryEnded) return;
          try {
            listener(value);
          } catch {}
        }
        if (this.closedReason !== null || this.deliveryEnded) return;
        const nextAckable =
          this.receiveChain.length === 0 && this.assembler.bufferedBytes === 0
            ? this.channel.nextReceiveCounter
            : head.endCounter;
        if (nextAckable > this.ackableReceiveCounter) {
          this.ackableReceiveCounter = nextAckable;
        }
        this.noteReceived(head.ackBytes);
      }
    } finally {
      this.delivering = false;
    }
  }

  private yieldReceive(): void {
    if (this.receiveYield !== null) return;
    this.receiveYield = setImmediate(() => {
      this.receiveYield = null;
      try {
        this.pumpReceiveChain();
      } catch {}
    });
  }

  private startInflate(entry: QueuedReceive): void {
    if (entry.inflating) return;
    entry.inflating = true;
    this.cancelQueuedInflate = inflateGate.run(() => {
      this.cancelQueuedInflate = null;
      if (
        this.closedReason !== null ||
        this.deliveryEnded ||
        this.receiveChain.peek() !== entry
      ) {
        return Promise.resolve();
      }
      let work: Promise<Buffer>;
      try {
        work = this.compressor.inflate(
          entry.payload,
          this.assembler.maxMessageBytes,
        );
      } catch {
        entry.failed = true;
        this.inflated(entry);
        return Promise.resolve();
      }
      return work.then(
        (inflated) => {
          entry.inflated = inflated;
          this.inflated(entry);
        },
        () => {
          entry.failed = true;
          this.inflated(entry);
        },
      );
    });
  }

  private inflated(entry: QueuedReceive): void {
    if (
      this.closedReason !== null ||
      this.deliveryEnded ||
      this.receiveChain.peek() !== entry
    ) {
      return;
    }
    try {
      this.pumpReceiveChain();
    } catch {}
  }

  private clearReceiveChain(): void {
    this.receiveChain.clear();
    this.receiveChainBytes = 0;
    this.assembler.reset();
    this.assemblerAckBytes = 0;
    this.cancelQueuedInflate?.();
    this.cancelQueuedInflate = null;
    if (this.receiveYield !== null) clearImmediate(this.receiveYield);
    this.receiveYield = null;
  }

  private handleAck(nextExpected: bigint): void {
    if (nextExpected > this.channel.nextSendCounter) {
      throw new Error('Acknowledged a frame that was never sent.');
    }
    this.releaseRetained(nextExpected);
    if (
      !this.retaining &&
      this.resumeNegotiatedValue &&
      nextExpected >=
        (this.retained[0]?.counter ?? this.channel.nextSendCounter)
    ) {
      this.retaining = true;
    }
  }

  private noteReceived(byteLength: number): void {
    if (!this.resumeNegotiatedValue) return;
    this.unackedBytes += byteLength;
    if (this.unackedBytes >= this.ackCadence.bytes) {
      this.sendAck();
      return;
    }
    if (this.ackTimer) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      this.sendAck();
    }, this.ackCadence.intervalMs);
    this.ackTimer.unref?.();
  }

  private sendAck(): void {
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    if (
      this.closedReason !== null ||
      this.deliveryEnded ||
      this.stateValue !== 'active'
    )
      return;
    this.unackedBytes = 0;
    try {
      this.sendFragment(encodeAckFragment(this.ackableReceiveCounter));
    } catch {
      this.close('transport_error');
    }
  }

  private setState(state: Exclude<SessionState, 'closed'>): void {
    if (this.closedReason !== null || this.stateValue === state) return;
    this.stateValue = state;
    if (state !== 'active') {
      if (this.ackTimer) clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    for (const listener of Array.from(this.stateListeners)) listener(state);
  }

  suspend(): boolean {
    if (!this.resumable) return false;
    this.setState('suspended');
    return true;
  }

  markResuming(): void {
    if (this.resumable) this.setState('resuming');
  }

  resumeFrom(
    peerNextExpected: bigint,
    advertisedReceiveCounter?: bigint,
  ): boolean {
    const lingering = this.lingering;
    if (!this.resumable && !lingering) return false;
    if (peerNextExpected > this.channel.nextSendCounter) return false;
    this.releaseRetained(peerNextExpected);
    if (lingering && this.retained.length === 0) {
      this.abandon();
      return true;
    }
    if (!lingering) this.setState('active');
    for (const frame of Array.from(this.retained)) {
      if (!lingering && (this.stateValue !== 'active' || this.isClosed)) break;
      const sent = this.transport.sendFrame(
        this.peerDeviceId,
        frame.envelope,
        WITH_FAILURE_REASON,
      );
      if (sent !== true) {
        if (lingering) return true;
        if (sent === 'too-large' || !this.suspendAfterFailedSend())
          this.close('transport_error');
        break;
      }
    }
    if (
      !lingering &&
      this.resumeNegotiatedValue &&
      advertisedReceiveCounter !== undefined &&
      this.ackableReceiveCounter > advertisedReceiveCounter
    ) {
      this.sendAck();
    }
    return true;
  }

  closeAfterDelivery(
    reason: SessionCloseReason,
    options: { inBandCloseSent?: boolean } = {},
  ): void {
    if (this.closedReason !== null || this.closingAfterDelivery !== null)
      return;
    this.inBandCloseSent = options.inBandCloseSent === true;
    if (this.sendChain.length === 0) {
      this.finishCloseAfterDelivery(reason);
      return;
    }
    this.closingAfterDelivery = reason;
    this.deliveryEnded = true;
    this.clearReceiveChain();
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    this.messageListeners.clear();
    this.pumpSendChain();
  }

  private finishCloseAfterDelivery(reason: SessionCloseReason): void {
    if (
      this.role === 'responder' &&
      this.resumable &&
      this.stateValue !== 'active' &&
      this.retained.length > 0
    ) {
      this.lingering = true;
    } else if (
      this.resumeEverNegotiated &&
      this.purpose === 'control' &&
      this.stateValue === 'active' &&
      this.inBandCloseSent
    ) {
      this.closedInBandValue = true;
    }
    this.close(reason);
  }

  abandon(): void {
    this.lingering = false;
    this.dropRetained();
  }

  close(reason: SessionCloseReason): void {
    if (this.closedReason !== null) return;
    if (reason === 'shutdown') this.handOverQueued();
    if (this.closedReason !== null) return;
    this.closedReason = reason;
    this.sendChain.clear();
    this.setQueuedBytes(0);
    this.keepDroppedDeflateCharged();
    if (this.sendYield !== null) clearImmediate(this.sendYield);
    this.sendYield = null;
    this.clearReceiveChain();
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    if (!this.lingering) this.dropRetained();
    this.retaining = false;
    this.messageListeners.clear();
    this.stateListeners.clear();
    this.heldReleaseListeners.clear();
    const listeners = Array.from(this.closeListeners);
    this.closeListeners.clear();
    for (const listener of listeners) listener(reason);
  }
}

export interface SessionManagerOptions {
  transport: RelayTransport;
  identity: () => DeviceKeyPair;
  authorize: (
    request: HandshakeAdmission,
  ) => SessionGrant | null | Promise<SessionGrant | null>;
  onIncomingSession: (session: SecureSession) => void;
  onSessionClosed?: (event: SessionClosedEvent) => void;
  resumeDeadlineMs?: { initiator: number; responder: number };
  resumeRetryMs?: number;
  ackCadence?: AckCadence;
  compressor?: MessageCompressor;
  sendChainBytes?: number;
  receiveChainBytes?: number;
}

interface ResumeEpisode {
  deadline: ReturnType<typeof setTimeout>;
  retry: ReturnType<typeof setInterval> | null;
  nonce: Buffer;
  authorizing: boolean;
  advertisedReceiveCounter: bigint | null;
}

export interface ConnectOptions {
  peerDeviceId: string;
  purpose: HandshakePurpose;
  pinnedPeerPublicKey: string | null;
  delegation?: HostedDelegation;
}

interface PendingInitiator {
  handshake: HandshakeInitiator;
  resolve: (session: SecureSession) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingResponder {
  handshake: HandshakeResponder | null;
  grant: SessionGrant | null;
  finishing: boolean;
  sessionId: Buffer;
  timer: ReturnType<typeof setTimeout>;
}

function sessionKey(peerDeviceId: string, sessionId: Buffer): string {
  return `${peerDeviceId}:${sessionId.toString('hex')}`;
}

function parseJson(body: Buffer): unknown {
  try {
    const value: unknown = JSON.parse(body.toString('utf8'));
    return value;
  } catch {
    return null;
  }
}

function jsonBody(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8');
}

export class RemoteSessionManager {
  private readonly sessions = new Map<string, SecureSession>();
  private readonly initiators = new Map<string, PendingInitiator>();
  private readonly responders = new Map<string, PendingResponder>();
  private readonly abortedUnknown = new Map<string, number>();
  private readonly closedInBandAt = new Map<string, number>();
  private readonly episodes = new Map<SecureSession, ResumeEpisode>();
  private readonly stateListeners = new Set<
    (session: SecureSession, state: SessionState) => void
  >();
  private readonly unsubscribers: Array<() => void>;
  private disposed = false;
  private readonly sendBudget: SendBudget;

  constructor(private readonly options: SessionManagerOptions) {
    this.sendBudget = {
      used: 0,
      limit: options.sendChainBytes ?? SEND_CHAIN_BYTES,
    };
    this.unsubscribers = [
      options.transport.onFrame((peer, payload) =>
        this.handleFrame(peer, payload),
      ),
      options.transport.onPeerOffline((peer) => this.handlePeerOffline(peer)),
      options.transport.onPeerOnline((peer) => this.handlePeerOnline(peer)),
      options.transport.onUndeliverable((peer) => this.handlePeerOffline(peer)),
    ];
  }

  onSessionStateChange(
    listener: (session: SecureSession, state: SessionState) => void,
  ): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  suspendedSessions(peerDeviceId: string): SecureSession[] {
    return Array.from(this.sessions.values()).filter(
      (session) =>
        session.peerDeviceId === peerDeviceId &&
        (session.state === 'suspended' || session.state === 'resuming'),
    );
  }

  connect(options: ConnectOptions): Promise<SecureSession> {
    if (this.disposed) {
      return Promise.reject(new Error('Remote sessions are shut down.'));
    }
    const refusal = this.admissionRefusal(options.peerDeviceId);
    if (refusal !== null) return Promise.reject(new Error(refusal));
    const sessionId = randomBytes(SESSION_ID_BYTES);
    const key = sessionKey(options.peerDeviceId, sessionId);
    const handshake = new HandshakeInitiator({
      sessionId,
      purpose: options.purpose,
      identity: this.options.identity(),
      peerDeviceId: options.peerDeviceId,
      pinnedPeerPublicKey: options.pinnedPeerPublicKey,
      ...(options.delegation ? { delegation: options.delegation } : {}),
    });
    return new Promise<SecureSession>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.initiators.delete(key);
        reject(
          classifyError(
            new Error('The other computer did not answer the connection.'),
            'external.service_unavailable',
          ),
        );
      }, HANDSHAKE_TIMEOUT_MS);
      this.initiators.set(key, { handshake, resolve, reject, timer });
      const sent = this.options.transport.sendFrame(
        options.peerDeviceId,
        encodeEnvelope('hello1', sessionId, jsonBody(handshake.start())),
        { includeFailureReason: true },
      );
      if (sent !== true) {
        clearTimeout(timer);
        this.initiators.delete(key);
        const error = new Error(
          sent === 'queue-full'
            ? 'Relay send queue is full.'
            : sent === 'too-large'
              ? 'The connection request is too large for the relay.'
              : 'Not connected to the relay.',
        );
        reject(
          sent === 'disconnected'
            ? classifyError(error, 'external.offline')
            : error,
        );
      }
    });
  }

  closePeer(peerDeviceId: string, reason: SessionCloseReason): void {
    this.cancelHandshakes(peerDeviceId, reason);
    for (const session of Array.from(this.sessions.values())) {
      if (session.peerDeviceId !== peerDeviceId) continue;
      if (session.isLingering) this.forget(session);
      else session.close(reason);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    for (const pending of Array.from(this.initiators.values())) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Remote sessions are shut down.'));
    }
    this.initiators.clear();
    for (const pending of Array.from(this.responders.values()))
      clearTimeout(pending.timer);
    this.responders.clear();
    for (const session of Array.from(this.sessions.values())) {
      session.close('shutdown');
      if (session.isLingering) this.forget(session);
    }
    for (const session of Array.from(this.episodes.keys()))
      this.endEpisode(session);
    this.closedInBandAt.clear();
  }

  private forget(session: SecureSession): void {
    session.abandon();
    this.endEpisode(session);
    const key = sessionKey(session.peerDeviceId, session.sessionId);
    if (this.sessions.get(key) === session) this.sessions.delete(key);
  }

  private createSession(
    sessionId: Buffer,
    result: HandshakeResult,
    grant: SessionGrant | null,
  ): SecureSession {
    const { ackCadence, compressor, receiveChainBytes } = this.options;
    return new SecureSession(sessionId, result, this.options.transport, grant, {
      ...(ackCadence === undefined ? {} : { ackCadence }),
      ...(compressor === undefined ? {} : { compressor }),
      sendBudget: this.sendBudget,
      ...(receiveChainBytes === undefined ? {} : { receiveChainBytes }),
    });
  }

  private trackSession(key: string, session: SecureSession): void {
    this.sessions.set(key, session);
    session.onStateChange((state) => {
      if (state === 'active') this.endEpisode(session);
      else this.beginEpisode(session);
      for (const listener of Array.from(this.stateListeners))
        listener(session, state);
    });
    session.onClose((reason) => {
      try {
        this.options.onSessionClosed?.({
          purpose: session.purpose,
          role: session.role,
          reason,
          durationMs: Date.now() - session.establishedAt,
        });
      } catch {}
      if (session.isLingering) return;
      this.endEpisode(session);
      this.sessions.delete(key);
      if (session.closedInBand) {
        this.recordClosedInBand(key);
      } else if (reason !== 'peer_closed' && reason !== 'peer_offline') {
        this.abort(session.peerDeviceId, session.sessionId, reason);
      }
    });
  }

  private admissionRefusal(peer: string): string | null {
    const pending =
      this.countForPeer(this.initiators, peer) +
      this.countForPeer(this.responders, peer);
    if (
      pending >= MAX_PENDING_HANDSHAKES_PER_PEER ||
      pending + this.countForPeer(this.sessions, peer) >= MAX_SESSIONS_PER_PEER
    ) {
      return 'Too many connections with this device.';
    }
    return null;
  }

  private countForPeer(map: Map<string, unknown>, peer: string): number {
    let count = 0;
    for (const key of Array.from(map.keys())) {
      if (key.startsWith(`${peer}:`)) count += 1;
    }
    return count;
  }

  private abort(peer: string, sessionId: Buffer, message: string): void {
    this.options.transport.sendFrame(
      peer,
      encodeEnvelope('abort', sessionId, jsonBody({ message })),
    );
  }

  private handleFrame(peer: string, payload: Buffer): void {
    if (this.disposed) return;
    const envelope = decodeEnvelope(payload);
    if (envelope === null) return;
    const key = sessionKey(peer, envelope.sessionId);
    try {
      switch (envelope.type) {
        case 'data': {
          const session = this.sessions.get(key);
          if (session) session.receive(envelope.body);
          else if (!this.wasRecentlyClosedInBand(key))
            this.answerUnknownSession(peer, envelope.sessionId, key);
          return;
        }
        case 'hello1':
          this.handleHello1(peer, envelope.sessionId, key, envelope.body);
          return;
        case 'hello2':
          this.handleHello2(peer, envelope.sessionId, key, envelope.body);
          return;
        case 'hello3':
          this.handleHello3(peer, envelope.sessionId, key, envelope.body);
          return;
        case 'hello4':
          this.handleHello4(peer, envelope.sessionId, key, envelope.body);
          return;
        case 'abort':
          this.handleAbort(key, envelope.body);
          return;
        case 'resume1':
          this.handleResume1(peer, envelope.sessionId, key, envelope.body);
          return;
        case 'resume2':
          this.handleResume2(peer, envelope.sessionId, key, envelope.body);
          return;
      }
    } catch (error) {
      this.failHandshake(peer, envelope.sessionId, key, error);
    }
  }

  private failHandshake(
    peer: string,
    sessionId: Buffer,
    key: string,
    error: unknown,
  ): void {
    const message =
      error instanceof Error ? error.message : 'Connection refused.';
    const initiator = this.initiators.get(key);
    if (initiator) {
      clearTimeout(initiator.timer);
      this.initiators.delete(key);
      initiator.reject(
        error instanceof Error ? error : new Error('Connection refused.'),
      );
      return;
    }
    const responder = this.responders.get(key);
    if (responder) {
      clearTimeout(responder.timer);
      this.responders.delete(key);
    }
    this.abort(peer, sessionId, message);
  }

  private handleHello1(
    peer: string,
    sessionId: Buffer,
    key: string,
    body: Buffer,
  ): void {
    if (this.responders.has(key) || this.sessions.has(key)) return;
    const refusal = this.admissionRefusal(peer);
    if (refusal !== null) {
      this.abort(peer, sessionId, refusal);
      return;
    }
    const hello1 = Hello1Schema.parse(parseJson(body));
    assertHello1Sender(hello1, peer);
    const pending: PendingResponder = {
      handshake: null,
      grant: null,
      finishing: false,
      sessionId,
      timer: setTimeout(() => {
        if (this.responders.get(key) === pending) this.responders.delete(key);
      }, HANDSHAKE_TIMEOUT_MS),
    };
    this.responders.set(key, pending);
    void this.admitHello1(peer, sessionId, key, hello1, pending);
  }

  private async authorizeSafely(
    request: HandshakeAdmission,
  ): Promise<SessionGrant | null> {
    try {
      return await this.options.authorize(request);
    } catch {
      return null;
    }
  }

  private async admitHello1(
    peer: string,
    sessionId: Buffer,
    key: string,
    hello1: Hello1,
    pending: PendingResponder,
  ): Promise<void> {
    const grant = await this.authorizeSafely({
      stage: 'hello1',
      purpose: hello1.purpose,
      initiatorKey: hello1.initiatorKey,
      peerDeviceId: peer,
      delegation: hello1.delegation ?? null,
    });
    if (this.disposed || this.responders.get(key) !== pending) return;
    try {
      if (grant === null) {
        throw new HandshakeError(
          'unauthorized_peer',
          'This computer has not allowed that device.',
        );
      }
      const handshake = new HandshakeResponder({
        sessionId,
        identity: this.options.identity(),
        peerDeviceId: peer,
        authorize: (): boolean => true,
      });
      const hello2 = handshake.receiveHello1(hello1);
      pending.handshake = handshake;
      pending.grant = grant;
      this.options.transport.sendFrame(
        peer,
        encodeEnvelope('hello2', sessionId, jsonBody(hello2)),
      );
    } catch (error) {
      this.failHandshake(peer, sessionId, key, error);
    }
  }

  private recordClosedInBand(key: string): void {
    const now = Date.now();
    this.closedInBandAt.delete(key);
    if (this.closedInBandAt.size >= MAX_TRACKED_IN_BAND_CLOSES) {
      for (const [tracked, at] of Array.from(this.closedInBandAt)) {
        if (now - at >= IN_BAND_CLOSE_QUIET_MS) {
          this.closedInBandAt.delete(tracked);
        }
      }
      while (this.closedInBandAt.size >= MAX_TRACKED_IN_BAND_CLOSES) {
        const oldest = this.closedInBandAt.keys().next();
        if (oldest.done) break;
        this.closedInBandAt.delete(oldest.value);
      }
    }
    this.closedInBandAt.set(key, now);
  }

  private wasRecentlyClosedInBand(key: string): boolean {
    const at = this.closedInBandAt.get(key);
    if (at === undefined) return false;
    if (Date.now() - at >= IN_BAND_CLOSE_QUIET_MS) {
      this.closedInBandAt.delete(key);
      return false;
    }
    return true;
  }

  private answerUnknownSession(
    peer: string,
    sessionId: Buffer,
    key: string,
  ): void {
    const now = Date.now();
    const last = this.abortedUnknown.get(key);
    if (last !== undefined && now - last < UNKNOWN_SESSION_ABORT_WINDOW_MS) {
      return;
    }
    if (this.abortedUnknown.size >= MAX_TRACKED_UNKNOWN_SESSIONS) {
      for (const [tracked, at] of Array.from(this.abortedUnknown)) {
        if (now - at >= UNKNOWN_SESSION_ABORT_WINDOW_MS) {
          this.abortedUnknown.delete(tracked);
        }
      }
      if (this.abortedUnknown.size >= MAX_TRACKED_UNKNOWN_SESSIONS) return;
    }
    this.abortedUnknown.set(key, now);
    this.abort(peer, sessionId, UNKNOWN_SESSION_MESSAGE);
  }

  private handleHello2(
    peer: string,
    sessionId: Buffer,
    key: string,
    body: Buffer,
  ): void {
    const pending = this.initiators.get(key);
    if (!pending) {
      this.answerUnknownSession(peer, sessionId, key);
      return;
    }
    const hello3 = pending.handshake.receiveHello2(
      Hello2Schema.parse(parseJson(body)),
    );
    this.options.transport.sendFrame(
      peer,
      encodeEnvelope('hello3', sessionId, jsonBody(hello3)),
    );
  }

  private handleHello3(
    peer: string,
    sessionId: Buffer,
    key: string,
    body: Buffer,
  ): void {
    const pending = this.responders.get(key);
    if (!pending) {
      this.answerUnknownSession(peer, sessionId, key);
      return;
    }
    if (pending.finishing) return;
    const handshake = pending.handshake;
    const grant = pending.grant;
    if (handshake === null || grant === null) {
      throw new HandshakeError('unexpected_message', 'Unexpected hello3.');
    }
    const finished = handshake.receiveHello3(
      Hello3Schema.parse(parseJson(body)),
    );
    pending.finishing = true;
    void this.finishResponder(peer, sessionId, key, pending, grant, finished);
  }

  private async finishResponder(
    peer: string,
    sessionId: Buffer,
    key: string,
    pending: PendingResponder,
    first: SessionGrant,
    finished: { hello4: Hello4; result: HandshakeResult },
  ): Promise<void> {
    const { hello4, result } = finished;
    const grant = await this.authorizeSafely({
      stage: 'hello3',
      purpose: result.purpose,
      initiatorKey: result.peerPublicKey,
      peerDeviceId: peer,
      delegation: result.delegation,
    });
    if (this.disposed || this.responders.get(key) !== pending) return;
    clearTimeout(pending.timer);
    this.responders.delete(key);
    if (grant === null || !sameGrant(first, grant)) {
      this.abort(peer, sessionId, 'This computer is not allowed to connect.');
      return;
    }
    const session = this.createSession(sessionId, result, grant);
    this.trackSession(key, session);
    if (session.purpose === 'control') {
      for (const other of Array.from(this.sessions.values())) {
        if (
          other === session ||
          other.peerDeviceId !== peer ||
          other.role !== 'responder' ||
          other.state === 'active'
        ) {
          continue;
        }
        if (other.isLingering) this.forget(other);
        else other.close('peer_offline');
      }
    }
    const sent = this.options.transport.sendFrame(
      peer,
      encodeEnvelope('hello4', sessionId, jsonBody(hello4)),
    );
    if (!sent) {
      session.close('transport_error');
      return;
    }
    this.options.onIncomingSession(session);
  }

  private handleHello4(
    peer: string,
    sessionId: Buffer,
    key: string,
    body: Buffer,
  ): void {
    const pending = this.initiators.get(key);
    if (!pending) {
      this.answerUnknownSession(peer, sessionId, key);
      return;
    }
    const result = pending.handshake.receiveHello4(
      Hello4Schema.parse(parseJson(body)),
    );
    clearTimeout(pending.timer);
    this.initiators.delete(key);
    const session = this.createSession(sessionId, result, null);
    this.trackSession(key, session);
    pending.resolve(session);
  }

  private handleAbort(key: string, body: Buffer): void {
    const session = this.sessions.get(key);
    if (session) {
      if (session.isLingering) this.forget(session);
      else session.close('peer_closed');
      return;
    }
    const responder = this.responders.get(key);
    if (responder) {
      clearTimeout(responder.timer);
      this.responders.delete(key);
      return;
    }
    const pending = this.initiators.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.initiators.delete(key);
    const parsed = parseJson(body);
    const message =
      parsed !== null &&
      typeof parsed === 'object' &&
      'message' in parsed &&
      typeof parsed.message === 'string'
        ? parsed.message
        : 'The other computer refused the connection.';
    pending.reject(new HandshakeError('unauthorized_peer', message));
  }

  private cancelHandshakes(peer: string, reason: SessionCloseReason): void {
    const message =
      reason === 'peer_offline'
        ? 'The other computer went offline.'
        : 'The connection was closed.';
    for (const [key, pending] of Array.from(this.initiators)) {
      if (!key.startsWith(`${peer}:`)) continue;
      clearTimeout(pending.timer);
      this.initiators.delete(key);
      const error = new Error(message);
      pending.reject(
        reason === 'peer_offline'
          ? classifyError(error, 'external.offline')
          : error,
      );
    }
    for (const [key, pending] of Array.from(this.responders)) {
      if (!key.startsWith(`${peer}:`)) continue;
      clearTimeout(pending.timer);
      this.responders.delete(key);
      if (reason !== 'peer_offline') {
        this.abort(peer, pending.sessionId, message);
      }
    }
  }

  private handlePeerOffline(peer: string): void {
    this.cancelHandshakes(peer, 'peer_offline');
    for (const session of Array.from(this.sessions.values())) {
      if (session.peerDeviceId !== peer) continue;
      if (!session.suspend()) session.close('peer_offline');
    }
  }

  private handlePeerOnline(peer: string): void {
    if (this.disposed) return;
    for (const session of Array.from(this.sessions.values())) {
      if (
        session.peerDeviceId === peer &&
        session.role === 'initiator' &&
        session.resumable
      ) {
        session.markResuming();
        this.sendResume1(session);
      }
    }
  }

  private beginEpisode(session: SecureSession): void {
    if (this.episodes.has(session) || session.isClosed) return;
    const initiator = session.role === 'initiator';
    const deadlines = this.options.resumeDeadlineMs;
    const deadlineMs = initiator
      ? (deadlines?.initiator ?? CONTROLLER_RESUME_DEADLINE_MS)
      : (deadlines?.responder ?? HOST_RESUME_DEADLINE_MS);
    const deadline = setTimeout(() => {
      if (session.isLingering) this.forget(session);
      else session.close('peer_offline');
    }, deadlineMs);
    deadline.unref?.();
    let retry: ReturnType<typeof setInterval> | null = null;
    if (initiator) {
      retry = setInterval(() => {
        session.markResuming();
        this.sendResume1(session);
      }, this.options.resumeRetryMs ?? RESUME_RETRY_MS);
      retry.unref?.();
    }
    this.episodes.set(session, {
      deadline,
      retry,
      nonce: createResumeNonce(),
      authorizing: false,
      advertisedReceiveCounter: null,
    });
  }

  private endEpisode(session: SecureSession): void {
    const episode = this.episodes.get(session);
    if (!episode) return;
    clearTimeout(episode.deadline);
    if (episode.retry) clearInterval(episode.retry);
    this.episodes.delete(session);
  }

  private sendResume1(session: SecureSession): void {
    const episode = this.episodes.get(session);
    if (!episode || session.state !== 'resuming') return;
    const advertised = session.nextReceiveCounter;
    const resume1 = buildResume1(
      session.handshake.resumeKey,
      session.sessionId,
      episode.nonce,
      advertised,
    );
    const firstAttempt = episode.advertisedReceiveCounter === null;
    if (firstAttempt) episode.advertisedReceiveCounter = advertised;
    const sent = this.options.transport.sendFrame(
      session.peerDeviceId,
      encodeEnvelope('resume1', session.sessionId, jsonBody(resume1)),
    );
    if (!sent) {
      if (firstAttempt) episode.advertisedReceiveCounter = null;
      session.suspend();
    }
  }

  private handleResume1(
    peer: string,
    sessionId: Buffer,
    key: string,
    body: Buffer,
  ): void {
    const session = this.sessions.get(key);
    if (!session) {
      if (!this.wasRecentlyClosedInBand(key)) {
        this.answerUnknownSession(peer, sessionId, key);
      }
      return;
    }
    if (session.role !== 'responder') return;
    const parsed = Resume1Schema.safeParse(parseJson(body));
    const opened = parsed.success
      ? openResume1(session.handshake.resumeKey, sessionId, parsed.data)
      : null;
    if (opened === null) return;
    if (
      !session.resumable &&
      !session.isLingering &&
      session.state !== 'active'
    ) {
      session.close('transport_error');
      return;
    }
    if (this.episodes.get(session)?.authorizing === true) return;
    const episode = this.episodes.get(session);
    if (episode) episode.authorizing = true;
    void this.admitResume(peer, session, opened);
  }

  private async admitResume(
    peer: string,
    session: SecureSession,
    request: { nonce: Buffer; nextExpected: bigint },
  ): Promise<void> {
    const grant = await this.authorizeSafely({
      stage: 'resume',
      purpose: session.purpose,
      initiatorKey: session.handshake.peerPublicKey,
      peerDeviceId: peer,
      delegation: session.handshake.delegation,
    });
    const episode = this.episodes.get(session);
    if (episode) episode.authorizing = false;
    if (this.disposed || (session.isClosed && !session.isLingering)) return;
    if (
      grant === null ||
      session.grant === null ||
      !sameGrant(session.grant, grant)
    ) {
      if (session.isLingering) {
        this.forget(session);
        this.abort(peer, session.sessionId, 'revoked');
      } else {
        session.close('revoked');
      }
      return;
    }
    const resume2 = buildResume2(
      session.handshake.resumeKey,
      session.sessionId,
      request.nonce,
      session.nextReceiveCounter,
    );
    const sent = this.options.transport.sendFrame(
      peer,
      encodeEnvelope('resume2', session.sessionId, jsonBody(resume2)),
    );
    if (!sent) {
      if (session.state === 'active') session.close('transport_error');
      return;
    }
    if (!session.resumable && !session.isLingering) {
      return;
    }
    if (!session.resumeFrom(request.nextExpected)) {
      if (session.isLingering) this.forget(session);
      else session.close('protocol_error');
      return;
    }
    if (session.isClosed && !session.isLingering) this.forget(session);
  }

  private handleResume2(
    peer: string,
    sessionId: Buffer,
    key: string,
    body: Buffer,
  ): void {
    const session = this.sessions.get(key);
    if (!session) {
      if (!this.wasRecentlyClosedInBand(key)) {
        this.answerUnknownSession(peer, sessionId, key);
      }
      return;
    }
    if (session.role !== 'initiator' || session.state === 'active') return;
    const episode = this.episodes.get(session);
    const parsed = Resume2Schema.safeParse(parseJson(body));
    const nextExpected =
      episode && parsed.success
        ? openResume2(
            session.handshake.resumeKey,
            sessionId,
            episode.nonce,
            parsed.data,
          )
        : null;
    if (nextExpected === null) return;
    if (
      !session.resumeFrom(
        nextExpected,
        episode?.advertisedReceiveCounter ?? undefined,
      )
    ) {
      session.close('protocol_error');
    }
  }
}
