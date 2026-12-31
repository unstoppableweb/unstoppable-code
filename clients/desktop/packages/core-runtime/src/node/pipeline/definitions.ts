import { createHash, randomUUID } from 'node:crypto';
import {
  getTriggerTypes,
  normalizePipeline,
  parsePipelineText,
  serializePipelineDocument,
  validateCuratedPipeline,
  type NormalizePipelineOptions,
  type Pipeline,
} from '@canopy/pipeline-interop';
import {
  PIPELINE_DEFINITION_DIAGNOSTIC_CODES,
  PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH,
  PIPELINE_DEFINITION_LIST_DEFAULT_LIMIT,
  PIPELINE_DEFINITION_SOURCES,
  PIPELINE_DEFINITION_TRIGGER_TYPES,
  type CanopyErrorKind,
  type CanopyWorkspaceScope,
  type PipelineDefinition,
  type PipelineDefinitionDiagnostic,
  type PipelineDefinitionDocument,
  type PipelineDefinitionDeleteParams,
  type PipelineDefinitionDeleteResult,
  type PipelineDefinitionDuplicateParams,
  type PipelineDefinitionDuplicateResult,
  type PipelineDefinitionFormat,
  type PipelineDefinitionImportErrorCode,
  type PipelineDefinitionImportParams,
  type PipelineDefinitionImportPrepared,
  type PipelineDefinitionImportResult,
  type PipelineDefinitionListParams,
  type PipelineDefinitionListResult,
  type PipelineDefinitionRemoteClearParams,
  type PipelineDefinitionRemoteClearResult,
  type PipelineDefinitionRemoteLink,
  type PipelineDefinitionRemoteSetParams,
  type PipelineDefinitionSource,
  type PipelineDefinitionSetEnabledParams,
  type PipelineDefinitionSetEnabledResult,
  type PipelineDefinitionSummary,
  type PipelineDefinitionUpsertParams,
  type PipelineDefinitionValidateResult,
  type CanopyJsonValue,
  CanopyErrorPayloadSchema,
} from '@canopy/protocol/canopy-core';
import {
  isSharedPipelineLocalId,
  parsePackagedPipelineId,
  parsePublicPipelineShareId,
  validatePipelinePackageManifest,
  type CuratedPipelineOrigin,
  type PipelinePackageManifestV1,
} from '@canopy/protocol/pipelines';
import { CanopyOperationError } from '../../runtime/errors';

/** One definition a source can list without reading its document. */
export interface PipelineDefinitionSourceEntry {
  readonly source: PipelineDefinitionSource;
  readonly definitionId: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly readonly: boolean;
  readonly revision: number;
  readonly owner: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  /** Recorded metadata; derived from the document when absent. */
  readonly triggerTypes?: readonly PipelineDefinitionSummary['triggerTypes'][number][];
  readonly executionScopes?: readonly PipelineDefinitionSummary['executionScopes'][number][];
  /** Checksum of the document when the source knows it without a read. */
  readonly checksum?: string;
}

export interface PipelineDefinitionSourceDocument extends PipelineDefinitionSourceEntry {
  readonly format: PipelineDefinitionFormat;
  readonly text: string;
}

export interface PipelineDefinitionSourceContext {
  readonly scope: CanopyWorkspaceScope;
  readonly signal: AbortSignal;
  /** The port's sources this call asked for; a port reads only these. */
  readonly sources: readonly PipelineDefinitionSource[];
  /**
   * A list's query, which a source may use to narrow its own read; core
   * still filters every row by it.
   */
  readonly query?: string;
  /**
   * The run owner a read is for. A port authorizes the definition against
   * this owner instead of the selected navigation context.
   */
  readonly owner?: string;
  /**
   * A list's `projectDiscovery`: `bounded` asks the project source to stay
   * within its unattended-scan bounds and to fail when one cuts it short,
   * so the source is reported unavailable rather than listed in part.
   */
  readonly projectDiscovery?: 'bounded';
}

/**
 * A host binding for one or more definition sources. The host stays the
 * reader and writer of each source's storage and applies its own
 * resource-context visibility; core owns which source a definition id
 * resolves to, validation, and the canonical record.
 */
export interface PipelineDefinitionSourcePort {
  readonly sources: readonly PipelineDefinitionSource[];
  /**
   * A failing optional source is reported in `unavailableSources` and never
   * hides the others, as an unavailable account or catalog never hides local
   * pipelines. A failing required source fails the list.
   */
  readonly optional?: boolean;
  list(
    context: PipelineDefinitionSourceContext,
  ): Promise<readonly PipelineDefinitionSourceEntry[]>;
  /** `null` when the source has no such definition. */
  read(
    source: PipelineDefinitionSource,
    definitionId: string,
    context: PipelineDefinitionSourceContext,
  ): Promise<PipelineDefinitionSourceDocument | null>;
  /**
   * The current revision of a remote definition (curated or shared) to
   * install, read from the remote itself rather than a local cache; `null`
   * when it has none. Absent on sources nothing installs from.
   */
  remote?(
    source: PipelineDefinitionSource,
    definitionId: string,
    context: PipelineDefinitionRemoteContext,
  ): Promise<PipelineDefinitionRemote | null>;
}

/**
 * Where an import reads a remote revision from: a source definitions also
 * resolve from, or one only installs read and no definition id names: a
 * public share, or a pipeline a capability package carries.
 */
export type PipelineDefinitionRemoteSource =
  | Extract<PipelineDefinitionSource, 'curated' | 'shared'>
  | 'publicShare'
  | 'package';

/** A remote's read for an import. */
export interface PipelineDefinitionRemoteContext extends PipelineDefinitionSourceContext {
  /**
   * The version the caller reviewed, which a remote may forward so the
   * remote itself refuses a changed revision; core still compares it.
   */
  readonly expectedRemoteVersion: string | null;
}

/** A host binding for a remote only installs read from. */
export interface PipelineDefinitionRemoteReader {
  readonly source: Exclude<
    PipelineDefinitionRemoteSource,
    PipelineDefinitionSource
  >;
  /** The current revision of the remote, or `null` when it has none. */
  remote(
    definitionId: string,
    context: PipelineDefinitionRemoteContext,
  ): Promise<PipelineDefinitionRemote | null>;
}

/** A remote revision a source offers for install. */
export interface PipelineDefinitionRemote {
  /** The display fields an install keeps and the exact bytes it stores. */
  readonly document: Pick<
    PipelineDefinitionSourceDocument,
    'name' | 'description' | 'icon' | 'format' | 'text'
  > &
    Partial<PipelineDefinitionSourceDocument>;
  /** The version an import pins with `expectedRemoteVersion`. */
  readonly remoteVersion: string;
  /**
   * The user definition an earlier install of this remote holds, which an
   * import naming no `definitionId` updates in place rather than adding a
   * copy; `null` adds one. Read once the package is prepared.
   */
  installTarget?(): Promise<string | null>;
  /**
   * The package the revision ships with, prepared once the version pin has
   * passed. A curated revision is validated against it with the rule the
   * catalog applied at publication.
   */
  packageManifest?(): Promise<PipelinePackageManifestV1 | undefined>;
  /**
   * Stores the validated install as a user definition with the provenance
   * this remote carries, or leaves nothing behind: a replaced definition is
   * restored and a created one removed.
   */
  install(
    write: PipelineDefinitionInstall,
    context: PipelineDefinitionWriteContext,
  ): Promise<PipelineDefinitionSourceDocument>;
}

/** A validated remote revision to store under the id core chose. */
export interface PipelineDefinitionInstall extends Omit<
  PipelineDefinitionWrite,
  'definitionId' | 'expectedRevision'
> {
  readonly definitionId: string;
  /** Whether `definitionId` names an existing user definition to replace. */
  readonly replaces: boolean;
}

/** A validated document for the writable source to store. */
export interface PipelineDefinitionWrite {
  /** `null` creates a definition under a new id. */
  readonly definitionId: string | null;
  /** `null` writes without a revision precondition. */
  readonly expectedRevision: number | null;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  /** The document text to keep verbatim; a parsed document is serialized. */
  readonly text: string;
  readonly pipeline: Pipeline;
  /**
   * For a create, the id core assigned; the host refuses one that is taken.
   * Absent, the host picks a new id.
   */
  readonly createId?: string;
  /** The catalog entry a curated install came from, which the copy keeps. */
  readonly curatedOrigin?: CuratedPipelineOrigin;
}

/**
 * The id a keyed create or copy commits under, derived from its replay scope
 * (CAN-7497). A resend whose receipt was lost finds the definition at that id
 * and is answered with it only when it is what this request writes.
 */
export interface PipelineDefinitionCreateReplay extends PipelineDefinitionOwnerReplay {
  readonly createId: string;
  /**
   * The caller chose the id, so a definition already there is never taken
   * for this request's own earlier commit: the writer refuses the taken id,
   * and only the request's receipt answers a resend.
   */
  readonly callerChosen?: true;
}

/**
 * What a keyed write tells its owner (CAN-7507): the sender-bound key under
 * which the app registered the write's owner before sending it.
 */
export interface PipelineDefinitionOwnerReplay {
  readonly ownerKey?: string;
}

function isCreateReplay(
  replay: PipelineDefinitionOwnerReplay | undefined,
): replay is PipelineDefinitionCreateReplay {
  return replay !== undefined && 'createId' in replay;
}

/**
 * Who sent a write, as far as its owner goes (CAN-7524). The CLI commits with
 * no owner subscribed, as it does in process, and the owner's next reconcile
 * applies its effects (option B). Any other caller is refused when no owner
 * answers, and the owner must hold what it registered for the write.
 */
export interface PipelineDefinitionWriteCaller {
  readonly ownerOptional?: boolean;
  /** The client instance that sent the write, which the owner may own. */
  readonly clientInstanceId?: string;
}

/** A copy for the writable source to create under the id core assigned. */
export interface PipelineDefinitionCopy extends Omit<
  PipelineDefinitionWrite,
  'definitionId' | 'expectedRevision'
> {
  readonly definitionId: string;
  /** The definition copied, so the host can carry its provenance. */
  readonly origin: {
    readonly source: PipelineDefinitionSource;
    readonly definitionId: string;
  };
}

/**
 * The package bytes a copy of a package-installed source holds (CAN-7590):
 * the sha256 of the source's stored bytes, bound to that source.
 */
export interface PipelineDefinitionPin {
  readonly definitionId: string;
  readonly contentHash: string;
}

export interface PipelineDefinitionWriteContext {
  readonly scope: CanopyWorkspaceScope;
  readonly signal: AbortSignal;
  /**
   * The owner's pin for a copy of a package-installed source (CAN-7590): the
   * copy holds the source's stored bytes, checked against it before they
   * commit, rather than the text it was given.
   */
  readonly pinned?: PipelineDefinitionPin;
  /**
   * The owner checked this write before the commit (CAN-7524). A writer
   * that refuses what it can't check, as for an organization's copy, leaves
   * a checked write to the owner.
   */
  readonly ownerChecked?: true;
}

/**
 * The host binding for the writable `user` source. The host stays its
 * writer and refuses a stale `expectedRevision` with `revisionConflict`, a
 * bundled id with `definitionReadOnly` and an unknown id with
 * `definitionNotFound`; core validates the document first.
 */
