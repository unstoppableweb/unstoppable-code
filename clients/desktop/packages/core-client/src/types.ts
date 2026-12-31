import type { CanopyFramedConnection } from '@canopy/core-transport/types';
import type {
  CanopyErrorPayload,
  CanopyHostExecution,
  CanopyInstructionDefinitionMap,
  CanopyQueryDefinitionMap,
  CanopyQueryRequestMetadata,
  CanopyRequestMetadata,
  CanopySchemaInput,
  CanopySchemaOutput,
  CanopyStreamCursor,
  CanopyStreamDefinitionMap,
  CoreRuntimeInitializeResult,
  CoreClientLeaseEvicted,
  CoreClientWindowTicket,
} from '@canopy/protocol/canopy-core';

export interface CanopyClientDefinitions<
  Q extends CanopyQueryDefinitionMap,
  I extends CanopyInstructionDefinitionMap,
  S extends CanopyStreamDefinitionMap,
> {
  readonly queries: Q;
  readonly instructions: I;
  readonly streams: S;
}

export interface CanopyClientOptions<
  Q extends CanopyQueryDefinitionMap,
  I extends CanopyInstructionDefinitionMap = Record<never, never>,
  S extends CanopyStreamDefinitionMap = Record<never, never>,
> {
  /** An authenticated connection from any binding; the client takes ownership. */
  readonly connection: CanopyFramedConnection;
  readonly clientName: string;
  readonly clientVersion: string;
  readonly definitions: CanopyClientDefinitions<Q, I, S>;
  /** Defaults to `CANOPY_CLIENT_PROTOCOL_VERSIONS`. */
  readonly protocolVersions?: readonly number[];
  readonly clientCapabilities?: readonly string[];
  /**
   * Owner sessions only (CAN-5771): proves the daemon's owner secret for this
   * connection. Called once with the connection's server-issued id; the
   * result is sent as `client.ownerProof` in `core.runtime.initialize`.
   * Trusted main composition only; never from renderer, Portal or remote input.
   */
  readonly ownerProof?: (connectionId: string) => string;
  /**
   * The launching desktop's ordinary sessions: proves this
   * connection comes from the desktop that holds the daemon's owner secret.
   * Called once with the connection's server-issued id; the result is sent as
   * `client.desktopPeerProof`. A refused proof leaves an ordinary session.
   * Trusted main composition only; never from renderer, Portal or remote input.
   */
  readonly desktopPeerProof?: (connectionId: string) => string;
  /**
   * CAN-5865 L10: asks the daemon to prove it holds the spawn owner secret,
   * sending `client.serverChallenge`. Only then is `serverProven` true, and
   * only then does `sealForProvenServer` seal. A throw from `challenge` or
   * `verify` leaves the connection ordinary and unproven, never failed.
   * Trusted main composition only; never from renderer, Portal or remote input.
   */
  readonly serverIdentity?: CanopyServerIdentity;
  /**
   * A renderer window's single-use ticket from its host (CAN-8039), sent as
   * `client.windowTicket`: the daemon serves this connection as that window,
   * or closes it when the ticket is refused. Never beside an owner proof.
   */
  readonly windowTicket?: CoreClientWindowTicket;
  /** Aborting closes the client and the connection. */
  readonly signal?: AbortSignal;
  /**
   * Observes an `onFrame` or `onLeaseEvicted` listener that threw. The
   * failure stays contained either way: delivery to the other listeners and
   * the receive loop go on. Receives the thrown value as is, so the host
   * decides what of it may be recorded. Default: dropped.
   */
  readonly onListenerError?: (error: unknown) => void;
}

/** A launcher's check of the daemon's spawn secret, and sealing to it (CAN-5865 L10). */
export interface CanopyServerIdentity {
  /** A fresh 43-character base64url challenge for one connection. */
  challenge(): string;
  /** Whether `proof` is the spawn secret's server proof for this connection and challenge. */
  verify(connectionId: string, challenge: string, proof: string): boolean;
  /** `material` sealed to the spawn secret for `family` at `generation`. */
  seal(
    family: string,
    generation: string,
    material: Uint8Array,
  ): Promise<string>;
}

/** Authority, runtime, host, and epoch are independent; never derive one from another. */
export interface CanopyRuntimeIdentity {
  readonly connectionId: string;
  readonly authorityId: string | null;
  readonly runtimeId: string;
  readonly hostId: string;
  readonly daemonEpoch: string;
  readonly profile: CoreRuntimeInitializeResult['runtime']['profile'];
  readonly buildVersion: string;
  readonly protocolVersion: number;
}

export type CanopyManifestKind = 'operations' | 'events' | 'streams';

/**
 * The connection's effective allowlists. The public sets are informational
 * copies; `has` reads a private snapshot that callers cannot mutate.
 */
export interface CanopyEffectiveManifest {
  readonly operations: ReadonlySet<string>;
  readonly events: ReadonlySet<string>;
  readonly streams: ReadonlySet<string>;
  /**
   * Minor schema revisions the runtime serves above an operation's version
   * (protocol rule 5); a client asks for one only when it is listed here.
   */
  readonly schemaRevisions?: ReadonlyMap<string, number>;
  has(kind: CanopyManifestKind, name: string): boolean;
}

