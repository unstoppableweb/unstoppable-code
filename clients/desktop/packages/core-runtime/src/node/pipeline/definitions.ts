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
  readonly triggerTypes?: readonly PipelineDefinitionSummary['triggerTypes'][number][];
  readonly executionScopes?: readonly PipelineDefinitionSummary['executionScopes'][number][];
  readonly checksum?: string;
}

export interface PipelineDefinitionSourceDocument extends PipelineDefinitionSourceEntry {
  readonly format: PipelineDefinitionFormat;
  readonly text: string;
}

export interface PipelineDefinitionSourceContext {
  readonly scope: CanopyWorkspaceScope;
  readonly signal: AbortSignal;
  readonly sources: readonly PipelineDefinitionSource[];
  readonly query?: string;
  readonly owner?: string;
  readonly projectDiscovery?: 'bounded';
  readonly omitted?: (source: PipelineDefinitionSource) => void;
}

export interface PipelineDefinitionSourcePort {
  readonly sources: readonly PipelineDefinitionSource[];
  readonly optional?: boolean;
  list(
    context: PipelineDefinitionSourceContext,
  ): Promise<readonly PipelineDefinitionSourceEntry[]>;
  read(
    source: PipelineDefinitionSource,
    definitionId: string,
    context: PipelineDefinitionSourceContext,
  ): Promise<PipelineDefinitionSourceDocument | null>;
  remote?(
    source: PipelineDefinitionSource,
    definitionId: string,
    context: PipelineDefinitionRemoteContext,
  ): Promise<PipelineDefinitionRemote | null>;
}

export type PipelineDefinitionRemoteSource =
  | Extract<PipelineDefinitionSource, 'curated' | 'shared'>
  | 'publicShare'
  | 'package';

export interface PipelineDefinitionRemoteContext extends PipelineDefinitionSourceContext {
  readonly expectedRemoteVersion: string | null;
}

export interface PipelineDefinitionRemoteReader {
  readonly source: Exclude<
    PipelineDefinitionRemoteSource,
    PipelineDefinitionSource
  >;
  remote(
    definitionId: string,
    context: PipelineDefinitionRemoteContext,
  ): Promise<PipelineDefinitionRemote | null>;
}

export interface PipelineDefinitionRemote {
  readonly document: Pick<
    PipelineDefinitionSourceDocument,
    'name' | 'description' | 'icon' | 'format' | 'text'
  > &
    Partial<PipelineDefinitionSourceDocument>;
  readonly remoteVersion: string;
  installTarget?(): Promise<string | null>;
  packageManifest?(): Promise<PipelinePackageManifestV1 | undefined>;
  install(
    write: PipelineDefinitionInstall,
    context: PipelineDefinitionWriteContext,
  ): Promise<PipelineDefinitionSourceDocument>;
}

export interface PipelineDefinitionInstall extends Omit<
  PipelineDefinitionWrite,
  'definitionId' | 'expectedRevision'
> {
  readonly definitionId: string;
  readonly replaces: boolean;
}

export interface PipelineDefinitionWrite {
  readonly definitionId: string | null;
  readonly expectedRevision: number | null;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly text: string;
  readonly pipeline: Pipeline;
  readonly createId?: string;
  readonly curatedOrigin?: CuratedPipelineOrigin;
}

export interface PipelineDefinitionCreateReplay extends PipelineDefinitionOwnerReplay {
  readonly createId: string;
  readonly callerChosen?: true;
}

export interface PipelineDefinitionOwnerReplay {
  readonly ownerKey?: string;
}

function isCreateReplay(
  replay: PipelineDefinitionOwnerReplay | undefined,
): replay is PipelineDefinitionCreateReplay {
  return replay !== undefined && 'createId' in replay;
}

export interface PipelineDefinitionWriteCaller {
  readonly ownerOptional?: boolean;
  readonly clientInstanceId?: string;
}

