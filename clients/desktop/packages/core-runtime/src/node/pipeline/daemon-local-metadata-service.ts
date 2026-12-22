import { isDeepStrictEqual } from 'node:util';
import { PipelineDefinitionMetadataReadResultSchema } from '@canopy/protocol/canopy-core';
import type {
  CanopyJsonValue,
  PipelineDefinitionMetadataPatch,
  PipelineDefinitionMetadataReadParams,
  PipelineDefinitionMetadataReadResult,
  PipelineDefinitionMetadataUpdateParams,
  PipelineDefinitionMetadataUpdateResult,
} from '@canopy/protocol/canopy-core';
import {
  appendWorkflowProvenanceEvent,
  normalizeWorkflowProvenanceLog,
  PERSON_WORKFLOW_ACTOR,
  workflowProvenanceEvent,
  type WorkflowProvenanceAuthor,
  type WorkflowProvenanceEvent,
  type WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import type { PipelineDefinitionStore } from './store/definitions-store';
import type {
  PipelineLocalMetadataCodec,
  PipelineLocalMetadataStore,
} from './store/local-metadata';

type Entry = Record<string, unknown>;

/**
 * Runs `apply` under the definitions writer lock (CAN-9910 O3a), after
 * checking presence for a first owner binding or an exact revision when
 * supplied, so a metadata write and a definition commit never interleave.
 */
export type PipelineLocalMetadataFence = <T>(
  definitionId: string,
  expectedRevision: number | 'stored' | undefined,
  apply: () => T,
) => T | 'unreadable' | 'newer_revision';

/** The fence over the daemon's own definitions store. */
export function createPipelineLocalMetadataFence(
  store: Pick<
    PipelineDefinitionStore,
    | 'withStoredPipelineDefinitionLock'
    | 'readStoredPipelineIndexStatus'
    | 'inspectStoredPipelineDocument'
  >,
): PipelineLocalMetadataFence {
  return (definitionId, expectedRevision, apply) => {
    type Value = ReturnType<typeof apply> | 'unreadable' | 'newer_revision';
    const locked = store.withStoredPipelineDefinitionLock<Value>(() => {
      const status = store.readStoredPipelineIndexStatus();
      if (status !== 'ok' && status !== 'missing')
        return { ok: true, value: 'unreadable' };
      if (expectedRevision !== undefined) {
        const stored = store.inspectStoredPipelineDocument(definitionId);
        if (stored.kind === 'unreadable')
          return { ok: true, value: 'unreadable' };
        if (
          stored.kind !== 'stored' ||
          (expectedRevision !== 'stored' &&
            stored.revision !== expectedRevision)
        )
          return { ok: true, value: 'newer_revision' };
      }
      return { ok: true, value: apply() };
    });
    return locked.ok ? locked.value : 'unreadable';
  };
}

const READ_FIELDS = {
  ids: [],
  ownership: ['owner', 'ownerAutomationId', 'agentHidden', 'workflowPage'],
  provenance: ['workflowProvenance'],
} as const;

/** The daemon's reads and writes of user definitions' local metadata. */
export interface PipelineLocalMetadataService {
  read(
    definitionIds?: readonly string[],
    projection?: PipelineDefinitionMetadataReadParams['projection'],
  ): PipelineDefinitionMetadataReadResult;
  update(
    params: Pick<
      PipelineDefinitionMetadataUpdateParams,
      'definitionId' | 'expectedRevision' | 'patches'
    >,
  ): PipelineDefinitionMetadataUpdateResult;
}

function without(entry: Entry, ...keys: string[]): Entry {
  const next = { ...entry };
  for (const key of keys) delete next[key];
  return next;
}

/** A takeover's provenance, migrating a legacy agent author first. */
function takeoverProvenance(
  entry: Entry,
  event: WorkflowProvenanceEvent,
  migratedAuthor: WorkflowProvenanceAuthor | undefined,
): WorkflowProvenanceLog {
  let log = normalizeWorkflowProvenanceLog(entry.workflowProvenance);
  if (log === undefined) {
    log = appendWorkflowProvenanceEvent(
      undefined,
      workflowProvenanceEvent(
        'created',
        { actor: { kind: 'system', reason: 'migration' }, via: 'desktop' },
        { at: event.at },
      ),
    );
    const recordedAt = (entry.agentAuthor as { recordedAt?: unknown })
      .recordedAt;
    if (
      migratedAuthor &&
      typeof recordedAt === 'string' &&
      Number.isFinite(Date.parse(recordedAt))
    )
      log = appendWorkflowProvenanceEvent(
        log,
        workflowProvenanceEvent('created', migratedAuthor, { at: recordedAt }),
      );
  }
  return appendWorkflowProvenanceEvent(log, event);
}

/** One patch over an entry, as main's standalone writers applied it. */
function applyPatch(
  entry: Entry,
  patch: PipelineDefinitionMetadataPatch,
): Entry {
  switch (patch.kind) {
    case 'bindOwnerIfAbsent':
      return entry.owner === undefined
        ? { ...entry, owner: patch.owner }
        : entry;
    case 'owner':
      return { ...entry, owner: patch.owner };
    case 'ownerAutomation':
      return patch.automationId === null
        ? without(entry, 'ownerAutomationId')
        : { ...entry, ownerAutomationId: patch.automationId };
    case 'releaseOwnerAutomation':
      return {
        ...without(entry, 'ownerAutomationId'),
        workflowPage: true,
        ...(patch.agentHidden && { agentHidden: true }),
        ...(patch.lastScheduleValues !== undefined && {
          lastScheduleValues: patch.lastScheduleValues,
        }),
      };
    case 'workflowPage':
      return { ...without(entry, 'lastScheduleValues'), workflowPage: true };
    case 'agentHidden':
      return { ...entry, agentHidden: true };
    case 'nativeGrant':
      return patch.grant === null
        ? without(entry, 'nativeGrant')
        : { ...entry, nativeGrant: patch.grant };
    case 'chatPluginDefaults':
      return patch.defaults === null || patch.defaults.length === 0
        ? without(entry, 'chatPluginDefaults')
        : { ...entry, chatPluginDefaults: patch.defaults };
    case 'personApproval':
      return patch.approval === null
        ? without(entry, 'personApprovedDigest')
        : { ...entry, personApprovedDigest: patch.approval };
    case 'personAuthored':
      return {
        ...entry,
        personAuthoredAt: patch.at,
        personAuthoredContentHash: patch.contentHash,
      };
    case 'clearPersonAuthored':
      return without(entry, 'personAuthoredAt', 'personAuthoredContentHash');
    case 'restorePersonAuthored':
      // Anything written since the clear keeps what it wrote.
      return entry.personAuthoredAt !== undefined || entry.agentAuthor
        ? entry
        : {
            ...entry,
            personAuthoredAt: patch.at,
            personAuthoredContentHash: patch.contentHash,
          };
    case 'approvalTakeover':
      return {
        ...without(entry, 'agentAuthor', 'personApprovedDigest'),
        personAuthoredAt: patch.at,
        personAuthoredContentHash: patch.approval.contentHash,
        ...(entry.agentAuthor !== undefined && {
          workflowProvenance: takeoverProvenance(
            entry,
            workflowProvenanceEvent(
              'made_yours',
              { actor: PERSON_WORKFLOW_ACTOR, via: patch.via },
              { at: patch.at },
            ),
            patch.migratedAuthor as WorkflowProvenanceAuthor | undefined,
          ),
        }),
        personApprovedDigest: patch.approval,
      };
  }
}

/**
 * The daemon's service over the pipeline local metadata file (CAN-9910 O3a).
 * Every update reads, patches and installs the whole file under the
 * definitions writer lock, which Electron main's remaining TRANSITIONAL
 * writes take too, and the entry is read back through the codec, so a
 * field it can't trust is dropped and fails closed.
 */
export function createPipelineLocalMetadataService(options: {
  readonly store: PipelineLocalMetadataStore<Record<string, unknown>>;
  readonly codec: PipelineLocalMetadataCodec<Record<string, unknown>>;
  readonly fence: PipelineLocalMetadataFence;
}): PipelineLocalMetadataService {
  const { store, codec, fence } = options;
  const prefix = codec.userPipelineKey('');
  return {
    read(definitionIds, projection) {
      const file = store.read();
      if (file.unreadable === true) return { readable: false, entries: {} };
      const wanted = definitionIds && new Set(definitionIds);
      const entries: Record<string, CanopyJsonValue> = {};
      const fields =
        projection === undefined ? undefined : READ_FIELDS[projection];
      for (const [key, entry] of Object.entries(file.entries)) {
        if (!key.startsWith(prefix)) continue;
        const id = key.slice(prefix.length);
        if (wanted && !wanted.has(id)) continue;
        // Project before wire validation. A legacy schedule's inputs alone
        // can exceed the per-entry limit and must not break unrelated rows.
        const selected = fields
          ? Object.fromEntries(
              fields
                .filter((field) =>
                  Object.prototype.hasOwnProperty.call(entry, field),
                )
                .map((field) => [field, entry[field]]),
            )
          : entry;
        const checked =
          PipelineDefinitionMetadataReadResultSchema.shape.entries.valueType.safeParse(
            selected,
          );
        if (!checked.success) {
          // A maker list can omit an unknown maker. Never treat a failed
          // owner read as evidence that the workflow has no owner.
          if (projection === 'provenance') continue;
          return { readable: false, entries: {} };
        }
        entries[id] = checked.data;
      }
      return { readable: true, entries };
    },
    update({ definitionId, expectedRevision, patches }) {
      // A definition deleted during authorization must not regain a sidecar.
      const binding = patches.some(
        (patch) => patch.kind === 'bindOwnerIfAbsent',
      );
      const result = fence(
        definitionId,
        expectedRevision ?? (binding ? 'stored' : undefined),
        (): PipelineDefinitionMetadataUpdateResult => {
          const file = store.read();
          if (file.unreadable === true) return { outcome: 'unreadable' };
          const key = codec.userPipelineKey(definitionId);
          const previous = (file.entries[key] ?? {}) as Entry;
          const next = codec.normalizeEntry(
            patches.reduce(applyPatch, previous),
          ) as Entry;
          if (isDeepStrictEqual(previous, next))
            return {
              outcome: 'unchanged',
              entry: previous as unknown as CanopyJsonValue,
            };
          file.entries[key] = next;
          const written = store.write(file);
          const readBack = store.read();
          return {
            outcome: written === 'written' ? 'written' : 'write_failed',
            ...(readBack.unreadable !== true && {
              entry: (readBack.entries[key] ??
                {}) as unknown as CanopyJsonValue,
            }),
          };
        },
      );
      return typeof result === 'string' ? { outcome: result } : result;
    },
  };
}
