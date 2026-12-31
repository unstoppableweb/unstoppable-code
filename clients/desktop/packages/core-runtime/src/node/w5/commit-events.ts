import { isAbsolute, relative, sep } from 'node:path';
import {
  CORE_WORKSPACE_COMMITTED_EVENT,
  CORE_WORKSPACE_INVALIDATED_EVENT,
  CoreWorkspaceCommittedPayloadSchema,
  CoreWorkspaceInvalidatedPayloadSchema,
  type CanopyJsonValue,
  type CanopyWorkspaceScope,
  type CoreWorkspaceCommittedPayload,
} from '@canopy/protocol/canopy-core';
import type { CoreEventRecord } from '../../kernel/core-events-module';
import {
  createEventJournal,
  type EventJournal,
} from '../../kernel/event-journal';
import {
  isW5CaptureWorkspaceId,
  type W5CaptureFile,
} from './commit-log/capture-contract';
import type { W5CommitRequest } from './commit-log/commit-log';
import { W5CommitLogError, W5CommitRefusedError } from './commit-log/errors';
import type {
  W5CommitOutcome,
  W5HostRecoveryReport,
} from './commit-log/worker-contract';
import {
  w5ResourceKey,
  type W5CommitLogHostPort,
  type W5StoreDecision,
} from './commit-log-file-store';
import { W5CommitLogHostError } from './commit-log-host';

export type W5CommitEventHost = W5CommitLogHostPort & {
  readonly recoveredWorker?: number;
  onWorkerExit?(listener: () => void): () => void;
};

export interface W5CommitAttribution {
  readonly publishedBy?: string;
}

export type W5CommitInvalidationCause =
  | 'worker-exit'
  | 'recovered'
  | 'uncertain'
  | 'conflict'
  | 'recovery-required'
  | 'out-of-order';

export type W5CommitObservation =
  | {
      readonly kind: 'decision';
      readonly request: W5CommitRequest;
      readonly outcome: W5StoreDecision['outcome'];
    }
  | { readonly kind: 'invalidated'; readonly cause: W5CommitInvalidationCause };

export interface W5CommitEventSource {
  readonly journal: EventJournal<CoreEventRecord>;
  port(attribution?: W5CommitAttribution): W5CommitLogHostPort;
  observe(listener: (observation: W5CommitObservation) => void): () => void;
}

export interface W5CommitEventSourceOptions {
  readonly host: W5CommitEventHost;
  readonly epoch: string;
  readonly maxEntries?: number;
  readonly now?: () => Date;
}

type CommittedChange = CoreWorkspaceCommittedPayload['changes'][number];
type CommittedFile = NonNullable<
  CoreWorkspaceCommittedPayload['files']
>[number];

const CHANGE_KINDS = {
  workspaces: 'index',
  workspace: 'workspace',
  worktrees: 'worktreeList',
  worktree: 'worktree',
} as const;

export function classifyW5CommitFile(
  root: string,
  path: string,
): W5CaptureFile | null {
  const inside = relative(root, path);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside))
    return null;
  const parts = inside.split(sep);
  if (parts.length === 1) {
    if (parts[0] === 'index.json') return { kind: 'index' };
    if (parts[0] === 'index.json.bak') return { kind: 'index-backup' };
    return null;
  }
  const [workspaceId, file] = parts;
  if (parts.length !== 2 || !isW5CaptureWorkspaceId(workspaceId)) return null;
  if (file === 'workspace.json') return { kind: 'manifest', workspaceId };
  if (file === 'worktrees.json') return { kind: 'worktrees', workspaceId };
  return null;
}

function isCertainFailure(error: unknown): boolean {
  if (error instanceof W5CommitRefusedError) return true;
  if (error instanceof W5CommitLogError) return true;
  return (
    error instanceof W5CommitLogHostError && error.reason !== 'outcome-unknown'
  );
}

