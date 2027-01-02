import { readdir } from 'node:fs/promises';
import { LEDGER_RECEIPT_KEYS_MAX } from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { getWorkspaceSummariesDir } from '../lib/paths';
import { listRegisteredWorkspaceIds } from '../lib/workspace-registry';
import { readWorktreeSummaryFile } from '../lib/worktree-summary-persistence';
import { isSafeLedgerContainerId } from '@canopy/core-runtime/node/ledger/lifecycle-containers';
import { worktreeIdForStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  DESKTOP_SUMMARY_PUBLICATION_HOST,
  isPublishableSummarySnapshot,
  publishResolvedSummarySnapshot,
  resolveSummaryScopeLedger,
  summaryPublicationKey,
  type PublishableSummarySnapshot,
  type SummaryScope,
} from './summary-publication';

async function listDesktopSummaryScopes(): Promise<SummaryScope[]> {
  const scopes: SummaryScope[] = [];
  for (const projectId of [
    ...listRegisteredWorkspaceIds(),
    APP_ADVISOR_PROJECT_ID,
  ]) {
    let names: string[];
    try {
      names = await readdir(getWorkspaceSummariesDir(projectId));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const storageKey = name.slice(0, -'.json'.length);
      const worktreeId = worktreeIdForStorageKey(projectId, storageKey);
      if (isSafeLedgerContainerId(worktreeId)) {
        scopes.push({ projectId, worktreeId });
      }
    }
  }
  return scopes;
}

async function readPublishedKeys(
  ledgerId: string,
  keys: readonly string[],
): Promise<Set<string>> {
  const published = new Set<string>();
  for (let start = 0; start < keys.length; start += LEDGER_RECEIPT_KEYS_MAX) {
    const page = keys.slice(start, start + LEDGER_RECEIPT_KEYS_MAX);
    for (const key of await DESKTOP_SUMMARY_PUBLICATION_HOST.publishedKeys(
      ledgerId,
      page,
    )) {
      published.add(key);
    }
  }
  return published;
}

async function publishInOrder(
  scope: SummaryScope,
  snapshots: readonly PublishableSummarySnapshot[],
): Promise<void> {
  const scopeLedger = await resolveSummaryScopeLedger(scope);
  if (scopeLedger === null) return;
  const keys = snapshots.map((snapshot) =>
    summaryPublicationKey(scopeLedger.ledgerId, snapshot.snapshotId),
  );
  const published = await readPublishedKeys(scopeLedger.ledgerId, keys);
  const unpublished = snapshots.filter(
    (_snapshot, index) => !published.has(keys[index] ?? ''),
  );
  let rejected = 0;
  for (const snapshot of unpublished) {
    const outcome = await publishResolvedSummarySnapshot(scopeLedger, snapshot);
    if (outcome === 'rejected') {
      rejected += 1;
    } else if (outcome !== 'published') {
      break;
    }
  }
  if (rejected > 0)
    DESKTOP_SUMMARY_PUBLICATION_HOST.recordGap(`rejected: ${String(rejected)}`);
}

export async function publishPendingSummarySnapshots(
  scope: SummaryScope,
): Promise<void> {
  try {
    if (!DESKTOP_SUMMARY_PUBLICATION_HOST.isEnabled()) return;
    const file = await readWorktreeSummaryFile(
      scope.projectId,
      scope.worktreeId,
    );
    const snapshots = (file?.history ?? []).filter(
      isPublishableSummarySnapshot,
    );
    if (snapshots.length > 0) await publishInOrder(scope, snapshots);
  } catch {}
}

export async function reconcileSummaryPublications(): Promise<void> {
  if (!DESKTOP_SUMMARY_PUBLICATION_HOST.isEnabled()) return;
  let scopes: SummaryScope[];
  try {
    scopes = await listDesktopSummaryScopes();
  } catch {
    return;
  }
  for (const scope of scopes) await publishPendingSummarySnapshots(scope);
}