export interface PipelineDefinitionCopy extends Omit<
  PipelineDefinitionWrite,
  'definitionId' | 'expectedRevision'
> {
  readonly definitionId: string;
  readonly origin: {
    readonly source: PipelineDefinitionSource;
    readonly definitionId: string;
  };
}

export interface PipelineDefinitionPin {
  readonly definitionId: string;
  readonly contentHash: string;
}

export interface PipelineDefinitionWriteContext {
  readonly scope: CanopyWorkspaceScope;
  readonly signal: AbortSignal;
  readonly pinned?: PipelineDefinitionPin;
  readonly ownerChecked?: true;
}

export interface PipelineDefinitionWritePort {
  upsert(
    write: PipelineDefinitionWrite,
    context: PipelineDefinitionWriteContext,
  ): Promise<PipelineDefinitionSourceDocument>;
  copy(
    copy: PipelineDefinitionCopy,
    context: PipelineDefinitionWriteContext,
  ): Promise<PipelineDefinitionSourceDocument>;
  copiedText?(
    copy: Pick<PipelineDefinitionCopy, 'origin' | 'text'>,
    context: PipelineDefinitionWriteContext,
  ): Promise<string>;
  finishCopy?(
    copy: Pick<PipelineDefinitionCopy, 'definitionId' | 'origin'> & {
      readonly expectedRevision?: number;
    },
    context: PipelineDefinitionWriteContext,
  ): Promise<void>;
  revision(definitionId: string): Promise<number | null>;
  delete(
    definitionId: string,
    expectedRevision: number | null,
    context: PipelineDefinitionWriteContext,
  ): Promise<number>;
  removeUnlisted?(
    definitionId: string,
    contentSha256: string,
    context: PipelineDefinitionWriteContext,
  ): Promise<boolean>;
  setRemoteLink?(
    definitionId: string,
    remote: PipelineDefinitionRemoteLink,
    context: PipelineDefinitionWriteContext,
  ): Promise<void>;
  clearRemoteLinks?(
    remoteId: string,
    context: PipelineDefinitionWriteContext,
  ): Promise<number>;
  remoteLinks?(
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, PipelineDefinitionRemoteLink>>;
  remoteLinkedDefinitions?(
    remoteId: string,
    context: PipelineDefinitionWriteContext,
  ): Promise<readonly string[]>;
}

export class PipelineDefinitionResumableWrite extends Error {
  constructor(
    message: string,
    readonly resume: (
      signal: AbortSignal,
      onWrite?: () => void,
    ) => Promise<PipelineDefinition>,
    readonly pending: Omit<PipelineDefinitionPendingEnablement, 'enabled'> &
      Partial<Pick<PipelineDefinitionPendingEnablement, 'enabled'>>,
    readonly superseded: () => boolean = (): boolean => false,
    readonly ownerEffects: boolean = false,
  ) {
    super(message);
    this.name = 'PipelineDefinitionResumableWrite';
  }
}

export const PIPELINE_DEFINITION_OWNER_EFFECTS_FAILED = 'ownerEffectsFailed';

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

export interface PipelineDefinitionPendingEnablement {
  readonly definitionId: string;
  readonly revision: number;
  readonly enabled: boolean;
  readonly checksum?: string;
  readonly sourceDefinitionId?: string;
  readonly remoteVersion?: string;
}

export interface PipelineDefinitionOwnerWrite {
  readonly op: 'upsert' | 'delete' | 'duplicate' | 'import' | 'setEnabled';
  readonly definitionId: string | null;
  readonly origin?: PipelineDefinitionCopy['origin'];
  readonly replayKey?: string;
  readonly ownerKey?: string;
  readonly ownerRequired?: true;
  readonly enabled?: boolean;
}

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

export type PipelineDefinitionOwnerSource = Pick<
  PipelineDefinitionSourceDocument,
  'name' | 'description' | 'icon' | 'format' | 'text'
> & { readonly checksum?: string };

export interface PipelineDefinitionOwnerCheckAnswer {
  readonly unlistedSha256?: string;
  readonly source?: PipelineDefinitionOwnerSource;
  readonly pinned?: PipelineDefinitionPin;
}

export interface PipelineDefinitionOwnerEffectsPort {
  precheck(
    write: PipelineDefinitionOwnerCheck,
    scope: CanopyWorkspaceScope,
    signal: AbortSignal,
  ): Promise<PipelineDefinitionOwnerCheckAnswer | void>;
  servesOwnerKeys?(): boolean;
  servesKeyedPrecheck?(): boolean;
  marksWritesFrom?(clientInstanceId: string): boolean;
  isOwnWriter?(clientInstanceId: string): boolean;
  effects(
    write: PipelineDefinitionOwnerWrite & { readonly definitionId: string },
    phase: 'beforeCommit' | 'afterCommit',
    signal: AbortSignal,
  ): Promise<void>;
  reconcile(signal: AbortSignal): Promise<void>;
  servesCopyPins?(): boolean;
  servesRemoteLinkPrecheck?(): boolean;
  finishCopy?(
    write: PipelineDefinitionOwnerWrite & { readonly definitionId: string },
    signal: AbortSignal,
  ): Promise<{ readonly pinned?: PipelineDefinitionPin }>;
  rollbackCopy?(
    write: PipelineDefinitionOwnerWrite & { readonly definitionId: string },
    signal: AbortSignal,
  ): Promise<void>;
}

export class PipelineDefinitionSourceError extends Error {
  constructor(
    readonly code: PipelineDefinitionImportErrorCode,
    message: string,
    readonly sourceCause?: unknown,
    readonly details?: CanopyJsonValue,
  ) {
    super(message);
    this.name = 'PipelineDefinitionSourceError';
  }
}

export interface PipelineDefinitionServiceOptions {
  readonly ports: readonly PipelineDefinitionSourcePort[];
  readonly remotes?: readonly PipelineDefinitionRemoteReader[];
  readonly disabledDefinitionIds?: () => Promise<ReadonlySet<string>>;
  readonly normalizeOptions?: () => NormalizePipelineOptions;
  readonly servingTargetIds?: readonly string[];
  readonly writer?: PipelineDefinitionWritePort;
  readonly ownerEffects?: PipelineDefinitionOwnerEffectsPort;
  readonly packageInstalls?: (
    definitionId: string,
  ) => Promise<'installed' | 'none' | 'unknown'>;
}

const SOURCE_ORDER = new Map<PipelineDefinitionSource, number>(
  PIPELINE_DEFINITION_SOURCES.map((source, index) => [source, index]),
);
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

export function pipelineDefinitionSourcesForId(
  definitionId: string,
): readonly PipelineDefinitionSource[] {
  if (definitionId.startsWith('curated:')) return ['curated'];
  if (isSharedPipelineLocalId(definitionId)) return ['shared'];
  if (definitionId.startsWith('project--')) return ['project'];
  return ['user', 'bundled'];
}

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

export interface PipelineDefinitionIncarnation {
  readonly revision: number;
  readonly checksum: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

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
    replay?: PipelineDefinitionCreateReplay | PipelineDefinitionOwnerReplay,
    caller?: PipelineDefinitionWriteCaller,
  ): Promise<PipelineDefinition>;
  delete(
    params: Omit<PipelineDefinitionDeleteParams, '_meta'>,
    signal: AbortSignal,
    caller?: PipelineDefinitionWriteCaller,
    replay?: PipelineDefinitionOwnerReplay,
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
  resumeEnablement(
    pending: PipelineDefinitionPendingEnablement,
    replay?: PipelineDefinitionOwnerReplay,
    signal?: AbortSignal,
    scope?: CanopyWorkspaceScope,
    onWrite?: () => void,
  ): Promise<void>;
  reconcileOwnerEffects(signal: AbortSignal): Promise<void>;
  readonly hasOwnerEffects?: boolean;
  storedRevision(definitionId: string): Promise<number | null>;
  storedIncarnation?(
    definitionId: string,
    signal: AbortSignal,
  ): Promise<PipelineDefinitionIncarnation | null>;
  remoteLinks(
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, PipelineDefinitionRemoteLink>>;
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

  const localDefinitionGone = async (
    definitionId: string,
    signal: AbortSignal,
  ): Promise<boolean> => {
    for (const source of pipelineDefinitionSourcesForId(definitionId)) {
      try {
        if (source === 'user') {
          if (!options.writer) return false;
          if ((await options.writer.revision(definitionId)) !== null)
            return false;
          continue;
        }
        if (source !== 'bundled') return false;
        const port = portFor(source);
        if (!port) return false;
        const bundled = await port.list({
          scope: {},
          signal,
          sources: [source],
        });
        if (
          bundled.length === 0 ||
          bundled.some((entry) => entry.definitionId === definitionId)
        )
          return false;
      } catch {
        return false;
      }
    }
    return true;
  };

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

  const owner = options.ownerEffects;
  const ownerAbsent = (error: unknown): boolean =>
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.pipeline.ownerUnavailable';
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
      } catch {}
    })().finally(() => {
      reconciling = null;
    });
    return reconciling;
  };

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

  const enablementGenerations = new Map<string, number>();
  const enablementGeneration = (definitionId: string): number =>
    enablementGenerations.get(definitionId) ?? 0;

  const enablementWriter = (
    ownerKey: string | undefined,
    signal: AbortSignal | undefined,
  ): ((definitionId: string, enabled: boolean) => Promise<void>) | undefined =>
    owner &&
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
    });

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
              omitted: (source): void => {
                if (requested.has(source)) unavailable.add(source);
              },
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
        const enabled = replayed ? undefined : params.enabled;
        const disabled = await disabledIds();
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
      const pipeline: Pipeline = { ...validation.pipeline, name };
      delete pipeline.readonly;
      const text = serializePipelineDocument(pipeline);
      if (text.length > PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH)
        throw pipelineDefinitionError(
          'core.pipeline.definitionInvalid',
          'The workflow document is larger than 1 MiB.',
        );
      const definitionId = replay?.createId ?? randomUUID();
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
      const written = await withWriteLock(
        definitionId,
        async (): Promise<PipelineDefinitionSourceDocument> => {
          let replayed = await replayedCreate(
            writer,
            replay,
            { ...fields, text: copiedText },
            signal,
            pinsCopies ? [text, origin.text] : [text],
          );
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
            if (pinsCopies && owner?.rollbackCopy)
              await owner.rollbackCopy(keyed, signal).catch(() => undefined);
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
        if (!owner)
          throw new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'This host reads workflow remotes itself.',
            retry: { kind: 'never' },
          });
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
      const definitionId = replaced ?? prepared?.createId ?? randomUUID();
      return withWriteLock(replaced, async () => {
        const disabled = await disabledIds();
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
      const setEnabled = enablementWriter(replay?.ownerKey, signal);
      if (!setEnabled)
        throw pipelineDefinitionError(
          'core.pipeline.sourceUnavailable',
          'This host cannot change whether a workflow is enabled.',
        );
      await withDefinitionLock(params.definitionId, async () => {
        if (
          !params.enabled &&
          (await localDefinitionGone(
            params.definitionId,
            signal ?? new AbortController().signal,
          ))
        )
          throw pipelineDefinitionError(
            'core.pipeline.definitionNotFound',
            'This workflow no longer exists.',
          );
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
      return withDefinitionLock(params.definitionId, async () => {
        const ownerChecked = await remoteLinkChecked(
          { op: 'remoteSet', definitionId: params.definitionId },
          signal,
          caller,
        );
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
