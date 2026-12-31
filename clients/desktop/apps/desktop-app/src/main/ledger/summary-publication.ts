import {
  LEDGER_LIMITS,
  type LedgerAuthorDetails,
  type LedgerContainer,
  type LedgerPublishSummaryParams,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  WorktreeSummaryProvenance,
  WorktreeSummarySnapshot,
} from '@canopy/desktop-shared/types';
import type { WorktreeSummaryWriteAbortReason } from '../lib/worktree-summary-persistence';
import { getFeatureFlagService } from '../feature-flags';
import { getObservabilityService } from '../observability';
import { resolveDesktopLedgerScope } from './core-ledger-adapter';
import { resolveLedgerContainerCreatedAt } from './scope-bindings';
import {
  listLedgerPublishedKeysOnDaemon,
  publishLedgerSummaryOnDaemon,
} from './daemon-ledger-lifecycle-route';
import { ledgerContainerForViewScope } from './view-scope';

const ELLIPSIS = '…';

export interface SummaryPublicationHost {
  readonly isEnabled: () => boolean;
  readonly publish: typeof publishLedgerSummaryOnDaemon;
  readonly container: (
    projectId: string,
    worktreeId: string,
  ) => LedgerContainer | null;
  readonly containerCreatedAt: (
    container: LedgerContainer,
  ) => Promise<string | null>;
  readonly ledgerId: (
    container: LedgerContainer,
    containerCreatedAt: string,
  ) => Promise<string>;
  readonly publishedKeys: (
    ledgerId: string,
    keys: readonly string[],
  ) => Promise<string[]>;
  readonly recordGap: (reason: string) => void;
}

function isLedgerFlagEnabled(): boolean {
  try {
    return getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key,
    );
  } catch {
    return false;
  }
}

export function summaryLedgerContainer(
  projectId: string,
  worktreeId: string,
): LedgerContainer | null {
  return ledgerContainerForViewScope({ projectId, worktreeId });
}

export const DESKTOP_SUMMARY_PUBLICATION_HOST: SummaryPublicationHost = {
  isEnabled: isLedgerFlagEnabled,
  publish: publishLedgerSummaryOnDaemon,
  container: summaryLedgerContainer,
  containerCreatedAt: (container): Promise<string | null> =>
    resolveLedgerContainerCreatedAt(container),
  ledgerId: async (container, containerCreatedAt): Promise<string> =>
    (await resolveDesktopLedgerScope(container, containerCreatedAt)).ledgerId,
  publishedKeys: (ledgerId, keys): Promise<string[]> =>
    listLedgerPublishedKeysOnDaemon(ledgerId, keys),
  recordGap: (reason): void =>
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'ledger_summary_publication_gap',
      reason,
    }),
};

export function summaryPublicationKey(
  ledgerId: string,
  snapshotId: string,
): string {
  return `summary:${ledgerId}:${snapshotId}`;
}

export type PublishableSummarySnapshot = WorktreeSummarySnapshot & {
  readonly provenance: WorktreeSummaryProvenance & {
    readonly ledgerPublishable: true;
  };
};

export function isPublishableSummarySnapshot(
  snapshot: WorktreeSummarySnapshot,
): snapshot is PublishableSummarySnapshot {
  return snapshot.provenance?.ledgerPublishable === true;
}

function withoutControlCharacters(
  value: string,
  allowLineBreaks: boolean,
): string {
  let text = '';
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    const isControl =
      codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
    const isLineBreak =
      codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d;
    text += isControl && !(allowLineBreaks && isLineBreak) ? ' ' : character;
  }
  return text;
}

function boundedField(
  value: string,
  limit: number,
  allowLineBreaks: boolean,
): { readonly text: string; readonly truncated: boolean } {
  const text = withoutControlCharacters(value, allowLineBreaks).trim();
  const codePoints = Array.from(text);
  if (codePoints.length <= limit) return { text, truncated: false };
  return {
    text: `${codePoints
      .slice(0, limit - ELLIPSIS.length)
      .join('')
      .trimEnd()}${ELLIPSIS}`,
    truncated: true,
  };
}