export interface PipelineDefinitionWritePort {
  upsert(
    write: PipelineDefinitionWrite,
    context: PipelineDefinitionWriteContext,
  ): Promise<PipelineDefinitionSourceDocument>;
  /**
   * Creates the copy under its assigned id with what the host keeps about
   * its origin, or leaves nothing behind.
   */
  copy(
    copy: PipelineDefinitionCopy,
    context: PipelineDefinitionWriteContext,
  ): Promise<PipelineDefinitionSourceDocument>;
  /**
   * The document text a committed copy of `origin` holds, when the host
   * stores other bytes than the text it was given (CAN-7497). Absent, a copy
   * holds the text it was given.
   */
  copiedText?(
    copy: Pick<PipelineDefinitionCopy, 'origin' | 'text'>,
    context: PipelineDefinitionWriteContext,
  ): Promise<string>;
  /**
   * Finishes a copy a resend found committed (CAN-7497): writes what the host
   * keeps about its origin when a crash left it unwritten, and changes nothing
   * when the copy is complete.
   */
  finishCopy?(
    copy: Pick<PipelineDefinitionCopy, 'definitionId' | 'origin'> & {
      /** The revision the resend matched; a later edit is kept. */
      readonly expectedRevision?: number;
    },
    context: PipelineDefinitionWriteContext,
  ): Promise<void>;
  /** The stored revision of a user definition; `null` when there is none. */
  revision(definitionId: string): Promise<number | null>;
  /** Returns the revision the deleted definition had. */
  delete(
    definitionId: string,
    expectedRevision: number | null,
    context: PipelineDefinitionWriteContext,
  ): Promise<number>;
  /**
   * Removes the user document no index lists only while its bytes hash to
   * `contentSha256` (CAN-7524); false when there is none. A changed or
   * listed document is refused with `revisionConflict`. Absent, an unlisted
   * delete is refused as unsupported.
   */
  removeUnlisted?(
    definitionId: string,
    contentSha256: string,
    context: PipelineDefinitionWriteContext,
  ): Promise<boolean>;
  /**
   * Records a user definition's share link, replacing the one it had. Absent,
   * the host keeps no share links and the write is refused.
   */
  setRemoteLink?(
    definitionId: string,
    remote: PipelineDefinitionRemoteLink,
    context: PipelineDefinitionWriteContext,
  ): Promise<void>;
  /** Removes the share link from every user definition linked to `remoteId`; returns how many. */
  clearRemoteLinks?(
    remoteId: string,
    context: PipelineDefinitionWriteContext,
  ): Promise<number>;
  /**
   * Every user definition's share link by id, which a resend reads to tell
   * whether its link write committed (CAN-7524). Present with the writes.
   */
  remoteLinks?(
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, PipelineDefinitionRemoteLink>>;
  /**
   * The user definitions linked to `remoteId`, so a guard can check what a
   * clear would unlink (CAN-7524).
   */
  remoteLinkedDefinitions?(
    remoteId: string,
    context: PipelineDefinitionWriteContext,
  ): Promise<readonly string[]>;
}

/**
 * A write that committed before a later step failed. Retrying its request
 * runs `resume` to finish that step instead of writing again.
 */
export class PipelineDefinitionResumableWrite extends Error {
  constructor(
    message: string,
    /** `onWrite` runs just before the enabled state is written (CAN-9910). */
    readonly resume: (
      signal: AbortSignal,
      onWrite?: () => void,
    ) => Promise<PipelineDefinition>,
    /**
     * The committed write, and the enabled state it still has to record
     * when its request set one.
     */
    readonly pending: Omit<PipelineDefinitionPendingEnablement, 'enabled'> &
      Partial<Pick<PipelineDefinitionPendingEnablement, 'enabled'>>,
    /**
     * Whether an enabled state was recorded for the definition after this
     * write's own attempt, under the definition's lock.
     */
    readonly superseded: () => boolean = (): boolean => false,
    /**
     * CAN-9910: the commit's owner effects (a package install's retirement)
     * are still owed, not only an enabled state.
     */
    readonly ownerEffects: boolean = false,
  ) {
    super(message);
    this.name = 'PipelineDefinitionResumableWrite';
  }
}

/**
 * The detail on an edit's or delete's failure that committed before its
 * owner's effects (a package install's retirement) failed (CAN-9910): a
 * definite answer for callers that explicitly opt into this marker, so they
 * report it rather than an unknown outcome, and a retry of the same request
 * finishes the effects first. Generic `isUnknownKeyedWriteOutcome` callers
 * intentionally continue to classify `unavailable` + `retry: 'never'` as
 * unknown so unupdated callers fail closed without clearing pending marks as
 * refused.
 */
export const PIPELINE_DEFINITION_OWNER_EFFECTS_FAILED = 'ownerEffectsFailed';

/**
 * A delete that committed before its owner's effects (a package install's
 * retirement) finished (CAN-9910). Retrying its request runs `resume` to
 * finish those effects before it answers `result`, never success alone.
 */
export class PipelineDefinitionResumableDelete extends Error {
  constructor(
    message: string,
    readonly resume: (
      signal: AbortSignal,
      onWrite?: () => void,
    ) => Promise<void>,
    readonly result: PipelineDefinitionDeleteResult,
  ) {
    super(message);
    this.name = 'PipelineDefinitionResumableDelete';
  }
}

/**
 * An owner effect failure after a commit, answered with its own code and
 * message, carrying the step a retry of the same request finishes.
 */
function resumableAfterCommit(
  error: unknown,
  fallback: string,
  cause: Error,
): CanopyOperationError {
  if (error instanceof CanopyOperationError)
    return new CanopyOperationError(error.payload, cause);
  const failure = pipelineDefinitionError(
    'core.pipeline.sourceUnavailable',
    fallback,
  ).payload;
  return new CanopyOperationError(
    {
      ...failure,
      details: { [PIPELINE_DEFINITION_OWNER_EFFECTS_FAILED]: true },
      retry: { kind: 'never' },
    },
    cause,
  );
}

/**
 * A write that committed on disk before post-write verification observed
 * confirmed drift. Carries the committed receipt so the replay ledger retains
 * the idempotency key and refuses resends without repeating the write.
 */
export class PipelineDefinitionCommittedDrift extends Error {
  constructor(
    message: string,
    readonly committed: Omit<PipelineDefinitionPendingEnablement, 'enabled'> &
      Partial<Pick<PipelineDefinitionPendingEnablement, 'enabled'>>,
  ) {
    super(message);
    this.name = 'PipelineDefinitionCommittedDrift';
  }
}

/** An upsert or import that committed `revision` before recording `enabled`. */
export interface PipelineDefinitionPendingEnablement {
  readonly definitionId: string;
  readonly revision: number;
  readonly enabled: boolean;
  readonly checksum?: string;
  readonly sourceDefinitionId?: string;
  readonly remoteVersion?: string;
}

/** A definition write the owner checks or applies effects for (CAN-7522). */
export interface PipelineDefinitionOwnerWrite {
  readonly op: 'upsert' | 'delete' | 'duplicate' | 'import' | 'setEnabled';
  /** The definition written; a copy's own id once it has one. */
  readonly definitionId: string | null;
  /** A copy's source. */
  readonly origin?: PipelineDefinitionCopy['origin'];
  /** The request's replay key, so its owner requests keep their ids. */
  readonly replayKey?: string;
  /** The routed write's owner key (CAN-7507), for an owner that serves it. */
  readonly ownerKey?: string;
  /**
   * The owner must hold what it registered under `ownerKey` (CAN-7524,
   * CAN-7729): an effect it holds no registration for is refused.
   */
  readonly ownerRequired?: true;
  /** The enabled state a setEnabled records with the owner. */
  readonly enabled?: boolean;
}

/**
 * A write the owner checks before the commit; an import has no check. A
 * share link's set or clear is checked too, at precheck revision 3
 * (CAN-7524), and a clear names its share instead of a definition.
 */
export type PipelineDefinitionOwnerCheck = Omit<
  PipelineDefinitionOwnerWrite,
  'op'
> & {
  readonly op:
    | Exclude<PipelineDefinitionOwnerWrite['op'], 'import' | 'setEnabled'>
    | 'remoteSet'
    | 'remoteClear';
  readonly remoteId?: string;
};

/** A copy's source as only the owner can read it (CAN-7524). */
export type PipelineDefinitionOwnerSource = Pick<
  PipelineDefinitionSourceDocument,
  'name' | 'description' | 'icon' | 'format' | 'text'
> & { readonly checksum?: string };

/**
 * What the owner's check answers: for a copy, the source it read, and the
 * pin of a package-installed source (CAN-7590).
 */
export interface PipelineDefinitionOwnerCheckAnswer {
  readonly unlistedSha256?: string;
  readonly source?: PipelineDefinitionOwnerSource;
  readonly pinned?: PipelineDefinitionPin;
}

/**
 * The owner's side of a definition write (CAN-7522), for a core that commits
 * the write for another process that keeps the desktop's own state. Every
 * effect is idempotent and keyed by the definition, so a resend or a replay
 * changes nothing.
 */
export interface PipelineDefinitionOwnerEffectsPort {
  /**
   * The owner's checks before the commit. Throws the owner's refusal as a
   * {@link PipelineDefinitionSourceError}, or an unavailable error when no
   * owner answers; nothing is committed either way.
   */
  precheck(
    write: PipelineDefinitionOwnerCheck,
    scope: CanopyWorkspaceScope,
    signal: AbortSignal,
  ): Promise<PipelineDefinitionOwnerCheckAnswer | void>;
  /**
   * Whether the owner records a routed write's owner before its commit
   * (CAN-7507): it is sent the write's owner key and an import's effects.
   * Absent or false, it gets neither, as before.
   */
  servesOwnerKeys?(): boolean;
  /**
   * Whether the owner takes an edit's or delete's owner key on its check
   * (CAN-7524), so it can tell its own install journal undo from any other
   * write. Absent or false, the check carries no key, as before.
   */
  servesKeyedPrecheck?(): boolean;
  /**
   * Whether a keyed write from this client is the owner's own (CAN-7524),
   * so its effect requires what the owner registered. Absent, every keyed
   * write is.
   */
  marksWritesFrom?(clientInstanceId: string): boolean;
  /**
   * Whether this client is one of the owner's own writers (CAN-7524): the
   * owner declared its writer clients and this is one of them. Absent, or
   * with nothing declared, no client is.
   */
  isOwnWriter?(clientInstanceId: string): boolean;
  /** The owner's effects of the write on one side of its commit. */
  effects(
    write: PipelineDefinitionOwnerWrite & { readonly definitionId: string },
    phase: 'beforeCommit' | 'afterCommit',
    signal: AbortSignal,
  ): Promise<void>;
  /**
   * One pass that leaves the owner's state as if every committed write's
   * effects had run, and removes what no stored definition needs.
   */
  reconcile(signal: AbortSignal): Promise<void>;
  /**
   * Whether the owner pins package-installed copies (CAN-7590): its check
   * answers a source's pin, and it finishes and rolls back copies. Absent or
   * false, a copy of a package-installed source can't be made whole.
   */
  servesCopyPins?(): boolean;
  /**
   * Whether the owner checks a share link's set and clear (CAN-7524,
   * precheck revision 3). Absent or false, neither is checked, so the
   * writer refuses one on an organization's copy.
   */
  servesRemoteLinkPrecheck?(): boolean;
  /**
   * Completes the owner's side of a resent copy the app sent under its owner
   * key: its package install, carried over or taken back. Answers the pin
   * the copy's record holds now, if any.
   */
  finishCopy?(
    write: PipelineDefinitionOwnerWrite & { readonly definitionId: string },
    signal: AbortSignal,
  ): Promise<{ readonly pinned?: PipelineDefinitionPin }>;
  /** Takes back what the owner recorded for a copy refused before its commit. */
  rollbackCopy?(
    write: PipelineDefinitionOwnerWrite & { readonly definitionId: string },
    signal: AbortSignal,
  ): Promise<void>;
}

/** A source failure with a stable code and a message safe for its caller. */
export class PipelineDefinitionSourceError extends Error {
  constructor(
    readonly code: PipelineDefinitionImportErrorCode,
    message: string,
    readonly sourceCause?: unknown,
    /** Carried to the operation error, such as the owner that keeps a store. */
    readonly details?: CanopyJsonValue,
  ) {
    super(message);
    this.name = 'PipelineDefinitionSourceError';
  }
}

export interface PipelineDefinitionServiceOptions {
  readonly ports: readonly PipelineDefinitionSourcePort[];
  /** Remotes only installs read, such as public shares. */
  readonly remotes?: readonly PipelineDefinitionRemoteReader[];
  /** Ids the host has disabled; every other definition is enabled. */
  readonly disabledDefinitionIds?: () => Promise<ReadonlySet<string>>;
  /** Host normalization inputs, such as the platform's default shell. */
  readonly normalizeOptions?: () => NormalizePipelineOptions;
  /** The execution targets this host serves; `null` targets always pass. */
  readonly servingTargetIds?: readonly string[];
  /** The writable `user` source; without it every write is refused. */
  readonly writer?: PipelineDefinitionWritePort;
  /** Assigns a copy's id; a random UUID by default. */
  readonly createDefinitionId?: () => string;
  /** Records a definition's enabled state; required to disable one. */
  readonly setDefinitionEnabled?: (
    definitionId: string,
    enabled: boolean,
  ) => Promise<void>;
  /**
   * The owner's checks and effects around each write (CAN-7522), when this
   * core commits writes for the process that keeps the desktop's state.
   * Absent, every write runs as it did.
   */
  readonly ownerEffects?: PipelineDefinitionOwnerEffectsPort;
  /**
   * Whether the app's package install ledger names a copy's source, read
   * only when no owner pins copies: an older owner or none (CAN-7590).
   * `unknown` when the ledger can't be read.
   */
  readonly packageInstalls?: (
    definitionId: string,
  ) => Promise<'installed' | 'none' | 'unknown'>;
}

const SOURCE_ORDER = new Map<PipelineDefinitionSource, number>(
  PIPELINE_DEFINITION_SOURCES.map((source, index) => [source, index]),
);
// Listing order: the local stores first, then a checkout's own definitions,
// then account-backed ones.
const LIST_ORDER: readonly PipelineDefinitionSource[] = [
  'bundled',
  'user',
  'project',
  'workspace',
  'curated',
  'shared',
];

const ERROR_KINDS: Record<PipelineDefinitionImportErrorCode, CanopyErrorKind> =
  {
    'core.pipeline.definitionNotFound': 'not_found',
    'core.pipeline.definitionUnreadable': 'failed_precondition',
    'core.pipeline.sourceUnavailable': 'unavailable',
    'core.pipeline.scopeInvalid': 'invalid_argument',
    'core.pipeline.contextMismatch': 'permission_denied',
    'core.pipeline.targetUnavailable': 'capability_unavailable',
    'core.pipeline.definitionInvalid': 'invalid_argument',
    'core.pipeline.definitionReadOnly': 'failed_precondition',
    'core.pipeline.revisionConflict': 'conflict',
    'core.pipeline.ownerUnavailable': 'unavailable',
    'core.pipeline.remoteNotFound': 'not_found',
    'core.pipeline.remoteVersionConflict': 'conflict',
  };

/** A typed operation error that keeps the source failure as its cause. */
export function pipelineDefinitionError(
  code: PipelineDefinitionImportErrorCode,
  message: string,
  cause?: unknown,
  details?: CanopyJsonValue,
): CanopyOperationError {
  const kind = ERROR_KINDS[code];
  return new CanopyOperationError(
    {
      kind,
      code,
      message: message.slice(0, 4_096) || 'The workflow could not be read.',
      ...(details === undefined ? {} : { details }),
      retry:
        kind === 'unavailable'
          ? { kind: 'same_request' }
          : kind === 'conflict'
            ? { kind: 'after_refresh', resource: 'core.pipeline.definition' }
            : { kind: 'never' },
    },
    cause,
  );
}

/** A routed write's typed answer, as the daemon gave it (CAN-7524). */
function routedErrorPayload(
  error: unknown,
): ReturnType<typeof CanopyErrorPayloadSchema.parse> | undefined {
  if (!(error instanceof Error) || error.name !== 'CanopyClientError')
    return undefined;
  const parsed = CanopyErrorPayloadSchema.safeParse(
    Reflect.get(error, 'payload'),
  );
  return parsed.success ? parsed.data : undefined;
}

function toOperationError(error: unknown, fallback: string): unknown {
  if (error instanceof CanopyOperationError) return error;
  const routed = routedErrorPayload(error);
  if (routed) return new CanopyOperationError(routed, error);
  if (error instanceof PipelineDefinitionSourceError)
    return pipelineDefinitionError(
      error.code,
      error.message,
      error,
      error.details,
    );
  return pipelineDefinitionError(
    'core.pipeline.sourceUnavailable',
    fallback,
    error,
  );
}

/**
 * The sources a definition id can name, in precedence order. Curated, shared
 * and project ids carry their source in their prefix; a bare id is a user
 * definition first and a bundled one second, as the local store resolves it.
 * Stored ids never carry the project prefix, so a project definition never
 * shadows a stored one in practice.
 */
export function pipelineDefinitionSourcesForId(
  definitionId: string,
): readonly PipelineDefinitionSource[] {
  if (definitionId.startsWith('curated:')) return ['curated'];
  if (isSharedPipelineLocalId(definitionId)) return ['shared'];
  if (definitionId.startsWith('project--')) return ['project'];
  return ['user', 'bundled'];
}

/** The remote an import id installs from, or `null` for a local id. */
export function pipelineDefinitionRemoteSourceForId(
  definitionId: string,
): PipelineDefinitionRemoteSource | null {
  if (definitionId.startsWith('curated:')) return 'curated';
  if (isSharedPipelineLocalId(definitionId)) return 'shared';
  if (parsePublicPipelineShareId(definitionId) !== null) return 'publicShare';
  if (parsePackagedPipelineId(definitionId) !== null) return 'package';
  return null;
}

export function pipelineDefinitionChecksum(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function isPackageManifest(
  value: unknown,
  errors: string[],
): value is PipelinePackageManifestV1 {
  const checked = validatePipelinePackageManifest(value);
  if (!checked.ok) errors.push(...checked.errors);
  return checked.ok;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseDocument(
  document: PipelineDefinitionDocument,
):
  | { pipeline: Pipeline; diagnostic?: undefined }
  | { pipeline?: undefined; diagnostic: PipelineDefinitionDiagnostic } {
  try {
    return {
      pipeline: parsePipelineText(
        typeof document === 'string' ? document : JSON.stringify(document),
      ),
    };
  } catch (error) {
    return {
      diagnostic: {
        severity: 'error',
        code: PIPELINE_DEFINITION_DIAGNOSTIC_CODES.parseFailed,
        message: errorMessage(error).slice(0, 8_192),
      },
    };
  }
}

interface Validation {
  readonly pipeline: Pipeline | null;
  readonly normalized: Record<string, unknown> | null;
  readonly diagnostics: PipelineDefinitionDiagnostic[];
}

function jsonRecord(value: unknown): Record<string, unknown> {
  const parsed: unknown = JSON.parse(JSON.stringify(value));
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? { ...parsed }
    : {};
}

/** The text an upsert stores for `document`, which validated as `pipeline`. */
function storedText(
  document: PipelineDefinitionDocument,
  pipeline: Pipeline,
): string {
  return typeof document === 'string'
    ? document
    : serializePipelineDocument(pipeline);
}

function validate(
  document: PipelineDefinitionDocument,
  options: NormalizePipelineOptions,
): Validation {
  const parsed = parseDocument(document);
  if (!parsed.pipeline)
    return {
      pipeline: null,
      normalized: null,
      diagnostics: [parsed.diagnostic],
    };
  try {
    return {
      pipeline: parsed.pipeline,
      normalized: jsonRecord(normalizePipeline(parsed.pipeline, options)),
      diagnostics: [],
    };
  } catch (error) {
    return {
      pipeline: parsed.pipeline,
      normalized: null,
      diagnostics: [
        {
          severity: 'error',
          code: PIPELINE_DEFINITION_DIAGNOSTIC_CODES.definitionInvalid,
          message: errorMessage(error).slice(0, 8_192),
        },
      ],
    };
  }
}

function executionScopesOf(
  normalized: Record<string, unknown> | null,
): PipelineDefinitionSummary['executionScopes'] {
  const scope = normalized?.scope;
  if (!Array.isArray(scope)) return ['directory'];
  return scope.filter(
    (value): value is PipelineDefinitionSummary['executionScopes'][number] =>
      value === 'global' || value === 'directory' || value === 'worktree',
  );
}

/** Trigger types a summary can carry; an invalid stored `on:` is diagnosed, not listed. */
function knownTriggerTypes(
  types: readonly string[],
): PipelineDefinitionSummary['triggerTypes'] {
  return types.filter(
    (type): type is PipelineDefinitionSummary['triggerTypes'][number] =>
      PIPELINE_DEFINITION_TRIGGER_TYPES.some((known) => known === type),
  );
}

function hasProjectScope(scope: CanopyWorkspaceScope): boolean {
  return scope.workspaceId !== undefined && scope.worktreeId !== undefined;
}

function decodeCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  if (!/^(0|[1-9][0-9]{0,8})$/.test(cursor))
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'The list cursor is invalid.',
      retry: { kind: 'never' },
    });
  return Number(cursor);
}

