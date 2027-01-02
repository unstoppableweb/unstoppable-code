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
  readonly connection: CanopyFramedConnection;
  readonly clientName: string;
  readonly clientVersion: string;
  readonly definitions: CanopyClientDefinitions<Q, I, S>;
  readonly protocolVersions?: readonly number[];
  readonly clientCapabilities?: readonly string[];
  readonly ownerProof?: (connectionId: string) => string;
  readonly desktopPeerProof?: (connectionId: string) => string;
  readonly serverIdentity?: CanopyServerIdentity;
  readonly windowTicket?: CoreClientWindowTicket;
  readonly signal?: AbortSignal;
  readonly onListenerError?: (error: unknown) => void;
}

export interface CanopyServerIdentity {
  challenge(): string;
  verify(connectionId: string, challenge: string, proof: string): boolean;
  seal(
    family: string,
    generation: string,
    material: Uint8Array,
  ): Promise<string>;
}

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

export interface CanopyEffectiveManifest {
  readonly operations: ReadonlySet<string>;
  readonly events: ReadonlySet<string>;
  readonly streams: ReadonlySet<string>;
  readonly schemaRevisions?: ReadonlyMap<string, number>;
  has(kind: CanopyManifestKind, name: string): boolean;
}

export interface CanopyClientQueryOptions {
  readonly metadata?: CanopyQueryRequestMetadata;
  readonly signal?: AbortSignal;
  readonly execution?: CanopyHostExecution;
  readonly headers?: Readonly<Record<string, string>>;
}
export interface CanopyClientInstructionOptions {
  readonly markDispatched?: () => void;
  readonly metadata?: CanopyRequestMetadata;
  readonly signal?: AbortSignal;
  readonly execution?: CanopyHostExecution;
  readonly headers?: Readonly<Record<string, string>>;
  readonly keepalive?: boolean;
}
export interface CanopyClientStreamOptions<Frame = unknown> extends Omit<
  CanopyClientQueryOptions,
  'headers'
> {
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
  frames: AsyncIterable<CanopyClientStreamFrame<Item, End>>;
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
  readonly runtime: CoreRuntimeInitializeResult['runtime'];
  readonly identity: CanopyRuntimeIdentity;
  readonly manifest: CanopyEffectiveManifest;
  readonly principal?: { readonly userId: string };
  readonly serverProven?: boolean;
  sealForProvenServer?(
    family: string,
    generation: string,
    material: Uint8Array,
  ): Promise<string>;
  readonly signal: AbortSignal;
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
