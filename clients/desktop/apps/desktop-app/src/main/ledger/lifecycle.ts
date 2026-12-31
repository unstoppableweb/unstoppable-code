import type { ArchivedContainerManifest } from '@canopy/core-runtime/node/ledger/host-ports';
import type {
  LedgerContainerArchivedOptions,
  LedgerContainerIncarnation,
  LedgerIntentRecording,
  LedgerIntentRecordOptions,
  LedgerStartupPassOutcome,
  LedgerWorkspaceCapture,
} from '@canopy/core-runtime/node/ledger/lifecycle';
import type { LedgerLifecycleNotice } from '@canopy/protocol/canopy-core';
import { statLedgerDatabaseOnDaemon } from './daemon-ledger-route';
import {
  captureLedgerWorkspaceOnDaemon,
  reconcileLedgerOnDaemon,
  recordLedgerIntentOnDaemon,
  sendLedgerNoticeToDaemon,
} from './daemon-ledger-lifecycle-route';

export type {
  LedgerContainerArchivedOptions,
  LedgerContainerIncarnation,
  LedgerIntentRecording,
  LedgerIntentRecordOptions,
  LedgerStartupPassOutcome,
  LedgerWorkspaceCapture,
};

export const LEDGER_INTENT_REFUSING_WAIT_MS = 5_000;
const DAEMON_WAIT_MS = 2_000;
const DEFAULT_INTENT_WAIT_MS = 500;

function within<T>(promise: Promise<T>, fallback: T, ms: number): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => resolve(value),
      () => resolve(fallback),
    );
    void promise.finally(() => clearTimeout(timer)).catch(() => undefined);
  });
}

let notices: Promise<void> = Promise.resolve();

function notify(notice: LedgerLifecycleNotice): void {
  notices = notices.then(() =>
    sendLedgerNoticeToDaemon(notice).catch((): void => undefined),
  );
}

const incarnation = ({
  container,
  containerCreatedAt,
}: LedgerContainerIncarnation): LedgerContainerIncarnation => ({
  container,
  containerCreatedAt,
});

export function notifyLedgerContainerArchived(
  archived: LedgerContainerIncarnation,
  { retained }: LedgerContainerArchivedOptions,
): void {
  notify({ kind: 'archived', incarnation: incarnation(archived), retained });
}

export function notifyLedgerContainerRestored(
  archived: LedgerContainerIncarnation,
  restored: LedgerContainerIncarnation,
): void {
  notify({
    kind: 'restored',
    archived: incarnation(archived),
    restored: incarnation(restored),
  });
}

export function notifyLedgerContainerMoved(
  from: LedgerContainerIncarnation,
  to: LedgerContainerIncarnation,
): void {
  notify({ kind: 'moved', from: incarnation(from), to: incarnation(to) });
}

export function discardLedgerMoveIntent(
  from: LedgerContainerIncarnation,
  to: LedgerContainerIncarnation,
): void {
  notify({
    kind: 'moveDiscarded',
    from: incarnation(from),
    to: incarnation(to),
  });
}

export function notifyLedgerContainerPurged(
  purged: LedgerContainerIncarnation,
): void {
  notify({ kind: 'purged', incarnation: incarnation(purged) });
}

export function notifyLedgerWorkspaceDeleted(
  capture: LedgerWorkspaceCapture | null,
): void {
  if (capture === null) return;
  notify({
    kind: 'workspaceDeleted',
    capture: { incarnations: capture.incarnations.map(incarnation) },
  });
}

async function recordIntent(
  kind: 'rebind' | 'move',
  from: LedgerContainerIncarnation,
  to: LedgerContainerIncarnation,
  waitMs: number | undefined,
): Promise<LedgerIntentRecording> {
  await notices;
  return within(
    recordLedgerIntentOnDaemon(
      kind,
      incarnation(from),
      incarnation(to),
      waitMs,
    ),
    'not_durable',
    (waitMs ?? DEFAULT_INTENT_WAIT_MS) + DAEMON_WAIT_MS,
  );
}

export function recordLedgerRestoreIntent(
  archived: LedgerContainerIncarnation,
  restored: LedgerContainerIncarnation,
  options: LedgerIntentRecordOptions = {},
): Promise<LedgerIntentRecording> {
  return recordIntent('rebind', archived, restored, options.waitMs);
}

export function recordLedgerMoveIntent(
  from: LedgerContainerIncarnation,
  to: LedgerContainerIncarnation,
  options: LedgerIntentRecordOptions = {},
): Promise<LedgerIntentRecording> {
  return recordIntent('move', from, to, options.waitMs);
}

export function captureLedgerWorkspaceIncarnations(
  workspaceId: string,
  archivedManifests: readonly ArchivedContainerManifest[],
): Promise<LedgerWorkspaceCapture | null> {
  return within(
    captureLedgerWorkspaceOnDaemon({
      workspaceId,
      archivedManifests: archivedManifests.map((manifest) => ({
        kind: manifest.kind,
        id: manifest.id,
        projectId: manifest.projectId,
        createdAt: manifest.createdAt,
        ...(manifest.originalWorktree && {
          originalWorktree: {
            uuid: manifest.originalWorktree.uuid,
            ...(manifest.originalWorktree.storageKey !== undefined && {
              storageKey: manifest.originalWorktree.storageKey,
            }),
          },
        }),
        ...(manifest.restoredTo && {
          restoredTo: {
            kind: manifest.restoredTo.kind,
            id: manifest.restoredTo.id,
            ...(manifest.restoredTo.createdAt !== undefined && {
              createdAt: manifest.restoredTo.createdAt,
            }),
          },
        }),
      })),
    }),
    null,
    DAEMON_WAIT_MS,
  );
}

export function ledgerDatabaseMayExist(): Promise<boolean> {
  return within(
    statLedgerDatabaseOnDaemon().then((stat) => stat.isFile()),
    true,
    DAEMON_WAIT_MS,
  );
}

export function reconcileLedgerScopesAtStartup(): Promise<LedgerStartupPassOutcome> {
  return reconcileLedgerOnDaemon().catch(
    (): LedgerStartupPassOutcome => 'incomplete',
  );
}

export function whenLedgerLifecycleIdle(): Promise<void> {
  return notices;
}