/** Every word of the query appears in the id, name or description. */
function matchesQuery(
  summary: PipelineDefinitionSummary,
  query: string | undefined,
): boolean {
  const words = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [summary.definitionId, summary.name, summary.description]
    .join(' ')
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/** A user definition's stored incarnation (CAN-9910). */
export interface PipelineDefinitionIncarnation {
  readonly revision: number;
  readonly checksum: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

/** Whether two incarnations are the same stored workflow (CAN-9910). */
export function samePipelineDefinitionIncarnation(
  left: PipelineDefinitionIncarnation,
  right: PipelineDefinitionIncarnation,
): boolean {
  return (
    left.revision === right.revision &&
    left.checksum === right.checksum &&
    left.name === right.name &&
    left.description === right.description &&
    left.icon === right.icon &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt
  );
}

export interface PipelineDefinitionService {
  list(
    params: PipelineDefinitionListParams,
    signal: AbortSignal,
  ): Promise<PipelineDefinitionListResult>;
  get(
    definitionId: string,
    scope: CanopyWorkspaceScope,
    signal: AbortSignal,
    owner?: string,
  ): Promise<PipelineDefinition>;
  validate(
    document: PipelineDefinitionDocument,
    targetId: string | null,
  ): PipelineDefinitionValidateResult;
  upsert(
    params: Omit<PipelineDefinitionUpsertParams, '_meta'>,
    signal: AbortSignal,
    /**
     * A create's id and owner key; an edit's owner key alone, under which
     * an agent edit's author is registered.
     */
    replay?: PipelineDefinitionCreateReplay | PipelineDefinitionOwnerReplay,
    caller?: PipelineDefinitionWriteCaller,
  ): Promise<PipelineDefinition>;
  delete(
    params: Omit<PipelineDefinitionDeleteParams, '_meta'>,
    signal: AbortSignal,
    caller?: PipelineDefinitionWriteCaller,
    /** The sender-bound key the owner registered the delete under (CAN-7524). */
    replay?: PipelineDefinitionOwnerReplay,
    /**
     * CAN-9910: the incarnation a keyed delete recorded. Checked under the
     * definition's lock just before the commit, so a workflow recreated at the
     * same revision since is refused with `revisionConflict`, never deleted.
     */
    expectedIncarnation?: PipelineDefinitionIncarnation,
  ): Promise<PipelineDefinitionDeleteResult>;
  duplicate(
    params: Omit<PipelineDefinitionDuplicateParams, '_meta'>,
    signal: AbortSignal,
    replay?: PipelineDefinitionCreateReplay,
    caller?: PipelineDefinitionWriteCaller,
  ): Promise<PipelineDefinitionDuplicateResult>;
  setEnabled(
    params: Omit<PipelineDefinitionSetEnabledParams, '_meta'>,
    signal?: AbortSignal,
    replay?: PipelineDefinitionOwnerReplay,
  ): Promise<PipelineDefinitionSetEnabledResult>;
  setRemoteLink(
    params: Omit<PipelineDefinitionRemoteSetParams, '_meta'>,
    signal: AbortSignal,
    caller?: PipelineDefinitionWriteCaller,
  ): Promise<PipelineDefinition>;
  clearRemoteLinks(
    params: Omit<PipelineDefinitionRemoteClearParams, '_meta'>,
    signal: AbortSignal,
    caller?: PipelineDefinitionWriteCaller,
  ): Promise<PipelineDefinitionRemoteClearResult>;
  import(
    params: Omit<PipelineDefinitionImportParams, '_meta'>,
    signal: AbortSignal,
    replay?: PipelineDefinitionOwnerReplay,
    caller?: PipelineDefinitionWriteCaller,
  ): Promise<PipelineDefinitionImportResult>;
  /**
   * Records the enabled state an upsert committed without, unless a later
   * write has raised the definition's revision since. `replay` carries the
   * resent write's owner key, which the owner's effect is sent under.
   * `onWrite` runs just before the enabled state is written, never when it
   * already matches or a later write moved the definition (CAN-9910).
   */
  resumeEnablement(
    pending: PipelineDefinitionPendingEnablement,
    replay?: PipelineDefinitionOwnerReplay,
    signal?: AbortSignal,
    scope?: CanopyWorkspaceScope,
    onWrite?: () => void,
  ): Promise<void>;
  /**
   * Asks the owner for one reconcile pass (CAN-7522); does nothing without
   * owner effects. An owner that doesn't answer leaves it to the next pass.
   */
  reconcileOwnerEffects(signal: AbortSignal): Promise<void>;
  /**
   * Whether this service is configured with an owner-effects port, so a
   * committed edit or delete without a settled receipt cannot be confirmed
   * across a restart from store state alone (CAN-9910).
   */
  readonly hasOwnerEffects?: boolean;
  /**
   * A user definition's stored revision, `null` when there is none: what a
   * keyed write records before it runs, and a resend reads (CAN-7524).
   */
  storedRevision(definitionId: string): Promise<number | null>;
  /**
   * A user definition's stored incarnation without reading preferences, so a
   * delete intent can detect a same-revision recreation across a restart
   * (CAN-9910).
   */
  storedIncarnation?(
    definitionId: string,
    signal: AbortSignal,
  ): Promise<PipelineDefinitionIncarnation | null>;
  /** Every user definition's share link by id, for a keyed link write's record. */
  remoteLinks(
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, PipelineDefinitionRemoteLink>>;
  /** The text an upsert of `document` stores; `undefined` when it is invalid. */
  upsertText(
    document: PipelineDefinitionUpsertParams['document'],
  ): string | undefined;
}

export function createPipelineDefinitionService(
  options: PipelineDefinitionServiceOptions,
): PipelineDefinitionService {
  const portFor = (
    source: PipelineDefinitionSource,
  ): PipelineDefinitionSourcePort | undefined =>
    options.ports.find((port) => port.sources.includes(source));
  const normalizeOptions = (): NormalizePipelineOptions =>
    options.normalizeOptions?.() ?? {};
  const disabledIds = async (): Promise<ReadonlySet<string>> =>
    (await options.disabledDefinitionIds?.()) ?? new Set();

  const summarize = (
    entry: PipelineDefinitionSourceEntry,
    scope: CanopyWorkspaceScope,
    disabled: ReadonlySet<string>,
    derived: {
      checksum?: string;
      triggerTypes?: PipelineDefinitionSummary['triggerTypes'];
      executionScopes?: PipelineDefinitionSummary['executionScopes'];
      format?: PipelineDefinitionFormat;
    } = {},
  ): PipelineDefinitionSummary => ({
    definitionId: entry.definitionId,
    scope: entry.source === 'project' ? scope : {},
    source: entry.source,
    owner: entry.owner,
    name: entry.name,
    description: entry.description,
    icon: entry.icon,
    enabled: !disabled.has(entry.definitionId),
    readonly: entry.readonly,
    format: derived.format ?? 'yaml',
    revision: entry.revision,
    checksum: derived.checksum ?? entry.checksum ?? null,
    triggerTypes: [
      ...knownTriggerTypes(
        entry.triggerTypes ?? derived.triggerTypes ?? ['dispatch'],
      ),
    ],
    executionScopes: [
      ...(entry.executionScopes ?? derived.executionScopes ?? ['directory']),
    ],
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  });

  const read = async (
    definitionId: string,
    scope: CanopyWorkspaceScope,
    signal: AbortSignal,
    owner: string | undefined,
  ): Promise<PipelineDefinitionSourceDocument> => {
    for (const source of pipelineDefinitionSourcesForId(definitionId)) {
      const port = portFor(source);
      if (!port) continue;
      if (source === 'project' && !hasProjectScope(scope))
        throw pipelineDefinitionError(
          'core.pipeline.scopeInvalid',
          'A project workflow needs a workspace and worktree scope.',
        );
      let document: PipelineDefinitionSourceDocument | null;
      try {
        document = await port.read(source, definitionId, {
          scope,
          signal,
          sources: [source],
          ...(owner === undefined ? {} : { owner }),
        });
      } catch (error) {
        throw toOperationError(error, 'The workflow could not be read.');
      }
      if (document) return document;
    }
    throw pipelineDefinitionError(
      'core.pipeline.definitionNotFound',
      `Workflow not found: ${definitionId}`,
    );
  };

  // A keyed create's id that already holds a definition (CAN-7497): this
  // request's own earlier commit when the stored definition is exactly what
  // it writes, with no owner, as a create leaves it; any other definition
  // is refused rather than answered. `partialTexts` are documents this same
  // request can have committed instead, as a copy does before the host puts
  // other bytes in place, or with the source's own bytes (CAN-7590).
  const replayedCreate = async (
    writer: PipelineDefinitionWritePort,
    replay: PipelineDefinitionCreateReplay | undefined,
    expected: Pick<
      PipelineDefinitionWrite,
      'name' | 'description' | 'icon' | 'text'
    >,
    signal: AbortSignal,
    partialTexts: readonly string[] = [],
  ): Promise<PipelineDefinitionSourceDocument | undefined> => {
    if (replay === undefined) return undefined;
    let revision: number | null;
    try {
      revision = await writer.revision(replay.createId);
    } catch (error) {
      throw toOperationError(error, 'The workflow could not be read.');
    }
    if (revision === null) return undefined;
    const stored = await read(replay.createId, {}, signal, undefined);
    if (
      stored.source === 'user' &&
      stored.owner === null &&
      stored.name === expected.name &&
      stored.description === expected.description &&
      stored.icon === expected.icon &&
      (stored.text === expected.text || partialTexts.includes(stored.text))
    )
      return stored;
    throw new CanopyOperationError({
      kind: 'conflict',
      message: 'This idempotency key was already used for a different request.',
      retry: { kind: 'never' },
    });
  };

  // Checked before the owner effect, so a refused create raises none.
  const refuseTakenCreateId = async (
    writer: PipelineDefinitionWritePort,
    replay: PipelineDefinitionCreateReplay,
  ): Promise<void> => {
    let revision: number | null;
    try {
      revision = await writer.revision(replay.createId);
    } catch (error) {
      throw toOperationError(error, 'The workflow could not be read.');
    }
    if (revision !== null)
      throw pipelineDefinitionError(
        'core.pipeline.revisionConflict',
        `A workflow already has this id: ${replay.createId}`,
      );
  };

  const definitionFrom = async (
    document: PipelineDefinitionSourceDocument,
    scope: CanopyWorkspaceScope,
    disabled?: ReadonlySet<string>,
  ): Promise<PipelineDefinition> => {
    const validation = validate(document.text, normalizeOptions());
    const checksum =
      document.checksum ?? pipelineDefinitionChecksum(document.text);
    const summary = summarize(
      document,
      scope,
      disabled ?? (await disabledIds()),
      {
        checksum,
        format: document.format,
        triggerTypes: validation.pipeline
          ? getTriggerTypes(validation.pipeline.on)
          : undefined,
        executionScopes: validation.normalized
          ? executionScopesOf(validation.normalized)
          : undefined,
      },
    );
    return {
      ...summary,
      checksum,
      document: document.text,
      normalized: validation.normalized,
      diagnostics: validation.diagnostics,
    };
  };

  // Writes to one definition, with their enablement, run one at a time in
  // this process, so enablement lands in revision order.
  const locks = new Map<string, Promise<unknown>>();
  const withDefinitionLock = async <T>(
    definitionId: string | null,
    run: () => Promise<T>,
  ): Promise<T> => {
    if (definitionId === null) return run();
    const previous = locks.get(definitionId) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.catch((): void => undefined);
    locks.set(definitionId, settled);
    try {
      return await next;
    } finally {
      if (locks.get(definitionId) === settled) locks.delete(definitionId);
    }
  };

  // The owner's checks and effects around a commit (CAN-7522). A refusal or
  // an owner that doesn't answer refuses the write before anything commits;
  // effects after the commit for creates, copies and imports never fail the
  // write and are left to the owner's next reconcile, while edit and delete
  // after-commit failures (such as a retired-package marker that could not
  // be persisted) surface to the caller.
  const owner = options.ownerEffects;
  // No owner was asked, so nothing was raised or written (CAN-7522).
  const ownerAbsent = (error: unknown): boolean =>
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.pipeline.ownerUnavailable';
  // The effect of a write the app sent carries its mark (CAN-7729).
  const marked = <Write extends PipelineDefinitionOwnerWrite>(
    write: Write,
    caller: PipelineDefinitionWriteCaller | undefined,
  ): Write =>
    write.ownerKey !== undefined &&
    caller?.ownerOptional !== true &&
    (caller?.clientInstanceId === undefined ||
      owner?.marksWritesFrom?.(caller.clientInstanceId) !== false)
      ? { ...write, ownerRequired: true }
      : write;
  // A caller that may write with no owner commits when none is subscribed,
  // and the owner's next reconcile applies the effects (CAN-7524, option B).
  const beforeOwnerCommit = async (
    check: PipelineDefinitionOwnerCheck,
    write: PipelineDefinitionOwnerWrite & { readonly definitionId: string },
    scope: CanopyWorkspaceScope,
    signal: AbortSignal,
    caller?: PipelineDefinitionWriteCaller,
    checked?: true,
    onCheck?: (answer: PipelineDefinitionOwnerCheckAnswer | void) => void,
  ): Promise<boolean> => {
    if (!owner) return false;
    try {
      if (!checked) {
        // Awaited apart from the callback: an optional call skips its
        // arguments when there is no callback.
        const answer = await owner.precheck(
          write.ownerKey !== undefined && owner.servesKeyedPrecheck?.() === true
            ? { ...check, ownerKey: write.ownerKey }
            : check,
          scope,
          signal,
        );
        onCheck?.(answer);
      }
      await owner.effects(marked(write, caller), 'beforeCommit', signal);
      return true;
    } catch (error) {
      if (caller?.ownerOptional === true && ownerAbsent(error)) return false;
      throw toOperationError(
        error,
        'The app could not check this workflow change.',
      );
    }
  };
  const checkedBy = (
    context: PipelineDefinitionWriteContext,
    ownerChecked: boolean,
  ): PipelineDefinitionWriteContext =>
    ownerChecked ? { ...context, ownerChecked: true } : context;
  // A share link has no owner effects, only the owner's check (CAN-7524).
  // An owner below precheck revision 3 is never asked, so the
  // writer refuses a link on an organization's copy: no fallback.
  const remoteLinkChecked = async (
    check: PipelineDefinitionOwnerCheck,
    signal: AbortSignal,
    caller: PipelineDefinitionWriteCaller | undefined,
  ): Promise<boolean> => {
    if (owner?.servesRemoteLinkPrecheck?.() !== true) return false;
    try {
      await owner.precheck(check, {}, signal);
      return true;
    } catch (error) {
      if (caller?.ownerOptional === true && ownerAbsent(error)) return false;
      throw toOperationError(error, 'The app could not check this share link.');
    }
  };
  // A routed create or import has no check: the owner records its owner
  // before the commit (CAN-7507), and a write it can't record is refused.
  const ownerKeyed = (): boolean => owner?.servesOwnerKeys?.() === true;
  const ownerCopySource = async (
    definitionId: string,
    scope: CanopyWorkspaceScope,
    signal: AbortSignal,
  ): Promise<PipelineDefinitionSourceDocument> => {
    const [source = 'user'] = pipelineDefinitionSourcesForId(definitionId);
    let answer: PipelineDefinitionOwnerCheckAnswer | void;
    try {
      answer = await owner?.precheck(
        {
          op: 'duplicate',
          definitionId: null,
          origin: { source, definitionId },
        },
        scope,
        signal,
      );
    } catch (error) {
      throw toOperationError(
        error,
        'The app could not check this workflow change.',
      );
    }
    const read = answer ? answer.source : undefined;
    if (!read)
      throw pipelineDefinitionError(
        'core.pipeline.sourceUnavailable',
        `The app did not read the workflow to copy: ${definitionId}`,
      );
    return {
      source,
      definitionId,
      name: read.name,
      description: read.description,
      icon: read.icon,
      readonly: true,
      revision: 1,
      owner: null,
      createdAt: null,
      updatedAt: null,
      format: read.format,
      text: read.text,
      ...(read.checksum !== undefined && { checksum: read.checksum }),
    };
  };
  const beforeOwnerRecord = async (
    write: PipelineDefinitionOwnerWrite & { readonly definitionId: string },
    signal: AbortSignal,
    caller?: PipelineDefinitionWriteCaller,
  ): Promise<void> => {
    if (!owner || !ownerKeyed()) return;
    try {
      await owner.effects(marked(write, caller), 'beforeCommit', signal);
    } catch (error) {
      if (caller?.ownerOptional === true && ownerAbsent(error)) return;
      throw toOperationError(
        error,
        'The app could not record this workflow change.',
      );
    }
  };
  const afterOwnerCommit = async (
    write: PipelineDefinitionOwnerWrite & { readonly definitionId: string },
    signal: AbortSignal,
    report?: {
      readonly caller?: PipelineDefinitionWriteCaller;
      readonly fallback: string;
    },
  ): Promise<void> => {
    try {
      await owner?.effects(write, 'afterCommit', signal);
    } catch (error) {
      if (!report) return;
      const normalized = toOperationError(error, report.fallback);
      if (report.caller?.ownerOptional === true && ownerAbsent(normalized))
        return;
      // The store write already committed; never emit a not-applied code
      // (`ownerUnavailable`) or a same-key retry that would resolve the
      // intent as committed without rerunning the failed after-commit effect.
      const mapped = ownerAbsent(normalized)
        ? pipelineDefinitionError(
            'core.pipeline.sourceUnavailable',
            report.fallback,
            error,
          )
        : normalized;
      if (mapped instanceof CanopyOperationError)
        throw new CanopyOperationError(
          {
            ...mapped.payload,
            // A definite answer: the write committed and these effects
            // failed (CAN-9910), never an unknown outcome.
            details: {
              ...(typeof mapped.payload.details === 'object' &&
              mapped.payload.details !== null &&
              !Array.isArray(mapped.payload.details)
                ? mapped.payload.details
                : {}),
              [PIPELINE_DEFINITION_OWNER_EFFECTS_FAILED]: true,
            },
            retry: { kind: 'never' },
          },
          mapped.runtimeCause,
        );
      throw mapped;
    }
  };
  // A reconcile never runs while a write's effects are in flight: it would
  // take a copy's receipts, applied before its commit, for orphans. Writes
  // that arrive while one waits or runs queue behind it.
  let ownerWrites = 0;
  let reconciling: Promise<void> | null = null;
  const writesDone: (() => void)[] = [];
  const ownerWrite = async <T>(run: () => Promise<T>): Promise<T> => {
    if (!owner) return run();
    while (reconciling) await reconciling;
    ownerWrites += 1;
    try {
      return await run();
    } finally {
      ownerWrites -= 1;
      if (ownerWrites === 0) for (const done of writesDone.splice(0)) done();
    }
  };
  /** A write's definition lock, inside the owner's write gate. */
  const withWriteLock = <T>(
    definitionId: string | null,
    run: () => Promise<T>,
  ): Promise<T> => ownerWrite(() => withDefinitionLock(definitionId, run));
  const reconcileOwner = (signal: AbortSignal): Promise<void> => {
    if (!owner) return Promise.resolve();
    reconciling ??= (async (): Promise<void> => {
      if (ownerWrites > 0)
        await new Promise<void>((done) => writesDone.push(done));
      try {
        await owner.reconcile(signal);
      } catch {
        // An owner that doesn't answer reconciles when it next attaches.
      }
    })().finally(() => {
      reconciling = null;
    });
    return reconciling;
  };

  // Only the user store is writable: curated, shared and project ids name
  // read-only sources whatever their content.
  const assertUserWritable = (definitionId: string | null): void => {
    if (
      definitionId !== null &&
      !pipelineDefinitionSourcesForId(definitionId).includes('user')
    )
      throw pipelineDefinitionError(
        'core.pipeline.definitionReadOnly',
        `This workflow is read-only: ${definitionId}`,
      );
  };
  const writerFor = (
    definitionId: string | null,
  ): PipelineDefinitionWritePort => {
    assertUserWritable(definitionId);
    if (!options.writer)
      throw pipelineDefinitionError(
        'core.pipeline.sourceUnavailable',
        'This host cannot save workflows.',
      );
    return options.writer;
  };

  // The owner confirms the precise hash under a main-only registration.
  // Its check runs inside the same lock as the removal, including on startup.
  const removeUnlisted = async (
    definitionId: string,
    expectedRevision: number | null,
    contentSha256: string,
    ownerKey: string | undefined,
    signal: AbortSignal,
    caller: PipelineDefinitionWriteCaller | undefined,
  ): Promise<PipelineDefinitionDeleteResult> => {
    if (expectedRevision !== null)
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'An unlisted delete takes no expected revision.',
        retry: { kind: 'never' },
      });
    const denied = (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Only the app may remove a workflow no index lists.',
        retry: { kind: 'never' },
      });
    const writer = writerFor(definitionId);
    const port = writer.removeUnlisted?.bind(writer);
    if (!port)
      throw pipelineDefinitionError(
        'core.pipeline.targetUnavailable',
        'This host cannot remove an unlisted workflow.',
      );
    if (
      !owner ||
      !ownerKey ||
      !caller?.clientInstanceId ||
      !owner.isOwnWriter?.(caller.clientInstanceId) ||
      !owner.servesKeyedPrecheck?.()
    )
      throw denied();
    const remove = async (): Promise<PipelineDefinitionDeleteResult> => {
      let removed: boolean;
      try {
        const check = await owner.precheck(
          { op: 'delete', definitionId, ownerKey },
          {},
          signal,
        );
        if (check?.unlistedSha256 !== contentSha256) throw denied();
        signal.throwIfAborted();
        removed = await port(definitionId, contentSha256, {
          scope: {},
          signal,
          ownerChecked: true,
        });
      } catch (error) {
        throw toOperationError(error, 'The workflow could not be removed.');
      }
      return {
        definitionId,
        deleted: true,
        revision: 0,
        unlistedRemoval: { removed },
      };
    };
    return withWriteLock(definitionId, remove);
  };

  // A remote revision the owner read and sent with its import (CAN-7524).
  // Core validates it as one it read, and stores it in the user store
  // itself: a create under the id core chose, or a replacement of the copy
  // the owner named.
  const preparedRemote = (
    prepared: PipelineDefinitionImportPrepared,
    writer: PipelineDefinitionWritePort,
  ): PipelineDefinitionRemote => ({
    document: prepared.document,
    remoteVersion: prepared.remoteVersion,
    installTarget: () => Promise.resolve(prepared.installTarget),
    packageManifest: () => {
      const manifest: unknown = prepared.packageManifest;
      if (manifest === undefined) return Promise.resolve(undefined);
      const errors: string[] = [];
      if (isPackageManifest(manifest, errors)) return Promise.resolve(manifest);
      return Promise.reject(
        pipelineDefinitionError(
          'core.pipeline.definitionInvalid',
          `The workflow package is invalid: ${errors.join('; ')}`,
        ),
      );
    },
    install: async (write, context) => {
      const target = write.replaces ? write.definitionId : null;
      if (
        target !== null &&
        (prepared.expectedRevision === undefined ||
          (await writer.revision(target)) !== prepared.expectedRevision)
      )
        throw pipelineDefinitionError(
          'core.pipeline.revisionConflict',
          'The workflow changed during installation.',
        );
      return writer.upsert(
        {
          definitionId: target,
          expectedRevision:
            target === null ? null : (prepared.expectedRevision ?? null),
          name: write.name,
          description: write.description,
          icon: write.icon,
          text: write.text,
          pipeline: write.pipeline,
          ...(target === null && { createId: write.definitionId }),
          ...(prepared.curatedOrigin && {
            curatedOrigin: prepared.curatedOrigin,
          }),
        },
        context,
      );
    },
  });

  // Each enabled state recorded on its own, which supersedes any write
  // still waiting to record one.
  const enablementGenerations = new Map<string, number>();
  const enablementGeneration = (definitionId: string): number =>
    enablementGenerations.get(definitionId) ?? 0;

  // Where the owner keeps the enabled state, as the app's own preference,
  // the owner records it, under the write's owner key; with no owner to ask
  // the host can't change it (CAN-7524).
  const enablementWriter = (
    ownerKey: string | undefined,
    signal: AbortSignal | undefined,
  ): ((definitionId: string, enabled: boolean) => Promise<void>) | undefined =>
    options.setDefinitionEnabled ??
    (owner &&
      (async (definitionId: string, enabled: boolean): Promise<void> => {
        await owner.effects(
          {
            op: 'setEnabled',
            definitionId,
            enabled,
            ...(ownerKey !== undefined && { ownerKey }),
          },
          'beforeCommit',
          signal ?? new AbortController().signal,
        );
      }));

  // A later write or external content edit owns the enabled state once the
  // revision or checksum no longer matches the committed receipt. Transient
  // read/context errors propagate so callers route them through the
  // resumable-write path instead of silently skipping enablement.
  // CAN-9910: a user definition's stored incarnation, read without
  // preferences.
  const incarnationOf = async (
    definitionId: string,
    signal: AbortSignal,
  ): Promise<PipelineDefinitionIncarnation | null> => {
    const writer = writerFor(definitionId);
    let currentRevision: number | null;
    try {
      currentRevision = await writer.revision(definitionId);
    } catch (error) {
      throw toOperationError(error, 'The workflow could not be read.');
    }
    if (currentRevision === null) return null;
    const userPort = portFor('user');
    if (!userPort) return null;
    let document: PipelineDefinitionSourceDocument | null;
    try {
      document = await userPort.read('user', definitionId, {
        scope: {},
        signal,
        sources: ['user'],
      });
    } catch (error) {
      throw toOperationError(error, 'The workflow could not be read.');
    }
    if (!document) return null;
    return {
      revision: document.revision,
      checksum: document.checksum ?? pipelineDefinitionChecksum(document.text),
      name: document.name,
      description: document.description,
      icon: document.icon,
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
    };
  };

  const isCommittedDocumentCurrent = async (
    writer: PipelineDefinitionWritePort,
    definitionId: string,
    revision: number,
    checksum: string,
    scope: CanopyWorkspaceScope,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if ((await writer.revision(definitionId)) !== revision) return false;
    let current: PipelineDefinitionSourceDocument;
    try {
      current = await read(definitionId, scope, signal, undefined);
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === 'core.pipeline.definitionNotFound'
      )
        return false;
      throw error;
    }
    return (
      current.revision === revision &&
      (current.checksum ?? pipelineDefinitionChecksum(current.text)) ===
        checksum
    );
  };

  const recordCommittedEnablement = async (
    writer: PipelineDefinitionWritePort,
    pending: PipelineDefinitionPendingEnablement,
    ownerKey: string | undefined,
    signal?: AbortSignal,
    scope: CanopyWorkspaceScope = {},
    onWrite?: () => void,
  ): Promise<'applied' | 'drifted'> => {
    const setEnabled = enablementWriter(ownerKey, signal);
    if (!setEnabled) return 'applied';
    if ((await writer.revision(pending.definitionId)) !== pending.revision)
      return 'drifted';
    if (pending.checksum !== undefined) {
      let current: PipelineDefinitionSourceDocument;
      try {
        current = await read(
          pending.definitionId,
          scope,
          signal ?? new AbortController().signal,
          undefined,
        );
      } catch (error) {
        if (
          error instanceof CanopyOperationError &&
          error.payload.code === 'core.pipeline.definitionNotFound'
        )
          return 'drifted';
        throw error;
      }
      if (
        current.revision !== pending.revision ||
        (current.checksum ?? pipelineDefinitionChecksum(current.text)) !==
          pending.checksum
      )
        return 'drifted';
    }
    if (
      // A host that keeps no disabled list can't tell
      // whether the state already matches, so it always records it.
      options.disabledDefinitionIds === undefined ||
      (await disabledIds()).has(pending.definitionId) === pending.enabled
    ) {
      onWrite?.();
      await setEnabled(pending.definitionId, pending.enabled);
    }
    return 'applied';
  };

  return {
    async list(params, signal): Promise<PipelineDefinitionListResult> {
      const scope = params.scope ?? {};
      const requested = new Set(params.sources ?? PIPELINE_DEFINITION_SOURCES);
      const offset = decodeCursor(params.cursor);
      const limit = params.limit ?? PIPELINE_DEFINITION_LIST_DEFAULT_LIMIT;
      const ports = options.ports.filter((port) =>
        port.sources.some(
          (source) =>
            requested.has(source) &&
            (source !== 'project' || hasProjectScope(scope)),
        ),
      );
      const unavailable = new Set<PipelineDefinitionSource>();
      const listed = await Promise.all(
        ports.map(async (port) => {
          try {
            return await port.list({
              scope,
              signal,
              sources: port.sources.filter((source) => requested.has(source)),
              ...(params.query?.trim() ? { query: params.query } : {}),
              ...(params.projectDiscovery
                ? { projectDiscovery: params.projectDiscovery }
                : {}),
            });
          } catch (error) {
            if (!port.optional)
              throw toOperationError(
                error,
                'The workflows could not be listed.',
              );
            for (const source of port.sources)
              if (requested.has(source)) unavailable.add(source);
            return [];
          }
        }),
      );
      const disabled = await disabledIds();
      const rank = (source: PipelineDefinitionSource): number =>
        LIST_ORDER.indexOf(source);
      const rows = listed
        .flatMap((entries, portIndex) =>
          entries.map((entry, index) => ({ entry, portIndex, index })),
        )
        .filter(({ entry }) => requested.has(entry.source))
        .sort(
          (left, right) =>
            rank(left.entry.source) - rank(right.entry.source) ||
            left.portIndex - right.portIndex ||
            left.index - right.index,
        )
        .map(({ entry }) => summarize(entry, scope, disabled))
        .filter(
          (summary) =>
            (params.enabled === undefined ||
              summary.enabled === params.enabled) &&
            matchesQuery(summary, params.query),
        );
      const page = rows.slice(offset, offset + limit);
      return {
        items: page,
        nextCursor:
          offset + limit < rows.length ? String(offset + limit) : null,
        unavailableSources: Array.from(unavailable).sort(
          (left, right) =>
            (SOURCE_ORDER.get(left) ?? 0) - (SOURCE_ORDER.get(right) ?? 0),
        ),
      };
    },

    validate(document, targetId): PipelineDefinitionValidateResult {
      if (
        targetId !== null &&
        !(options.servingTargetIds ?? []).includes(targetId)
      )
        throw pipelineDefinitionError(
          'core.pipeline.targetUnavailable',
          'This host does not serve the selected execution target.',
        );
      const validation = validate(document, normalizeOptions());
      return {
        valid: validation.diagnostics.length === 0,
        normalized: validation.normalized,
        diagnostics: validation.diagnostics,
      };
    },

    async get(definitionId, scope, signal, owner): Promise<PipelineDefinition> {
      return definitionFrom(
        await read(definitionId, scope, signal, owner),
        scope,
      );
    },

    async upsert(params, signal, replay, caller): Promise<PipelineDefinition> {
      const writer = writerFor(params.definitionId);
      if (
        params.enabled !== undefined &&
        !enablementWriter(replay?.ownerKey, signal)
      )
        throw pipelineDefinitionError(
          'core.pipeline.sourceUnavailable',
          'This host cannot change whether a workflow is enabled.',
        );
      const validation = validate(params.document, normalizeOptions());
      const diagnostic = validation.diagnostics[0];
      if (!validation.pipeline || diagnostic)
        throw pipelineDefinitionError(
          'core.pipeline.definitionInvalid',
          diagnostic?.message ?? 'The workflow is invalid.',
        );
      const pipeline = validation.pipeline;
      // The stored text is what `get` returns, so it must fit a result.
      const text = storedText(params.document, pipeline);
      if (text.length > PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH)
        throw pipelineDefinitionError(
          'core.pipeline.definitionInvalid',
          'The workflow document is larger than 1 MiB.',
        );
      const context = { scope: params.scope, signal };
      const create =
        params.definitionId === null && isCreateReplay(replay)
          ? replay
          : undefined;
      const lockId = params.definitionId ?? create?.createId ?? null;
      return withWriteLock(lockId, async () => {
        const fields = {
          name: params.name,
          description: params.description ?? '',
          icon: params.icon ?? '',
          text,
        };
        if (create?.callerChosen) await refuseTakenCreateId(writer, create);
        const replayed = create?.callerChosen
          ? undefined
          : await replayedCreate(writer, create, fields, signal);
        // A replayed create answers the enabled state the definition has now:
        // any later setEnabled is the user's, so the request's is not reapplied.
        const enabled = replayed ? undefined : params.enabled;
        // Read under the definition lock, before any mutation. An explicit
        // change needs a fresh snapshot after the owner records it.
        const disabled = await disabledIds();
        // An edit is checked by the owner first; a create needs no check,
        // and a routed one has its owner recorded before the commit.
        let ownerChecked = false;
        if (params.definitionId !== null) {
          const edit = {
            op: 'upsert',
            definitionId: params.definitionId,
          } as const;
          ownerChecked = await beforeOwnerCommit(
            edit,
            replay?.ownerKey !== undefined && ownerKeyed()
              ? { ...edit, ownerKey: replay.ownerKey }
              : edit,
            params.scope,
            signal,
            caller,
          );
        } else if (create?.ownerKey !== undefined && !replayed)
          await beforeOwnerRecord(
            {
              op: 'upsert',
              definitionId: create.createId,
              replayKey: create.createId,
              ownerKey: create.ownerKey,
            },
            signal,
            caller,
          );
        let written: PipelineDefinitionSourceDocument;
        try {
          written =
            replayed ??
            (await writer.upsert(
              {
                definitionId: params.definitionId,
                expectedRevision: params.expectedRevision,
                ...fields,
                pipeline,
                ...(create && { createId: create.createId }),
              },
              checkedBy(context, ownerChecked),
            ));
        } catch (error) {
          throw toOperationError(error, 'The workflow could not be saved.');
        }
        const ownerEffects = (
          effectsSignal: AbortSignal,
          requireOwner = false,
        ): Promise<void> =>
          afterOwnerCommit(
            {
              op: 'upsert',
              definitionId: written.definitionId,
              ...(params.definitionId !== null &&
                replay?.ownerKey &&
                ownerKeyed() && { ownerKey: replay.ownerKey }),
              ...(create && { replayKey: create.createId }),
            },
            effectsSignal,
            params.definitionId !== null
              ? {
                  ...(requireOwner ? {} : { caller }),
                  fallback: 'The workflow could not be saved.',
                }
              : undefined,
          );
        const writtenChecksum =
          written.checksum ?? pipelineDefinitionChecksum(written.text);
        const finish = async (
          attemptSignal: AbortSignal,
          onWrite?: () => void,
          refreshDisabled = false,
        ): Promise<PipelineDefinition> => {
          if (enabled !== undefined) {
            const outcome = await recordCommittedEnablement(
              writer,
              {
                definitionId: written.definitionId,
                revision: written.revision,
                enabled,
                checksum: writtenChecksum,
              },
              replay?.ownerKey,
              attemptSignal,
              params.scope,
              onWrite,
            );
            if (outcome === 'drifted') {
              const message = `Workflow changed since this write: ${written.definitionId}`;
              throw pipelineDefinitionError(
                'core.pipeline.revisionConflict',
                message,
                new PipelineDefinitionCommittedDrift(message, {
                  definitionId: written.definitionId,
                  revision: written.revision,
                  checksum: writtenChecksum,
                  enabled,
                }),
              );
            }
          } else if (refreshDisabled) {
            attemptSignal.throwIfAborted();
            if (
              !(await isCommittedDocumentCurrent(
                writer,
                written.definitionId,
                written.revision,
                writtenChecksum,
                params.scope,
                attemptSignal,
              ))
            ) {
              const message = `Workflow changed since this write: ${written.definitionId}`;
              throw pipelineDefinitionError(
                'core.pipeline.revisionConflict',
                message,
                new PipelineDefinitionCommittedDrift(message, {
                  definitionId: written.definitionId,
                  revision: written.revision,
                  checksum: writtenChecksum,
                }),
              );
            }
          }
          return definitionFrom(
            written,
            params.scope,
            enabled === undefined
              ? refreshDisabled
                ? await disabledIds()
                : disabled
              : undefined,
          );
        };
        let generation = enablementGeneration(written.definitionId);
        // The document is saved: every failure from here leaves a retry that
        // finishes enablement on it, unless a later enabled state, recorded
        // under this lock, superseded it.
        const attempt = async (
          attemptSignal: AbortSignal,
          onWrite?: () => void,
          refreshDisabled = false,
        ): Promise<PipelineDefinition> => {
          if (
            enabled !== undefined &&
            enablementGeneration(written.definitionId) !== generation
          ) {
            const message = `The workflow's enabled state changed since this write: ${written.definitionId}`;
            throw pipelineDefinitionError(
              'core.pipeline.revisionConflict',
              message,
              new PipelineDefinitionCommittedDrift(message, {
                definitionId: written.definitionId,
                revision: written.revision,
                checksum: writtenChecksum,
                enabled,
              }),
            );
          }
          try {
            return await finish(attemptSignal, onWrite, refreshDisabled);
          } catch (error) {
            if (
              error instanceof CanopyOperationError &&
              error.payload.code === 'core.pipeline.revisionConflict'
            )
              throw error;
            const message =
              'The workflow was saved, but its enabled state was not.';
            throw pipelineDefinitionError(
              'core.pipeline.sourceUnavailable',
              message,
              new PipelineDefinitionResumableWrite(
                message,
                (retrySignal, onWrite) =>
                  withDefinitionLock(written.definitionId, () => {
                    retrySignal.throwIfAborted();
                    return attempt(retrySignal, onWrite, true);
                  }),
                {
                  definitionId: written.definitionId,
                  revision: written.revision,
                  checksum: writtenChecksum,
                  ...(enabled === undefined ? {} : { enabled }),
                },
                () => enablementGeneration(written.definitionId) !== generation,
              ),
            );
          }
        };
        // CAN-9910: an edit's owner effects (its package install's
        // retirement) that failed after the commit are finished by a retry of
        // the same request, with any enabled state it still owes, before it
        // answers: a resend never reports the document alone as success.
        try {
          await ownerEffects(signal, ownerChecked);
        } catch (error) {
          const message =
            'The workflow was saved, but its package install was not retired.';
          throw resumableAfterCommit(
            error,
            message,
            new PipelineDefinitionResumableWrite(
              message,
              (retrySignal, onWrite) =>
                withWriteLock(written.definitionId, async () => {
                  retrySignal.throwIfAborted();
                  if (
                    !(await isCommittedDocumentCurrent(
                      writer,
                      written.definitionId,
                      written.revision,
                      writtenChecksum,
                      params.scope,
                      retrySignal,
                    ))
                  )
                    throw pipelineDefinitionError(
                      'core.pipeline.revisionConflict',
                      `Workflow changed since this write: ${written.definitionId}`,
                    );
                  onWrite?.();
                  await ownerEffects(retrySignal, true);
                  return attempt(retrySignal, onWrite, true);
                }),
              {
                definitionId: written.definitionId,
                revision: written.revision,
                checksum: writtenChecksum,
                ...(enabled === undefined ? {} : { enabled }),
              },
              () => enablementGeneration(written.definitionId) !== generation,
              true,
            ),
          );
        }
        generation = enablementGeneration(written.definitionId);
        return attempt(signal);
      });
    },

    async delete(
      params,
      signal,
      caller,
      replay,
      expectedIncarnation,
    ): Promise<PipelineDefinitionDeleteResult> {
      if (params.unlisted !== undefined)
        return removeUnlisted(
          params.definitionId,
          params.expectedRevision,
          params.unlisted.contentSha256,
          replay?.ownerKey,
          signal,
          caller,
        );
      const writer = writerFor(params.definitionId);
      const remove = async (): Promise<PipelineDefinitionDeleteResult> => {
        const write = {
          op: 'delete',
          definitionId: params.definitionId,
        } as const;
        // Keyed like an edit, so the owner ties this delete's effects to the
        // write it sent (CAN-7524).
        const ownerChecked = await beforeOwnerCommit(
          write,
          replay?.ownerKey !== undefined && ownerKeyed()
            ? { ...write, ownerKey: replay.ownerKey }
            : write,
          {},
          signal,
          caller,
        );
        if (expectedIncarnation !== undefined) {
          const current = await incarnationOf(params.definitionId, signal);
          if (
            current === null ||
            !samePipelineDefinitionIncarnation(current, expectedIncarnation)
          )
            throw pipelineDefinitionError(
              'core.pipeline.revisionConflict',
              `Workflow changed since this delete was recorded: ${params.definitionId}`,
            );
        }
        let revision: number;
        try {
          revision = await writer.delete(
            params.definitionId,
            params.expectedRevision,
            checkedBy({ scope: {}, signal }, ownerChecked),
          );
        } catch (error) {
          throw toOperationError(error, 'The workflow could not be deleted.');
        }
        const ownerEffects = (
          effectsSignal: AbortSignal,
          requireOwner = false,
        ): Promise<void> =>
          afterOwnerCommit(
            replay?.ownerKey && ownerKeyed()
              ? { ...write, ownerKey: replay.ownerKey }
              : write,
            effectsSignal,
            {
              ...(requireOwner ? {} : { caller }),
              fallback: 'The workflow could not be deleted.',
            },
          );
        const result: PipelineDefinitionDeleteResult = {
          definitionId: params.definitionId,
          deleted: true,
          revision,
        };
        // CAN-9910: as an edit's, a delete's owner effects that failed after
        // the commit are finished by a retry of the same request first.
        try {
          await ownerEffects(signal, ownerChecked);
        } catch (error) {
          const message =
            'The workflow was deleted, but its package install was not retired.';
          throw resumableAfterCommit(
            error,
            message,
            new PipelineDefinitionResumableDelete(
              message,
              (retrySignal, onWrite) =>
                withWriteLock(params.definitionId, async () => {
                  retrySignal.throwIfAborted();
                  if ((await writer.revision(params.definitionId)) !== null)
                    throw pipelineDefinitionError(
                      'core.pipeline.revisionConflict',
                      `Workflow changed since this write: ${params.definitionId}`,
                    );
                  onWrite?.();
                  await ownerEffects(retrySignal, true);
                }),
              result,
            ),
          );
        }
        return result;
      };
      // With an owner, a delete and its effects take the definition's lock,
      // as does one that checks its recorded incarnation.
      if (owner) return withWriteLock(params.definitionId, remove);
      return expectedIncarnation !== undefined
        ? withDefinitionLock(params.definitionId, remove)
        : remove();
    },

    async duplicate(
      params,
      signal,
      replay,
      caller,
    ): Promise<PipelineDefinitionDuplicateResult> {
      const writer = writerFor(null);
      // A source no port here can read, such as a curated, shared or project
      // definition on the daemon, is read once by the owner, in its check.
      const fromOwner =
        owner !== undefined &&
        !pipelineDefinitionSourcesForId(params.sourceDefinitionId).some(
          (source) => portFor(source) !== undefined,
        );
      const origin = fromOwner
        ? await ownerCopySource(params.sourceDefinitionId, params.scope, signal)
        : await read(
            params.sourceDefinitionId,
            params.scope,
            signal,
            undefined,
          );
      if (
        params.expectedChecksum !== undefined &&
        (origin.checksum ?? pipelineDefinitionChecksum(origin.text)) !==
          params.expectedChecksum
      )
        throw pipelineDefinitionError(
          'core.pipeline.revisionConflict',
          `Workflow changed since it was loaded: ${params.sourceDefinitionId}`,
        );
      const validation = validate(origin.text, normalizeOptions());
      const diagnostic = validation.diagnostics[0];
      if (!validation.pipeline || diagnostic)
        throw pipelineDefinitionError(
          'core.pipeline.definitionInvalid',
          diagnostic?.message ?? 'The workflow is invalid.',
        );
      const name = params.name ?? `${origin.name} (Copy)`;
      // A copy is the user's own: it drops a read-only source's marker, and
      // its document carries the name it is listed under.
      const pipeline: Pipeline = { ...validation.pipeline, name };
      delete pipeline.readonly;
      const text = serializePipelineDocument(pipeline);
      if (text.length > PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH)
        throw pipelineDefinitionError(
          'core.pipeline.definitionInvalid',
          'The workflow document is larger than 1 MiB.',
        );
      const definitionId =
        replay?.createId ?? (options.createDefinitionId ?? randomUUID)();
      // Read before the copy commits, so nothing after it can fail the
      // request and free its key while the copy stays stored.
      const disabled = await disabledIds();
      const fields = {
        name,
        description: origin.description,
        icon: origin.icon,
        text,
      };
      const copyOrigin = {
        source: origin.source,
        definitionId: origin.definitionId,
      };
      const context = { scope: params.scope, signal };
      // An owner that pins package-installed copies (CAN-7590) answers a
      // source's pin in its check; the copy then holds the source's bytes.
      const pinsCopies = !fromOwner && owner?.servesCopyPins?.() === true;
      const withPin = (
        pinned: PipelineDefinitionPin | undefined,
      ): PipelineDefinitionWriteContext =>
        pinned ? { ...context, pinned } : context;
      let sourcePin: PipelineDefinitionPin | undefined;
      if (replay && pinsCopies && owner)
        try {
          sourcePin = (
            await owner.precheck(
              { op: 'duplicate', definitionId: null, origin: copyOrigin },
              params.scope,
              signal,
            )
          )?.pinned;
        } catch (error) {
          throw toOperationError(
            error,
            'The app could not check this workflow change.',
          );
        }
      // A resend is answered only with exactly the bytes its copy holds.
      let copiedText = text;
      if (replay && writer.copiedText)
        try {
          copiedText = await writer.copiedText(
            { origin: copyOrigin, text },
            withPin(sourcePin),
          );
        } catch (error) {
          throw toOperationError(error, 'The workflow could not be read.');
        }
      // Under the copy's lock, as upsert takes it, so finishing a resent
      // copy never runs alongside an edit of that copy in this process.
      const written = await withWriteLock(
        definitionId,
        async (): Promise<PipelineDefinitionSourceDocument> => {
          // The copy commits the serialized text first, so a crash can leave
          // it before the host's own bytes are in place.
          let replayed = await replayedCreate(
            writer,
            replay,
            { ...fields, text: copiedText },
            signal,
            // A package-installed copy holds its source's own bytes; a source
            // whose pin is gone since leaves them its plain copy's.
            pinsCopies ? [text, origin.text] : [text],
          );
          // A matched copy can lack what a crash left unwritten after its
          // document; it is finished, then answered as it is now stored. The
          // owner finishes its side first, for a copy the app sent under its
          // key, and answers the pin its record holds now (CAN-7590).
          let copyPin: PipelineDefinitionPin | undefined;
          if (
            replayed &&
            pinsCopies &&
            owner?.finishCopy &&
            replay?.ownerKey !== undefined
          )
            try {
              copyPin = (
                await owner.finishCopy(
                  {
                    op: 'duplicate',
                    definitionId: replayed.definitionId,
                    origin: copyOrigin,
                    replayKey: replay.createId,
                    ownerKey: replay.ownerKey,
                  },
                  signal,
                )
              ).pinned;
            } catch (error) {
              throw toOperationError(
                error,
                'The workflow copy could not be finished.',
              );
            }
          if (replayed && writer.finishCopy) {
            try {
              await writer.finishCopy(
                {
                  definitionId: replayed.definitionId,
                  origin: copyOrigin,
                  expectedRevision: replayed.revision,
                },
                withPin(copyPin),
              );
            } catch (error) {
              throw toOperationError(
                error,
                'The workflow copy could not be finished.',
              );
            }
            replayed = await read(replayed.definitionId, {}, signal, undefined);
          }
          const copied = {
            op: 'duplicate',
            definitionId,
            origin: copyOrigin,
            ...(replay && { replayKey: replay.createId }),
          } as const;
          if (replayed) {
            await afterOwnerCommit(copied, signal);
            return replayed;
          }
          const keyed =
            replay?.ownerKey !== undefined && ownerKeyed()
              ? { ...copied, ownerKey: replay.ownerKey }
              : copied;
          // With no owner that pins copies, a package-installed source's copy
          // can't be made whole, so it is refused before anything is written.
          if (
            !pinsCopies &&
            !fromOwner &&
            options.packageInstalls &&
            (copyOrigin.source === 'user' || copyOrigin.source === 'bundled')
          ) {
            const presence = await options.packageInstalls(
              copyOrigin.definitionId,
            );
            if (presence !== 'none')
              throw pipelineDefinitionError(
                'core.pipeline.sourceUnavailable',
                presence === 'installed'
                  ? 'This workflow was installed from a package, so only an up-to-date desktop app can copy it. Open or update the desktop app, then copy it again.'
                  : "This workflow's install state couldn't be read, so it wasn't copied. Open the desktop app and try again.",
              );
          }
          let pinned: PipelineDefinitionPin | undefined;
          const ownerChecked = await beforeOwnerCommit(
            { ...copied, definitionId: null },
            keyed,
            params.scope,
            signal,
            caller,
            fromOwner ? true : undefined,
            (answer) => {
              pinned = answer?.pinned;
            },
          );
          let created: PipelineDefinitionSourceDocument;
          try {
            created = await writer.copy(
              {
                definitionId,
                origin: copyOrigin,
                ...fields,
                pipeline,
              },
              {
                ...checkedBy(context, ownerChecked),
                ...(pinned && { pinned }),
              },
            );
          } catch (error) {
            // What the owner recorded before the commit is taken back before
            // the refusal answers (CAN-7590). A rollback the owner can't make
            // is left to the reconcile pass below.
            if (pinsCopies && owner?.rollbackCopy)
              await owner.rollbackCopy(keyed, signal).catch(() => undefined);
            // The owner's receipts for the copy are orphans now; the pass
            // runs once this write is out of the way.
            if (owner) void reconcileOwner(new AbortController().signal);
            throw toOperationError(error, 'The workflow could not be copied.');
          }
          await afterOwnerCommit(copied, signal);
          return created;
        },
      );
      if (written.definitionId !== definitionId)
        throw pipelineDefinitionError(
          'core.pipeline.sourceUnavailable',
          'The workflow copy was saved under another id.',
        );
      return {
        definition: await definitionFrom(written, {}, disabled),
        sourceDefinitionId: origin.definitionId,
      };
    },

    async import(
      params,
      signal,
      replay,
      caller,
    ): Promise<PipelineDefinitionImportResult> {
      const named = params.definitionId ?? null;
      // A remote stores its own install, so only a prepared one needs this
      // host's writer.
      assertUserWritable(named);
      const source = pipelineDefinitionRemoteSourceForId(
        params.remoteDefinitionId,
      );
      if (source === null)
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: `Only curated, shared, public share and packaged workflows can be installed: ${params.remoteDefinitionId}`,
          retry: { kind: 'never' },
        });
      // A curated import always adds a new editable copy; no existing
      // definition is replaced by one.
      if (source === 'curated' && named !== null)
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'A curated workflow is installed as a new copy.',
          retry: { kind: 'never' },
        });
      const context = { scope: params.targetScope, signal };
      const readContext = {
        ...context,
        expectedRemoteVersion: params.expectedRemoteVersion,
      };
      let readRemote: () => Promise<PipelineDefinitionRemote | null>;
      const prepared = params.prepared;
      if (prepared !== undefined) {
        // Only a core that commits for an owner installs what the owner read
        // (CAN-7524); a host with its own readers reads the remote itself.
        if (!owner)
          throw new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'This host reads workflow remotes itself.',
            retry: { kind: 'never' },
          });
        // A curated copy keeps its catalog origin; no other copy has one.
        if ((source === 'curated') !== (prepared.curatedOrigin !== undefined))
          throw new CanopyOperationError({
            kind: 'invalid_argument',
            message:
              'Only a curated workflow install carries its curated origin.',
            retry: { kind: 'never' },
          });
        const remote = preparedRemote(prepared, writerFor(named));
        readRemote = (): Promise<PipelineDefinitionRemote | null> =>
          Promise.resolve(remote);
      } else if (source === 'publicShare' || source === 'package') {
        const reader = options.remotes?.find(
          (candidate) => candidate.source === source,
        );
        if (!reader)
          throw pipelineDefinitionError(
            'core.pipeline.sourceUnavailable',
            'This host cannot install workflows from this source.',
          );
        readRemote = (): Promise<PipelineDefinitionRemote | null> =>
          reader.remote(params.remoteDefinitionId, {
            ...readContext,
            sources: [],
          });
      } else {
        const port = portFor(source);
        if (!port?.remote)
          throw pipelineDefinitionError(
            'core.pipeline.sourceUnavailable',
            'This host cannot install workflows from this source.',
          );
        const readPortRemote = port.remote.bind(port);
        readRemote = (): Promise<PipelineDefinitionRemote | null> =>
          readPortRemote(source, params.remoteDefinitionId, {
            ...readContext,
            sources: [source],
          });
      }
      let remote: PipelineDefinitionRemote | null;
      try {
        remote = await readRemote();
      } catch (error) {
        throw toOperationError(error, 'The workflow could not be read.');
      }
      if (!remote)
        throw pipelineDefinitionError(
          'core.pipeline.remoteNotFound',
          `Workflow not found: ${params.remoteDefinitionId}`,
        );
      if (
        params.expectedRemoteVersion !== null &&
        params.expectedRemoteVersion !== remote.remoteVersion
      )
        throw pipelineDefinitionError(
          'core.pipeline.remoteVersionConflict',
          `Workflow changed since it was reviewed: ${params.remoteDefinitionId}`,
        );
      const text = remote.document.text;
      let packageManifest: PipelinePackageManifestV1 | undefined;
      try {
        packageManifest = await remote.packageManifest?.();
      } catch (error) {
        throw toOperationError(
          error,
          'The workflow package could not be installed.',
        );
      }
      // A caller's named definition first, then the one an earlier install
      // of this remote holds, else a new copy. Read after the package, so
      // the copy is current when the install writes it.
      let replaced = named;
      if (replaced === null && remote.installTarget) {
        try {
          replaced = await remote.installTarget();
        } catch (error) {
          throw toOperationError(error, 'The workflow could not be read.');
        }
        assertUserWritable(replaced);
      }
      if (source === 'curated') {
        // The rule the catalog applied at publication: packaged `project/`
        // actions and child pipelines must be bound by the manifest.
        try {
          validateCuratedPipeline(text, { packageManifest });
        } catch (error) {
          throw pipelineDefinitionError(
            'core.pipeline.definitionInvalid',
            errorMessage(error),
            error,
          );
        }
      }
      const validation = validate(text, normalizeOptions());
      const diagnostic = validation.diagnostics[0];
      if (!validation.pipeline || diagnostic)
        throw pipelineDefinitionError(
          'core.pipeline.definitionInvalid',
          diagnostic?.message ?? 'The workflow is invalid.',
        );
      if (text.length > PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH)
        throw pipelineDefinitionError(
          'core.pipeline.definitionInvalid',
          'The workflow document is larger than 1 MiB.',
        );
      const pipeline = validation.pipeline;
      const installed = remote;
      const definitionId =
        replaced ??
        prepared?.createId ??
        (options.createDefinitionId ?? randomUUID)();
      // Inside the owner's write gate, so a reconcile never runs while an
      // import's owner is recorded and not yet committed.
      return withWriteLock(replaced, async () => {
        // Read before the install commits, so nothing after it can fail the
        // request and free its key while the definition stays stored.
        const disabled = await disabledIds();
        // Only an import that creates its definition records an owner; one
        // that replaces an earlier install keeps that definition's.
        const imported = {
          op: 'import',
          definitionId,
          ...(replay?.ownerKey !== undefined &&
            replaced === null && { ownerKey: replay.ownerKey }),
        } as const;
        await beforeOwnerRecord(imported, signal, caller);
        let written: PipelineDefinitionSourceDocument;
        try {
          written = await installed.install(
            {
              definitionId,
              replaces: replaced !== null,
              name: params.nameOverride ?? installed.document.name,
              description: installed.document.description,
              icon: installed.document.icon,
              text,
              pipeline,
            },
            // A prepared import comes only from the owner, which checked the
            // install's context as it read and prepared it, so an authorized
            // update of an organization's copy isn't refused as an
            // unchecked write (CAN-9910).
            prepared !== undefined
              ? { ...context, ownerChecked: true }
              : context,
          );
        } catch (error) {
          throw toOperationError(error, 'The workflow could not be installed.');
        }
        if (written.definitionId !== definitionId)
          throw pipelineDefinitionError(
            'core.pipeline.sourceUnavailable',
            'The workflow was installed under another id.',
          );
        if (ownerKeyed())
          await afterOwnerCommit({ op: 'import', definitionId }, signal);
        return {
          definition: await definitionFrom(written, {}, disabled),
          remoteDefinitionId: params.remoteDefinitionId,
          remoteVersion: installed.remoteVersion,
        };
      });
    },

    async setEnabled(
      params,
      signal,
      replay,
    ): Promise<PipelineDefinitionSetEnabledResult> {
      // With no owner to ask, nothing changes.
      const setEnabled = enablementWriter(replay?.ownerKey, signal);
      if (!setEnabled)
        throw pipelineDefinitionError(
          'core.pipeline.sourceUnavailable',
          'This host cannot change whether a workflow is enabled.',
        );
      // Under the definition's lock, so it lands in order with its writes.
      await withDefinitionLock(params.definitionId, async () => {
        try {
          await setEnabled(params.definitionId, params.enabled);
        } catch (error) {
          throw toOperationError(
            error,
            'The workflow could not be enabled or disabled.',
          );
        }
        enablementGenerations.set(
          params.definitionId,
          enablementGeneration(params.definitionId) + 1,
        );
      });
      return { definitionId: params.definitionId, enabled: params.enabled };
    },

    async setRemoteLink(params, signal, caller): Promise<PipelineDefinition> {
      const writer = writerFor(params.definitionId);
      const setRemoteLink = writer.setRemoteLink?.bind(writer);
      if (!setRemoteLink)
        throw pipelineDefinitionError(
          'core.pipeline.sourceUnavailable',
          'This host cannot record share links.',
        );
      // Under the definition's lock, so it lands in order with its writes.
      return withDefinitionLock(params.definitionId, async () => {
        const ownerChecked = await remoteLinkChecked(
          { op: 'remoteSet', definitionId: params.definitionId },
          signal,
          caller,
        );
        // The answer carries no share link, so it is built before the write:
        // once the link commits nothing can fail and free the key for a
        // retry that would write a stale link over a newer one.
        const definition = await definitionFrom(
          await read(params.definitionId, params.scope, signal, undefined),
          params.scope,
        );
        try {
          await setRemoteLink(
            params.definitionId,
            params.remote,
            checkedBy({ scope: params.scope, signal }, ownerChecked),
          );
        } catch (error) {
          throw toOperationError(error, 'The share link could not be saved.');
        }
        return definition;
      });
    },

    async clearRemoteLinks(
      params,
      signal,
      caller,
    ): Promise<PipelineDefinitionRemoteClearResult> {
      const writer = writerFor(null);
      const clearRemoteLinks = writer.clearRemoteLinks?.bind(writer);
      if (!clearRemoteLinks)
        throw pipelineDefinitionError(
          'core.pipeline.sourceUnavailable',
          'This host cannot record share links.',
        );
      const ownerChecked = await remoteLinkChecked(
        { op: 'remoteClear', definitionId: null, remoteId: params.remoteId },
        signal,
        caller,
      );
      try {
        return {
          cleared: await clearRemoteLinks(
            params.remoteId,
            checkedBy({ scope: params.scope, signal }, ownerChecked),
          ),
        };
      } catch (error) {
        throw toOperationError(error, 'The share links could not be cleared.');
      }
    },

    async resumeEnablement(
      pending,
      replay,
      signal,
      scope,
      onWrite,
    ): Promise<void> {
      const writer = writerFor(pending.definitionId);
      // Taken before waiting for the lock: an enabled state recorded while
      // this waits supersedes it.
      const generation = enablementGeneration(pending.definitionId);
      await withDefinitionLock(pending.definitionId, async () => {
        if (enablementGeneration(pending.definitionId) !== generation)
          throw pipelineDefinitionError(
            'core.pipeline.revisionConflict',
            `The workflow's enabled state changed since this write: ${pending.definitionId}`,
          );
        await recordCommittedEnablement(
          writer,
          pending,
          replay?.ownerKey,
          signal,
          scope,
          onWrite,
        );
      });
    },

    reconcileOwnerEffects: reconcileOwner,

    hasOwnerEffects: owner !== undefined,

    async storedRevision(definitionId): Promise<number | null> {
      const writer = writerFor(definitionId);
      try {
        return await writer.revision(definitionId);
      } catch (error) {
        throw toOperationError(error, 'The workflow could not be read.');
      }
    },

    storedIncarnation: (definitionId, signal) =>
      incarnationOf(definitionId, signal),

    async remoteLinks(
      signal,
    ): Promise<ReadonlyMap<string, PipelineDefinitionRemoteLink>> {
      const writer = writerFor(null);
      if (!writer.remoteLinks)
        throw pipelineDefinitionError(
          'core.pipeline.sourceUnavailable',
          'This host cannot record share links.',
        );
      try {
        return await writer.remoteLinks(signal);
      } catch (error) {
        throw toOperationError(error, 'The share links could not be read.');
      }
    },

    upsertText(document): string | undefined {
      const pipeline = validate(document, normalizeOptions()).pipeline;
      return pipeline ? storedText(document, pipeline) : undefined;
    },
  };
}
