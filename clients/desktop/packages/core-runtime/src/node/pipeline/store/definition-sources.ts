import type {
  PipelineIndexEntry,
  PipelineInfo,
} from '@canopy/protocol/pipelines';
import type { PipelineDefinitionRemoteLink } from '@canopy/protocol/canopy-core';
import { normalizeInstalledAt } from '@canopy/protocol/installed-items';
import {
  PipelineDefinitionSourceError,
  type PipelineDefinitionSourceDocument,
  type PipelineDefinitionSourceEntry,
  type PipelineDefinitionSourcePort,
  type PipelineDefinitionWritePort,
} from '../definitions';
import type {
  PipelineDefinitionStore,
  StoredPipelineWriteResult,
  StoredPipelineWriteOptions,
} from './definitions-store';

/*
 * The definitions store's source port and writer (CAN-5092), over a store
 * instance: Electron main and the CLI pass the execution-engine binding,
 * the daemon a store over its own data root.
 */

export interface StoredPipelineDefinitionPortOptions {
  /** A user definition's saved local owner; `null` when it has none. */
  owner?(definitionId: string): string | null;
  prepare?: StoredPipelineWriteOptions['prepare'];
  /** Host-only finalizer for the current write invocation. */
  finalize?: StoredPipelineWriteOptions['finalize'];
  /** Optional atomic commit marker for keyed saves (CAN-8244 phase 01h3). */
  commitMarker?: StoredPipelineWriteOptions['commitMarker'];
}