export function projectSummaryForLedger(
  snapshot: PublishableSummarySnapshot,
): LedgerPublishSummaryParams {
  const { summary, provenance } = snapshot;
  const title = boundedField(
    summary.title,
    LEDGER_LIMITS.titleMaxCodePoints,
    false,
  );
  const content = boundedField(
    summary.description,
    LEDGER_LIMITS.contentMaxCodePoints,
    true,
  );
  const highlights = summary.highlights
    .map((highlight) =>
      boundedField(highlight, LEDGER_LIMITS.highlightMaxCodePoints, false),
    )
    .filter((highlight) => highlight.text.length > 0);
  const kept = highlights.slice(0, LEDGER_LIMITS.highlightsMax);
  const sourceTruncated =
    title.truncated ||
    content.truncated ||
    highlights.length > kept.length ||
    kept.some((highlight) => highlight.truncated);
  return {
    snapshotId: snapshot.snapshotId,
    generationId: provenance.generationId,
    title: title.text,
    content: content.text,
    ...(kept.length > 0
      ? { highlights: kept.map((highlight) => highlight.text) }
      : {}),
    sourceTruncated,
    ...(provenance.observedTaskKey !== null &&
    Array.from(provenance.observedTaskKey).length <=
      LEDGER_LIMITS.opaqueIdMaxCodePoints
      ? { observedTaskId: provenance.observedTaskKey }
      : {}),
  };
}

function boundedSetting(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return Array.from(trimmed)
    .slice(0, LEDGER_LIMITS.settingMaxCodePoints)
    .join('');
}

function helperAuthorDetails(
  provenance: WorktreeSummaryProvenance,
): LedgerAuthorDetails {
  return {
    harness: boundedSetting(provenance.harness),
    model: boundedSetting(provenance.model),
    thinkingEffort: boundedSetting(provenance.thinkingEffort),
    mode: null,
    pipelineExecutionId: null,
    settingsRevision: null,
    unavailableReason: null,
  };
}

export function isSummaryScopePublishable(scope: SummaryScope): boolean {
  return (
    DESKTOP_SUMMARY_PUBLICATION_HOST.isEnabled() &&
    DESKTOP_SUMMARY_PUBLICATION_HOST.container(
      scope.projectId,
      scope.worktreeId,
    ) !== null
  );
}

export type SummaryPublicationOutcome =
  | 'published'
  | 'unavailable'
  | 'failed'
  | 'rejected';

function isPermanentRejection(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'invalid_argument'
  );
}

export interface SummaryScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface SummaryScopeLedger {
  readonly container: LedgerContainer;
  readonly containerCreatedAt: string;
  readonly ledgerId: string;
}

export async function resolveSummaryScopeLedger(
  scope: SummaryScope,
): Promise<SummaryScopeLedger | null> {
  if (!DESKTOP_SUMMARY_PUBLICATION_HOST.isEnabled()) return null;
  const container = DESKTOP_SUMMARY_PUBLICATION_HOST.container(
    scope.projectId,
    scope.worktreeId,
  );
  if (container === null) return null;
  const containerCreatedAt =
    await DESKTOP_SUMMARY_PUBLICATION_HOST.containerCreatedAt(container);
  if (containerCreatedAt === null) return null;
  const ledgerId = await DESKTOP_SUMMARY_PUBLICATION_HOST.ledgerId(
    container,
    containerCreatedAt,
  );
  return { container, containerCreatedAt, ledgerId };
}

const inFlight = new Map<string, Promise<SummaryPublicationOutcome>>();

