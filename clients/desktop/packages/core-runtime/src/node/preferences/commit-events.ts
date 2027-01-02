import { createHash } from 'node:crypto';
import {
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_INVALIDATED_EVENT,
  CoreConfigCommittedPayloadSchema,
  CoreConfigInvalidatedPayloadSchema,
  type ConfigDocumentRevision,
  type CoreConfigInvalidatedPayload,
} from '@canopy/protocol/canopy-core/core';
import { stableStringify } from '@canopy/protocol/plans';
import type { CoreEventRecord } from '../../kernel/core-events-module';
import {
  createEventJournal,
  type EventJournal,
} from '../../kernel/event-journal';
import type {
  PreferencesChange,
  PreferencesRepositoryHooks,
} from './repository';

export function configDocumentRevision(record: object): ConfigDocumentRevision {
  const digest = createHash('sha256')
    .update(stableStringify(record), 'utf8')
    .digest('hex');
  return `sha256:${digest}`;
}

export function changedConfigKeys(previous: object, next: object): string[] {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return [...keys]
    .filter(
      (key) =>
        stableStringify(Reflect.get(previous, key)) !==
        stableStringify(Reflect.get(next, key)),
    )
    .sort();
}

export interface ConfigCommitEventsOptions {
  readonly epoch: string;
  readonly journal?: EventJournal<CoreEventRecord>;
  readonly maxEntries?: number;
  readonly now?: () => Date;
}

export interface ConfigCommitEvents {
  readonly journal: EventJournal<CoreEventRecord>;
  committed(change: PreferencesChange<object>, publishedBy?: string): void;
  invalidated(
    reason: CoreConfigInvalidatedPayload['reason'],
    commits?: readonly string[],
  ): void;
  writesOpened(): void;
  readonly hooks: Pick<
    PreferencesRepositoryHooks<object>,
    'onSaveOutcomeUnknown' | 'onRecovered' | 'onProvisionalResolved'
  >;
}

export function createConfigCommitEvents(
  options: ConfigCommitEventsOptions,
): ConfigCommitEvents {
  const now = options.now ?? ((): Date => new Date());
  const journal =
    options.journal ??
    createEventJournal<CoreEventRecord>({
      epoch: options.epoch,
      maxEntries: options.maxEntries,
    });
  let sequence = 0;
  const append = (payload: CoreConfigInvalidatedPayload): void => {
    journal.append({
      name: CORE_CONFIG_INVALIDATED_EVENT,
      scope: {},
      occurredAt: now().toISOString(),
      payload: CoreConfigInvalidatedPayloadSchema.parse(payload),
    });
  };
  const invalidated: ConfigCommitEvents['invalidated'] = (reason, commits) =>
    append({
      reason,
      ...(commits && commits.length > 0 && { commits: [...commits] }),
    });
  return {
    journal,
    committed({ previous, next }, publishedBy): void {
      const previousRevision = configDocumentRevision(previous);
      const revision = configDocumentRevision(next);
      if (previousRevision === revision) return;
      sequence += 1;
      const commit = `config:${sequence}`;
      const payload = CoreConfigCommittedPayloadSchema.safeParse({
        commit,
        previousRevision,
        revision,
        keys: changedConfigKeys(previous, next),
        ...(publishedBy !== undefined && { publishedBy }),
      });
      if (!payload.success) {
        invalidated('uncertain', [commit]);
        return;
      }
      journal.append({
        name: CORE_CONFIG_COMMITTED_EVENT,
        scope: {},
        occurredAt: now().toISOString(),
        payload: payload.data,
      });
    },
    invalidated,
    writesOpened: () => append({ reason: 'recovered', writesOpened: true }),
    hooks: {
      onSaveOutcomeUnknown: (): void => invalidated('uncertain'),
      onRecovered: (): void => invalidated('recovered'),
      onProvisionalResolved: (): void => invalidated('recovered'),
    },
  };
}