export function createW5CommitEventSource(
  options: W5CommitEventSourceOptions,
): W5CommitEventSource {
  const { host } = options;
  const now = options.now ?? ((): Date => new Date());
  const journal = createEventJournal<CoreEventRecord>({
    epoch: options.epoch,
    maxEntries: options.maxEntries,
  });
  let lastCommitId = 0;
  let observedWorker = Math.max(host.recoveredWorker ?? 0, 1);

  const append = (
    name: string,
    scope: CanopyWorkspaceScope,
    payload: Readonly<Record<string, CanopyJsonValue>>,
  ): void => {
    journal.append({ name, scope, occurredAt: now().toISOString(), payload });
  };
  const observers = new Set<(observation: W5CommitObservation) => void>();
  const notify = (observation: W5CommitObservation): void => {
    for (const observer of Array.from(observers))
      try {
        observer(observation);
      } catch {}
  };
  const invalidate = (
    cause: W5CommitInvalidationCause,
    commits?: readonly string[],
  ): void => {
    notify({ kind: 'invalidated', cause });
    append(
      CORE_WORKSPACE_INVALIDATED_EVENT,
      {},
      CoreWorkspaceInvalidatedPayloadSchema.parse({
        reason: cause === 'recovered' ? 'recovered' : 'uncertain',
        ...(commits && commits.length > 0 && { commits }),
      }),
    );
  };
  host.onWorkerExit?.(() => invalidate('worker-exit'));
  const noteWorker = (report?: W5HostRecoveryReport): void => {
    const recovered = host.recoveredWorker;
    if (recovered === undefined || recovered <= observedWorker) return;
    const proof = recovered === observedWorker + 1 ? report : undefined;
    observedWorker = recovered;
    if (proof && proof.applied.length === 0) return;
    invalidate(
      'recovered',
      proof?.applied.map((commitId) => `w5:${commitId}`),
    );
  };

  const committed = (
    request: W5CommitRequest,
    outcome: Extract<W5CommitOutcome, { status: 'applied' }>,
    attribution: W5CommitAttribution,
  ): void => {
    const commit = `w5:${outcome.commitId}`;
    if (outcome.commitId <= lastCommitId) {
      invalidate('out-of-order', [commit]);
      return;
    }
    lastCommitId = outcome.commitId;
    const workspaces = new Set<string>();
    const changes: CommittedChange[] = [];
    const seen = new Set<string>();
    for (const resource of request.advance) {
      const key = w5ResourceKey(resource);
      const revision = outcome.revisions[key];
      if (seen.has(key) || revision === undefined) continue;
      seen.add(key);
      const change: CommittedChange = {
        kind: CHANGE_KINDS[resource.kind],
        revision,
      };
      if (resource.kind !== 'workspaces') {
        change.workspaceId = resource.workspaceId;
        workspaces.add(resource.workspaceId);
      }
      if (resource.kind === 'worktree') change.worktreeId = resource.worktreeId;
      changes.push(change);
    }
    const files: CommittedFile[] = [];
    for (const { path } of request.files) {
      const file = classifyW5CommitFile(host.root, path);
      if (!file) continue;
      files.push({ ...file });
      if ('workspaceId' in file) workspaces.add(file.workspaceId);
    }
    const payload = CoreWorkspaceCommittedPayloadSchema.safeParse({
      commit,
      changes,
      files,
      ...(attribution.publishedBy !== undefined && {
        publishedBy: attribution.publishedBy,
      }),
    });
    if (!payload.success) {
      invalidate('uncertain', [commit]);
      return;
    }
    const [only] = workspaces;
    append(
      CORE_WORKSPACE_COMMITTED_EVENT,
      workspaces.size === 1 && only !== undefined ? { workspaceId: only } : {},
      payload.data,
    );
  };

  const views = new Map<string, W5CommitLogHostPort>();
  const view = (attribution: W5CommitAttribution): W5CommitLogHostPort => {
    const observe = <T>(call: Promise<T>): Promise<T> =>
      call.then(
        (result) => {
          noteWorker();
          return result;
        },
        (error: unknown) => {
          noteWorker();
          throw error;
        },
      );
    return {
      root: host.root,
      commitQueueKey: host.commitQueueKey ?? host,
      recoveryReport: () =>
        host.recoveryReport().then(
          (report) => {
            noteWorker(report);
            return report;
          },
          (error: unknown) => {
            noteWorker();
            throw error;
          },
        ),
      commit: (request) =>
        host.commit(request).then(
          (outcome) => {
            noteWorker();
            notify({ kind: 'decision', request, outcome });
            if (outcome.status === 'applied')
              committed(request, outcome, attribution);
            else if (
              outcome.status === 'recovery-required' ||
              outcome.status === 'conflict'
            )
              invalidate(outcome.status, [`w5:${outcome.commitId}`]);
            return outcome;
          },
          (error: unknown) => {
            noteWorker();
            const maybeCommitted = !isCertainFailure(error);
            notify({
              kind: 'decision',
              request,
              outcome: { status: 'failed', maybeCommitted },
            });
            if (maybeCommitted) invalidate('uncertain');
            throw error;
          },
        ),
      lookupReceipt: (receipt) => observe(host.lookupReceipt(receipt)),
      reserve: (input) => observe(host.reserve(input)),
      updateReservationDiagnostics: (reservationId, diagnostics) =>
        observe(host.updateReservationDiagnostics(reservationId, diagnostics)),
      releaseReservation: (reservationId) =>
        observe(host.releaseReservation(reservationId)),
      markReservationRecoveryRequired: (reservationId, diagnostics) =>
        observe(
          host.markReservationRecoveryRequired(reservationId, diagnostics),
        ),
      revision: (...args) => observe(host.revision(...args)),
      capture: (request, signal, options) =>
        observe(host.capture(request, signal, options)),
    };
  };

  return {
    journal,
    port(attribution = {}): W5CommitLogHostPort {
      const key = attribution.publishedBy ?? '';
      const existing = views.get(key);
      if (existing) return existing;
      const created = view(attribution);
      views.set(key, created);
      return created;
    },
    observe(listener): () => void {
      observers.add(listener);
      return () => {
        observers.delete(listener);
      };
    },
  };
}