export interface CanopyClientQueryOptions {
  readonly metadata?: CanopyQueryRequestMetadata;
  readonly signal?: AbortSignal;
  /**
   * Same-host execution input, sent as `_execution` only by operations that
   * accept it (CAN-5496). Supply it only from a trusted host builder; never
   * from params, renderer, Portal or remote input. Never log it.
   */
  readonly execution?: CanopyHostExecution;
  /**
   * Request headers for this call alone, on bindings whose messages are
   * requests (HTTP): the web's same-origin wake proof of a waking read
   * (CAN-6093).
   */
  readonly headers?: Readonly<Record<string, string>>;
}
export interface CanopyClientInstructionOptions {
  /** Local dispatch marker, invoked at transport handoff after pre-write checks. */
  readonly markDispatched?: () => void;
  readonly metadata?: CanopyRequestMetadata;
  readonly signal?: AbortSignal;
  /** As {@link CanopyClientQueryOptions.execution}. */
  readonly execution?: CanopyHostExecution;
  /**
   * Request headers for this call alone, on bindings whose messages are
   * requests (HTTP): the web's same-origin wake proof (CAN-6110).
   */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Lets this call's own request outlive the page and the connection's close,
   * on bindings whose messages are requests (HTTP): a queued-edit hold
   * released as the page hides (CAN-6924). Its reply may never arrive.
   */
  readonly keepalive?: boolean;
}
export interface CanopyClientStreamOptions<Frame = unknown> extends Omit<
  CanopyClientQueryOptions,
  'headers'
> {
  /** Attached before the next receive is processed, so no frame is missed. */
  readonly onFrame?: (frame: Frame) => void;
}

export type CanopyClientStreamFrame<Item, End> =
  | { kind: 'item'; cursor: CanopyStreamCursor; item: Item }
  | ({
      kind: 'end';
      cursor: CanopyStreamCursor;
      outcome: 'completed' | 'cancelled' | 'error';
      error: CanopyErrorPayload | null;
    } & End);

export interface CanopyClientStreamHandle<Item, End> {
  requestId: string;
  openResult: {
    subscriptionId: string;
    acceptedCursor: CanopyStreamCursor | null;
  };
  /** Exclusive with `onFrame`. */
  frames: AsyncIterable<CanopyClientStreamFrame<Item, End>>;
  /** Flushes buffered frames, then delivers each new frame. Returns an unsubscribe. */
  onFrame(
    listener: (frame: CanopyClientStreamFrame<Item, End>) => void,
  ): () => void;
  close(): void;
}

type QueryName<Q extends CanopyQueryDefinitionMap> = Extract<keyof Q, string>;
type InstructionName<I extends CanopyInstructionDefinitionMap> = Extract<
  keyof I,
  string
>;
type StreamName<S extends CanopyStreamDefinitionMap> = Extract<keyof S, string>;
type StreamFrameFor<
  S extends CanopyStreamDefinitionMap,
  N extends StreamName<S>,
> = CanopyClientStreamFrame<
  CanopySchemaOutput<S[N]['item']>,
  CanopySchemaOutput<S[N]['end']>
>;

export interface CanopyClient<
  Q extends CanopyQueryDefinitionMap = CanopyQueryDefinitionMap,
  I extends CanopyInstructionDefinitionMap = CanopyInstructionDefinitionMap,
  S extends CanopyStreamDefinitionMap = CanopyStreamDefinitionMap,
> {
  readonly connection: CanopyFramedConnection;
  /** The validated `core.runtime.initialize` runtime descriptor. */
  readonly runtime: CoreRuntimeInitializeResult['runtime'];
  readonly identity: CanopyRuntimeIdentity;
  readonly manifest: CanopyEffectiveManifest;
  /**
   * The account the runtime serves this connection as, from
   * `core.runtime.initialize`'s `authentication.principal` (CAN-6828).
   */
  readonly principal?: { readonly userId: string };
  /**
   * CAN-5865 L10: the daemon proved the spawn secret to this connection's
   * `serverIdentity`. A relay can pass the proof through, so it gates sending
   * and never replaces sealing. Optional for other client implementations;
   * read it as `=== true`.
   */
  readonly serverProven?: boolean;
  /** Seals for the proven daemon's spawn secret; rejects unless `serverProven`. */
  sealForProvenServer?(
    family: string,
    generation: string,
    material: Uint8Array,
  ): Promise<string>;
  /** Aborts when the client closes or its connection drops. */
  readonly signal: AbortSignal;
  /** Authenticated binding lifecycle notification; never a domain-event subscription. */
  onLeaseEvicted(listener: (event: CoreClientLeaseEvicted) => void): () => void;
  query<N extends QueryName<Q>>(
    name: N,
    params: CanopySchemaOutput<Q[N]['params']>,
    options?: CanopyClientQueryOptions,
  ): Promise<CanopySchemaOutput<Q[N]['result']>>;
  instruction<N extends InstructionName<I>>(
    name: N,
    params: CanopySchemaInput<I[N]['params']>,
    options?: CanopyClientInstructionOptions,
  ): Promise<CanopySchemaOutput<I[N]['result']>>;
  openStream<N extends StreamName<S>>(
    name: N,
    params: CanopySchemaInput<S[N]['params']>,
    options?: CanopyClientStreamOptions<StreamFrameFor<S, N>>,
  ): Promise<
    CanopyClientStreamHandle<
      CanopySchemaOutput<S[N]['item']>,
      CanopySchemaOutput<S[N]['end']>
    >
  >;
  close(): Promise<void>;
}