export function publishResolvedSummarySnapshot(
  scopeLedger: SummaryScopeLedger,
  snapshot: PublishableSummarySnapshot,
): Promise<SummaryPublicationOutcome> {
  const key = summaryPublicationKey(scopeLedger.ledgerId, snapshot.snapshotId);
  const running = inFlight.get(key);
  if (running !== undefined) return running;
  const attempt = publishOnce(scopeLedger, snapshot, key).finally((): void => {
    if (inFlight.get(key) === attempt) inFlight.delete(key);
  });
  inFlight.set(key, attempt);
  return attempt;
}

async function publishOnce(
  scopeLedger: SummaryScopeLedger,
  snapshot: PublishableSummarySnapshot,
  idempotencyKey: string,
): Promise<SummaryPublicationOutcome> {
  if (!DESKTOP_SUMMARY_PUBLICATION_HOST.isEnabled()) return 'unavailable';
  try {
    await DESKTOP_SUMMARY_PUBLICATION_HOST.publish(
      {
        container: scopeLedger.container,
        containerCreatedAt: scopeLedger.containerCreatedAt,
      },
      helperAuthorDetails(snapshot.provenance),
      projectSummaryForLedger(snapshot),
      idempotencyKey,
    );
    return 'published';
  } catch (error) {
    return isPermanentRejection(error) ? 'rejected' : 'failed';
  }
}

export function reportReplacedSummaryFile(scope: SummaryScope): void {
  if (isSummaryScopePublishable(scope)) {
    DESKTOP_SUMMARY_PUBLICATION_HOST.recordGap('journal_replaced: 1');
  }
}

export function reportAbortedSummaryWrite(
  scope: SummaryScope,
  reason: WorktreeSummaryWriteAbortReason,
): void {
  if (isSummaryScopePublishable(scope)) {
    DESKTOP_SUMMARY_PUBLICATION_HOST.recordGap(`journal_${reason}: 1`);
  }
}

export function reportInvalidSummarySnapshots(
  scope: SummaryScope,
  count: number,
): void {
  if (count > 0 && isSummaryScopePublishable(scope)) {
    DESKTOP_SUMMARY_PUBLICATION_HOST.recordGap(
      `journal_entries_dropped: ${String(count)}`,
    );
  }
}

async function reportUnpublishedSnapshots(
  scope: SummaryScope,
  snapshotIds: readonly string[],
  reason: 'aged_out' | 'provenance_stripped',
): Promise<void> {
  if (snapshotIds.length === 0) return;
  try {
    const scopeLedger = await resolveSummaryScopeLedger(scope);
    if (scopeLedger === null) {
      if (
        DESKTOP_SUMMARY_PUBLICATION_HOST.container(
          scope.projectId,
          scope.worktreeId,
        ) !== null
      ) {
        DESKTOP_SUMMARY_PUBLICATION_HOST.recordGap(
          `${reason}_unverified: ${String(snapshotIds.length)}`,
        );
      }
      return;
    }
    const keys = snapshotIds.map((snapshotId) =>
      summaryPublicationKey(scopeLedger.ledgerId, snapshotId),
    );
    const published = new Set(
      await DESKTOP_SUMMARY_PUBLICATION_HOST.publishedKeys(
        scopeLedger.ledgerId,
        keys,
      ),
    );
    const missing = keys.filter((key) => !published.has(key)).length;
    if (missing > 0)
      DESKTOP_SUMMARY_PUBLICATION_HOST.recordGap(
        `${reason}: ${String(missing)}`,
      );
  } catch {
    DESKTOP_SUMMARY_PUBLICATION_HOST.recordGap(
      `${reason}_unverified: ${String(snapshotIds.length)}`,
    );
  }
}

export async function reportDroppedSummarySnapshots(
  scope: SummaryScope,
  snapshotIds: readonly string[],
): Promise<void> {
  await reportUnpublishedSnapshots(scope, snapshotIds, 'aged_out');
}

export async function reportStrippedSummaryProvenance(
  scope: SummaryScope,
  snapshotIds: readonly string[],
): Promise<void> {
  await reportUnpublishedSnapshots(scope, snapshotIds, 'provenance_stripped');
}