function isoTimestamp(value: string | undefined): string | null {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/**
 * A user copy's install date (CAN-5239), read by the rule the Remote Control
 * rows use. Unknown (null) is a stored value that is not a valid instant, and
 * an instant whose year the core contract's timestamp cannot carry (outside
 * 0000 to 9999): passing that one on would fail the whole list.
 */
function installedTimestamp(value: string | undefined): string | null {
  const installedAt = normalizeInstalledAt(value);
  return installedAt !== undefined && /^\d{4}-/.test(installedAt)
    ? installedAt
    : null;
}

function storedEntry(
  entry: PipelineIndexEntry,
  source: 'user' | 'bundled',
  options: StoredPipelineDefinitionPortOptions,
  owner: () => string | null = (): string | null =>
    source === 'user' ? (options.owner?.(entry.id) ?? null) : null,
): PipelineDefinitionSourceEntry {
  return {
    source,
    definitionId: entry.id,
    name: entry.name,
    description: entry.description ?? '',
    icon: entry.icon ?? '',
    readonly: source === 'bundled',
    revision: entry.revision ?? 0,
    owner: owner(),
    createdAt:
      source === 'user'
        ? installedTimestamp(entry.createdAt)
        : isoTimestamp(entry.createdAt),
    updatedAt: isoTimestamp(entry.updatedAt),
    ...(entry.triggerTypes ? { triggerTypes: entry.triggerTypes } : {}),
    ...(entry.scopes ? { executionScopes: entry.scopes } : {}),
  };
}

function storedSource(info: PipelineInfo): 'user' | 'bundled' | null {
  return info.source === 'user' || info.source === 'bundled'
    ? info.source
    : null;
}

/**
 * The bundled and user definitions of the local pipeline store. The store
 * stays their reader and writer; core resolves and validates through this.
 */
export function createStoredPipelineDefinitionPort(
  store: PipelineDefinitionStore,
  options: StoredPipelineDefinitionPortOptions = {},
): PipelineDefinitionSourcePort {
  return {
    sources: ['bundled', 'user'],
    list: (context): Promise<readonly PipelineDefinitionSourceEntry[]> => {
      const listed = store.listStoredPipelines();
      if (!listed.success || !listed.data)
        return Promise.reject(
          new PipelineDefinitionSourceError(
            'core.pipeline.sourceUnavailable',
            listed.error || 'Failed to list pipelines',
          ),
        );
      return Promise.resolve(
        listed.data.flatMap((info) => {
          const source = storedSource(info);
          return source && context.sources.includes(source)
            ? [storedEntry(info, source, options)]
            : [];
        }),
      );
    },
    read: (
      source,
      definitionId,
    ): Promise<PipelineDefinitionSourceDocument | null> => {
      if (source !== 'user' && source !== 'bundled')
        return Promise.resolve(null);
      const read = store.readStoredPipelineDocument(definitionId, source);
      if (read.kind === 'missing') return Promise.resolve(null);
      if (read.kind === 'unreadable')
        return Promise.reject(
          new PipelineDefinitionSourceError(
            'core.pipeline.definitionUnreadable',
            read.message,
          ),
        );
      return Promise.resolve({
        ...storedEntry(read.entry, read.source, options),
        format: 'yaml',
        text: read.rawContent,
      });
    },
  };
}

/**
 * The stored revision of a user definition, refusing a bundled or unknown
 * id and a stale expected revision with the store's messages.
 */
function storedRevision(
  store: PipelineDefinitionStore,
  definitionId: string,
  expectedRevision: number | null,
  verb: 'update' | 'delete' | 'link',
): number {
  const stored = store.readStoredPipelineRevision(definitionId);
  if (stored === null)
    throw new PipelineDefinitionSourceError(
      'core.pipeline.definitionNotFound',
      `Workflow not found: ${definitionId}`,
    );
  if (stored.source === 'bundled')
    throw new PipelineDefinitionSourceError(
      'core.pipeline.definitionReadOnly',
      `Cannot ${verb} bundled workflow: ${definitionId}`,
    );
  if (expectedRevision !== null && expectedRevision !== stored.revision)
    throw new PipelineDefinitionSourceError(
      'core.pipeline.revisionConflict',
      `Workflow changed since it was loaded: ${definitionId}`,
    );
  return stored.revision;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function refusalError(
  result: Extract<StoredPipelineWriteResult<unknown>, { ok: false }>,
): Error {
  // Another owner keeps the definitions now, or its record can't be read
  // (CAN-7690): the details name the owner, so a client can say who.
  if (result.reason === 'owner_moved')
    return new PipelineDefinitionSourceError(
      'core.pipeline.targetUnavailable',
      result.message,
      undefined,
      { namespaceId: 'pipeline_definitions', owner: result.owner ?? null },
    );
  // A create id another definition holds is a conflict to refresh, not a
  // source to retry.
  const code =
    result.reason === 'revision_conflict' || result.reason === 'exists'
      ? 'core.pipeline.revisionConflict'
      : result.reason === 'not_found'
        ? 'core.pipeline.definitionNotFound'
        : result.reason === 'read_only'
          ? 'core.pipeline.definitionReadOnly'
          : 'core.pipeline.sourceUnavailable';
  return new PipelineDefinitionSourceError(code, result.message, result);
}

/** The store's writer, which always keeps share links. */
export type StoredPipelineDefinitionWriter = PipelineDefinitionWritePort &
  Required<
    Pick<
      PipelineDefinitionWritePort,
      'setRemoteLink' | 'clearRemoteLinks' | 'remoteLinks'
    >
  >;

/**
 * Writes the user definitions of the local pipeline store, which stays their
 * writer. Each expected revision is checked under the cross-process writer
 * lock against the fresh index before the write.
 */
export function createStoredPipelineDefinitionWriter(
  store: PipelineDefinitionStore,
  options: StoredPipelineDefinitionPortOptions = {},
): StoredPipelineDefinitionWriter {
  return {
    upsert: (write): Promise<PipelineDefinitionSourceDocument> => {
      try {
        // Read the owner before saving, so a failure here writes nothing.
        // A new definition has none until its caller records it.
        let owner: string | null = null;
        if (write.definitionId !== null) {
          storedRevision(
            store,
            write.definitionId,
            write.expectedRevision,
            'update',
          );
          owner = options.owner?.(write.definitionId) ?? null;
        }
        const saved = store.writeStoredPipeline(
          {
            ...(write.definitionId === null ? {} : { id: write.definitionId }),
            name: write.name,
            description: write.description,
            icon: write.icon,
            content: write.pipeline,
            rawContent: write.text,
          },
          {
            ...(write.definitionId === null
              ? { createId: write.createId }
              : {
                  expectedRevision: write.expectedRevision,
                  requireExisting: true,
                }),
            prepare: options.prepare,
            finalize: options.finalize,
            ...(options.commitMarker
              ? { commitMarker: options.commitMarker }
              : {}),
          },
        );
        if (!saved.ok) throw refusalError(saved);
        // The save committed: answer from its entry and the bytes written,
        // so nothing after it can fail the request.
        return Promise.resolve({
          ...storedEntry(saved.value, 'user', options, () => owner),
          format: 'yaml',
          text: write.text,
        });
      } catch (error) {
        return Promise.reject(asError(error));
      }
    },
    copy: (copy): Promise<PipelineDefinitionSourceDocument> => {
      try {
        // A stored copy keeps the curated catalog entry its source came from.
        const curatedOrigin =
          copy.origin.source === 'user' || copy.origin.source === 'bundled'
            ? store
                .listStoredPipelines()
                .data?.find((info) => info.id === copy.origin.definitionId)
                ?.curatedOrigin
            : undefined;
        const saved = store.writeStoredPipeline(
          {
            name: copy.name,
            description: copy.description,
            icon: copy.icon,
            content: copy.pipeline,
            rawContent: copy.text,
            ...(curatedOrigin ? { curatedOrigin } : {}),
          },
          {
            createId: copy.definitionId,
            prepare: options.prepare,
            finalize: options.finalize,
          },
        );
        if (!saved.ok) throw refusalError(saved);
        return Promise.resolve({
          ...storedEntry(saved.value, 'user', options, () => null),
          format: 'yaml',
          text: copy.text,
        });
      } catch (error) {
        return Promise.reject(asError(error));
      }
    },
    revision: (definitionId): Promise<number | null> => {
      try {
        const stored = store.readStoredPipelineRevision(definitionId);
        if (stored?.source === 'user') return Promise.resolve(stored.revision);
        // An index that can't be read is not one without the definition.
        const status = store.readStoredPipelineIndexStatus();
        if (status === 'unreadable' || status === 'newer')
          throw refusalError({
            ok: false,
            reason: status === 'newer' ? 'index_newer' : 'index_unreadable',
            message: 'The workflow list cannot be read.',
          });
        return Promise.resolve(null);
      } catch (error) {
        return Promise.reject(asError(error));
      }
    },
    delete: (definitionId, expectedRevision): Promise<number> => {
      try {
        storedRevision(store, definitionId, expectedRevision, 'delete');
        const deleted = store.removeStoredPipeline(definitionId, {
          expectedRevision,
        });
        if (!deleted.ok) throw refusalError(deleted);
        return Promise.resolve(deleted.value.revision);
      } catch (error) {
        return Promise.reject(asError(error));
      }
    },
    setRemoteLink: (definitionId, remote): Promise<void> => {
      try {
        storedRevision(store, definitionId, null, 'link');
        // A link is never replaced by an older one, so a resend whose replay
        // receipt was lost can't put back a link a later share replaced.
        const linked = store.setStoredPipelineRemoteLink(definitionId, remote);
        if (!linked.ok) throw refusalError(linked);
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(asError(error));
      }
    },
    clearRemoteLinks: (remoteId): Promise<number> => {
      try {
        const cleared = store.clearStoredPipelineRemoteLinks(remoteId);
        if (!cleared.ok) throw refusalError(cleared);
        return Promise.resolve(cleared.value);
      } catch (error) {
        return Promise.reject(asError(error));
      }
    },
    remoteLinks: (): Promise<
      ReadonlyMap<string, PipelineDefinitionRemoteLink>
    > => {
      try {
        const links = store.readStoredPipelineRemoteLinks();
        if (!links.ok) throw refusalError(links);
        return Promise.resolve(links.value);
      } catch (error) {
        return Promise.reject(asError(error));
      }
    },
  };
}
