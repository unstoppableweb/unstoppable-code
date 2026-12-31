import { createHash } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { CorePipelineDefinitionReplayControls } from '@canopy/core-runtime/node/pipeline';
import {
  isPreferencesEnablementChainUnbroken,
  type ExpectedEnablementGeneration,
  type PreferencesEnablementSnapshot,
} from '@canopy/core-runtime/node/preferences';
import {
  inspectStoredPipelineDocument,
  readStoredPipelineDocument,
  type StoredPipelineDocumentState,
  type StoredPipelineWriteResult,
} from '@canopy/execution-engine/pipelines/store';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { peekDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import type * as Dispatch from '../canopy-runtime/pipeline-definition-dispatch';
import {
  createDirectoryDurably,
  syncDirectory,
  writeFileAtomically,
} from '../lib/atomic-file';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, getPipelineUpsertIntentsDir } from '../lib/paths';
import {
  readPreferencesEnablementSnapshot,
  registerPipelineEnablementChangeObserver,
} from '../lib/preferences-store';
import { isErrnoException, isRecord } from '../lib/type-guards';
import {
  getWorkflowChatRegistry,
  type DraftWorkflowState,
  type WorkflowChatRegistry,
} from '../pipeline-editor/workflow-chat-registry';
import {
  getWorkflowSealedStorage,
  isWorkflowSealedEnvelope,
  WorkflowSealedStorageError,
  type WorkflowSealedStorage,
} from '../pipeline-editor/workflow-sealed-storage';
import { recordPipelineEnabledIfUnbroken } from './pipeline-enablement-commit';
import { withPipelineScheduleGuard } from './pipeline-schedule-guard';
import {
  confirmCommittedUserPipelineOwnerDurable,
  type ConfirmCommittedUserPipelineOwnerResult,
} from './pipeline-local-metadata-store';

const HEX_64 = /^[0-9a-f]{64}$/;
const INTENT_FILE_RE = /^([0-9a-f]{64})\.cwfenc$/;
const INTENT_AAD_PURPOSE = 'pipeline-upsert-intent';
const INTENT_VERSION = 1;

export interface PipelineUpsertIntent {
  readonly version: 1;
  readonly callerKey: string;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly kind: 'create' | 'update';
  readonly definitionId: string;
  readonly draftKey?: string;
  readonly owner: string;
  readonly baseRevision: number | null;
  readonly targetRevision: number;
  readonly commitToken: string;
  readonly contentSha256: string;
  readonly checksum: string;
  readonly previousBytes: string | null;
  readonly desiredEnabled?: boolean;
  readonly previousEnabled: boolean;
  readonly expectedPreferences: ExpectedEnablementGeneration;
  readonly enablementSuperseded?: boolean;
  readonly createdAt: string;
}

export type PipelineUpsertRecoveryOutcome =
  | {
      readonly kind: 'committed';
      readonly definitionId: string;
      readonly revision: number;
      readonly checksum: string;
      readonly enabled: boolean;
      readonly intent: PipelineUpsertIntent;
    }
  | {
      readonly kind: 'conflict';
      readonly definitionId: string;
      readonly baseRevision: number;
      readonly observedRevision: number;
      readonly intent: PipelineUpsertIntent;
    }
  | {
      readonly kind: 'not_committed';
      readonly restoredPreviousBytes: boolean;
      readonly intent: PipelineUpsertIntent;
    }
  | {
      readonly kind: 'unresolved';
      readonly callerKey: string;
      readonly reason:
        | 'unreadable_intent'
        | 'definition_unreadable'
        | 'owner_unconfirmed'
        | 'preferences_unreadable'
        | 'enablement_failed'
        | 'replay_unavailable'
        | 'replay_unconfirmed'
        | 'registry_failed'
        | 'restore_failed'
        | 'cleanup_failed'
        | 'intent_changed';
      readonly intent?: PipelineUpsertIntent;
    };

interface PipelineUpsertIntentStoreDependencies {
  readonly intentsDir: () => string;
  readonly dataDir: () => string;
  readonly storage: () => WorkflowSealedStorage;
  readonly inspectDocument: (id: string) => StoredPipelineDocumentState;
  readonly restoreDocumentBytes: (
    id: string,
    expectedRevision: number,
    expectedInterruptedSha256: string,
    previousBytes: string,
    idempotencyKey: string,
  ) => Promise<StoredPipelineWriteResult<{ readonly restored: boolean }>>;
  readonly removeUnlistedDocument: (
    id: string,
    expectedSha256: string,
    idempotencyKey: string,
  ) => Promise<StoredPipelineWriteResult<{ readonly removed: boolean }>>;
  readonly confirmOwner: (
    pipelineId: string,
    owner: string,
  ) => ConfirmCommittedUserPipelineOwnerResult;
  readonly readPreferencesSnapshot: () => Promise<PreferencesEnablementSnapshot>;
  readonly applyEnabledIfUnbroken: (
    definitionId: string,
    enabled: boolean,
    expected: ExpectedEnablementGeneration,
  ) => Promise<{ readonly applied: boolean; readonly currentEnabled: boolean }>;
  readonly replays: () => CorePipelineDefinitionReplayControls | null;
  readonly registry: () => WorkflowChatRegistry;
}

export function sha256HexOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseExpectedPreferences(
  value: unknown,
): ExpectedEnablementGeneration | null {
  if (!isRecord(value)) return null;
  if (
    !isNonNegativeSafeInt(value.generation) ||
    (value.lastEnablementAwareGeneration !== null &&
      !isNonNegativeSafeInt(value.lastEnablementAwareGeneration)) ||
    typeof value.existed !== 'boolean'
  ) {
    return null;
  }
  return {
    generation: value.generation,
    lastEnablementAwareGeneration: value.lastEnablementAwareGeneration,
    existed: value.existed,
  };
}

function isFromNewerVersion(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.version === 'number' &&
    value.version > INTENT_VERSION
  );
}

function permanentOpenFailure(
  error: unknown,
): 'authentication_failed' | 'envelope_invalid' | null {
  return error instanceof WorkflowSealedStorageError &&
    (error.code === 'authentication_failed' ||
      error.code === 'envelope_invalid')
    ? error.code
    : null;
}

type SealedIntentRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ok'; readonly intent: PipelineUpsertIntent }
  | { readonly kind: 'unreadable'; readonly permanentCause?: string };

function parseUpsertIntent(
  value: unknown,
  expectedCallerKey: string,
): PipelineUpsertIntent | null {
  if (!isRecord(value) || value.version !== INTENT_VERSION) return null;
  if (
    typeof value.callerKey !== 'string' ||
    !HEX_64.test(value.callerKey) ||
    value.callerKey !== expectedCallerKey ||
    typeof value.idempotencyKey !== 'string' ||
    value.idempotencyKey.trim() === '' ||
    value.idempotencyKey.length > 256 ||
    typeof value.requestFingerprint !== 'string' ||
    !HEX_64.test(value.requestFingerprint) ||
    (value.kind !== 'create' && value.kind !== 'update') ||
    typeof value.definitionId !== 'string' ||
    value.definitionId.trim() === '' ||
    value.definitionId.length > 512 ||
    (value.draftKey !== undefined &&
      (typeof value.draftKey !== 'string' ||
        value.draftKey.trim() === '' ||
        value.draftKey.length > 256)) ||
    typeof value.owner !== 'string' ||
    typeof value.targetRevision !== 'number' ||
    !Number.isSafeInteger(value.targetRevision) ||
    value.targetRevision <= 0 ||
    typeof value.commitToken !== 'string' ||
    value.commitToken.trim() === '' ||
    value.commitToken.length > 256 ||
    typeof value.contentSha256 !== 'string' ||
    !HEX_64.test(value.contentSha256) ||
    typeof value.checksum !== 'string' ||
    value.checksum.trim() === '' ||
    value.checksum.length > 512 ||
    (value.previousBytes !== null && typeof value.previousBytes !== 'string') ||
    (value.desiredEnabled !== undefined &&
      typeof value.desiredEnabled !== 'boolean') ||
    typeof value.previousEnabled !== 'boolean' ||
    (value.enablementSuperseded !== undefined &&
      typeof value.enablementSuperseded !== 'boolean') ||
    typeof value.createdAt !== 'string' ||
    value.createdAt.trim() === ''
  ) {
    return null;
  }
  const ownerCtx = parseWorkspaceContext(value.owner);
  if (ownerCtx === null) return null;
  const expectedPreferences = parseExpectedPreferences(
    value.expectedPreferences,
  );
  if (!expectedPreferences) return null;
  let baseRevision: number | null;
  if (value.kind === 'create') {
    if (value.baseRevision !== null || value.targetRevision !== 1) return null;
    baseRevision = null;
  } else {
    if (
      !isNonNegativeSafeInt(value.baseRevision) ||
      value.targetRevision !== value.baseRevision + 1
    ) {
      return null;
    }
    baseRevision = value.baseRevision;
  }
  return {
    version: 1,
    callerKey: value.callerKey,
    idempotencyKey: value.idempotencyKey,
    requestFingerprint: value.requestFingerprint,
    kind: value.kind,
    definitionId: value.definitionId,
    ...(value.draftKey === undefined ? {} : { draftKey: value.draftKey }),
    owner: serializeWorkspaceContext(ownerCtx),
    baseRevision,
    targetRevision: value.targetRevision,
    commitToken: value.commitToken,
    contentSha256: value.contentSha256,
    checksum: value.checksum,
    previousBytes: value.previousBytes,
    ...(value.desiredEnabled === undefined
      ? {}
      : { desiredEnabled: value.desiredEnabled }),
    previousEnabled: value.previousEnabled,
    expectedPreferences,
    ...(value.enablementSuperseded === true
      ? { enablementSuperseded: true }
      : {}),
    createdAt: value.createdAt,
  };
}

interface UnresolvedIntentFilter {
  readonly draftKey?: string;
  readonly callerKey?: string;
  readonly owner?: string;
}

export interface PipelineUpsertIntentStore {
  writeIntent(intent: PipelineUpsertIntent): Promise<void>;
  readIntent(callerKey: string): Promise<PipelineUpsertIntent | null>;
  removeIntent(callerKey: string): Promise<void>;
  markEnablementSuperseded(definitionIds: readonly string[]): Promise<number>;
  recoverIntent(
    callerKey: string,
  ): Promise<PipelineUpsertRecoveryOutcome | null>;
  findUnresolvedIntent(filter: UnresolvedIntentFilter): Promise<{
    readonly callerKey: string;
    readonly intent: PipelineUpsertIntent | null;
    readonly unreadable?: true;
  } | null>;
}

const dispatch = (): Promise<typeof Dispatch> =>
  import('../canopy-runtime/pipeline-definition-dispatch');

async function restoreDocumentBytesThroughDaemon(
  id: string,
  expectedRevision: number,
  expectedInterruptedSha256: string,
  previousBytes: string,
  idempotencyKey: string,
): Promise<StoredPipelineWriteResult<{ readonly restored: boolean }>> {
  const read = readStoredPipelineDocument(id);
  if (read.kind === 'unreadable')
    return { ok: false, reason: 'io', message: read.message };
  if (
    read.kind !== 'found' ||
    read.source !== 'user' ||
    (read.entry.revision ?? 0) !== expectedRevision ||
    read.rawContent === previousBytes ||
    sha256HexOf(read.rawContent) !== expectedInterruptedSha256
  )
    return { ok: true, value: { restored: false } };
  const written = await (
    await dispatch()
  ).restoreRecoveredPipelineDefinition(
    id,
    {
      name: read.entry.name,
      description: read.entry.description,
      icon: read.entry.icon,
      rawContent: previousBytes,
    },
    expectedRevision,
    idempotencyKey,
  );
  return written.ok ? { ok: true, value: { restored: true } } : written;
}

function recoveryWriteKey(
  callerKey: string,
  step: 'restore' | 'unlisted',
): string {
  return sha256HexOf(`pipeline-upsert-intent-recovery:${step}:${callerKey}`);
}

function defaultDependencies(): PipelineUpsertIntentStoreDependencies {
  return {
    intentsDir: () => getPipelineUpsertIntentsDir(),
    dataDir: () => getDataDir(),
    storage: () => getWorkflowSealedStorage(),
    inspectDocument: (id) => inspectStoredPipelineDocument(id),
    restoreDocumentBytes: restoreDocumentBytesThroughDaemon,
    removeUnlistedDocument: (id, expectedSha, idempotencyKey) =>
      dispatch().then((loaded) =>
        loaded.removeRecoveredUnlistedDefinition(
          id,
          expectedSha,
          idempotencyKey,
        ),
      ),
    confirmOwner: (id, owner) =>
      confirmCommittedUserPipelineOwnerDurable(id, owner),
    readPreferencesSnapshot: () => readPreferencesEnablementSnapshot(),
    applyEnabledIfUnbroken: (id, enabled, expected) =>
      recordPipelineEnabledIfUnbroken(id, enabled, expected),
    replays: () =>
      peekDesktopCanopyRuntime()?.pipelineDefinitionReplays ?? null,
    registry: () => getWorkflowChatRegistry(),
  };
}

function createPipelineUpsertIntentStore(): PipelineUpsertIntentStore {
  const deps = defaultDependencies();
  let queue: Promise<void> = Promise.resolve();
  const inFlightRecoveries = new Map<
    string,
    Promise<PipelineUpsertRecoveryOutcome | null>
  >();

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function intentFilePath(callerKey: string): string {
    if (!HEX_64.test(callerKey)) {
      throw new Error('Invalid pipeline upsert intent caller key.');
    }
    return join(deps.intentsDir(), `${callerKey}.cwfenc`);
  }

  async function writeSealedIntent(
    intent: PipelineUpsertIntent,
  ): Promise<void> {
    const validated = parseUpsertIntent(intent, intent.callerKey);
    if (!validated) throw new Error('Invalid pipeline upsert intent.');
    const dir = deps.intentsDir();
    await createDirectoryDurably(dir, { dataRoot: deps.dataDir() });
    const envelope = await deps
      .storage()
      .seal(
        'metadata',
        { purpose: INTENT_AAD_PURPOSE, callerKey: validated.callerKey },
        JSON.stringify(validated),
      );
    await writeFileAtomically(intentFilePath(validated.callerKey), envelope, {
      mode: 0o600,
      durable: true,
    });
  }

  async function readSealedIntent(
    callerKey: string,
  ): Promise<SealedIntentRead> {
    if (!HEX_64.test(callerKey)) return { kind: 'unreadable' };
    let bytes: Buffer;
    try {
      bytes = await readFile(intentFilePath(callerKey));
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return { kind: 'absent' };
      }
      return { kind: 'unreadable' };
    }
    if (!isWorkflowSealedEnvelope(bytes))
      return { kind: 'unreadable', permanentCause: 'envelope_invalid' };
    let plaintext: Buffer;
    try {
      plaintext = await deps
        .storage()
        .open('metadata', { purpose: INTENT_AAD_PURPOSE, callerKey }, bytes);
    } catch (error) {
      const permanentCause = permanentOpenFailure(error);
      return permanentCause === null
        ? { kind: 'unreadable' }
        : { kind: 'unreadable', permanentCause };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext.toString('utf8'));
    } catch {
      return { kind: 'unreadable', permanentCause: 'payload_not_json' };
    }
    const intent = parseUpsertIntent(parsed, callerKey);
    if (intent) return { kind: 'ok', intent };
    return isFromNewerVersion(parsed)
      ? { kind: 'unreadable' }
      : { kind: 'unreadable', permanentCause: 'payload_invalid' };
  }

  async function mayBelongToUnopenableIntent(
    callerKey: string,
    filter: UnresolvedIntentFilter,
  ): Promise<boolean> {
    if (filter.callerKey !== undefined) return filter.callerKey === callerKey;
    const owner =
      filter.owner === undefined ? null : parseWorkspaceContext(filter.owner);
    if (filter.draftKey === undefined || !owner) return true;
    let draft: DraftWorkflowState;
    try {
      draft = await deps
        .registry()
        .getDraftWorkflowState(filter.draftKey, owner);
    } catch {
      return true;
    }
    if (draft.kind === 'none') return false;
    if (draft.stagedCreate.callerKey === callerKey) return true;
    return (
      draft.kind === 'promoted' &&
      Object.values(draft.postPromotionReceipts).some(
        (receipt) => receipt.callerKey === callerKey,
      )
    );
  }

  const loggedUnopenableIntents = new Set<string>();

  function logUnopenableIntent(callerKey: string, cause: string): void {
    if (loggedUnopenableIntents.has(callerKey)) return;
    loggedUnopenableIntents.add(callerKey);
    logMainProcessWarn(
      '[pipeline-upsert-intents] Kept a workflow save record that cannot be opened',
      { callerKey, cause },
    );
  }

  async function removeSealedIntent(callerKey: string): Promise<void> {
    const file = intentFilePath(callerKey);
    await rm(file, { force: true });
    await syncDirectory(deps.intentsDir()).catch((error: unknown) => {
      if (!isErrnoException(error) || error.code !== 'ENOENT') {
        logMainProcessWarn(
          '[pipeline-upsert-intents] Could not flush intents directory after removal',
          error,
        );
      }
    });
  }

  async function listKeysUnlocked(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(deps.intentsDir());
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return [];
      throw error;
    }
    const keys: string[] = [];
    for (const name of names) {
      const match = INTENT_FILE_RE.exec(name);
      if (match?.[1]) keys.push(match[1]);
    }
    return keys.sort();
  }

  async function finalizeCommittedIntentUnlocked(
    callerKey: string,
    intent: PipelineUpsertIntent,
  ): Promise<PipelineUpsertRecoveryOutcome> {
    const receiptEnabled = intent.desiredEnabled ?? intent.previousEnabled;
    const replays = deps.replays();
    if (!replays) {
      return {
        kind: 'unresolved',
        callerKey,
        reason: 'replay_unavailable',
        intent,
      };
    }

    try {
      await replays.recordRecoveredReceipt({
        operation: 'core.pipeline.definition.upsert',
        key: intent.callerKey,
        fingerprint: intent.requestFingerprint,
        receipt: {
          kind: 'definition',
          definitionId: intent.definitionId,
          revision: intent.targetRevision,
          checksum: intent.checksum,
          enabled: receiptEnabled,
        },
        ...(intent.draftKey === undefined ? {} : { pinnedUntilPromoted: true }),
      });
    } catch {
      return {
        kind: 'unresolved',
        callerKey,
        reason: 'replay_unconfirmed',
        intent,
      };
    }

    if (intent.draftKey !== undefined) {
      const ownerCtx = parseWorkspaceContext(intent.owner);
      if (!ownerCtx) {
        return {
          kind: 'unresolved',
          callerKey,
          reason: 'owner_unconfirmed',
          intent,
        };
      }
      try {
        const registry = deps.registry();
        if (intent.kind === 'create') {
          await registry.promoteDraftWorkflowChatScope({
            draftKey: intent.draftKey,
            owner: ownerCtx,
            receipt: {
              definitionId: intent.definitionId,
              revision: intent.targetRevision,
              checksum: intent.checksum,
              enabled: receiptEnabled,
              kind: 'upsert',
            },
            stagedCreate: {
              createIdempotencyKey: intent.idempotencyKey,
              callerKey: intent.callerKey,
              kind: 'upsert',
              stagedPayload: { definitionId: intent.definitionId },
              requestFingerprint: intent.requestFingerprint,
            },
          });
          await replays.unpinPromotedReceipt(
            'core.pipeline.definition.upsert',
            intent.callerKey,
          );
        } else {
          const draftState = await registry.getDraftWorkflowState(
            intent.draftKey,
            ownerCtx,
          );
          if (
            draftState.kind !== 'promoted' ||
            draftState.promotedDefinitionId !== intent.definitionId
          ) {
            return {
              kind: 'unresolved',
              callerKey,
              reason: 'registry_failed',
              intent,
            };
          }
          await registry.recordDraftPostPromotionReceipt(
            intent.draftKey,
            ownerCtx,
            {
              definitionId: intent.definitionId,
              revision: intent.targetRevision,
              checksum: intent.checksum,
              enabled: receiptEnabled,
              requestFingerprint: intent.requestFingerprint,
              callerKey: intent.callerKey,
            },
          );
          await replays.unpinPromotedReceipt(
            'core.pipeline.definition.upsert',
            intent.callerKey,
          );
        }
      } catch {
        return {
          kind: 'unresolved',
          callerKey,
          reason: 'registry_failed',
          intent,
        };
      }
    }

    await removeSealedIntent(callerKey);
    return {
      kind: 'committed',
      definitionId: intent.definitionId,
      revision: intent.targetRevision,
      checksum: intent.checksum,
      enabled: receiptEnabled,
      intent,
    };
  }

  type RecoveryPhaseAResult =
    | {
        readonly done: true;
        readonly outcome: PipelineUpsertRecoveryOutcome | null;
      }
    | {
        readonly done: false;
        readonly intent: PipelineUpsertIntent;
        readonly desiredEnabled: boolean;
      };

  async function recoverPhaseAUnlocked(
    callerKey: string,
    definitionId: string,
    prefsSnapshot: PreferencesEnablementSnapshot,
  ): Promise<RecoveryPhaseAResult> {
    const read = await readSealedIntent(callerKey);
    if (read.kind === 'absent') return { done: true, outcome: null };
    if (read.kind === 'unreadable') {
      return {
        done: true,
        outcome: { kind: 'unresolved', callerKey, reason: 'unreadable_intent' },
      };
    }
    const { intent } = read;
    if (intent.definitionId !== definitionId) {
      return {
        done: true,
        outcome: {
          kind: 'unresolved',
          callerKey,
          reason: 'intent_changed',
          intent,
        },
      };
    }
    const stored = deps.inspectDocument(intent.definitionId);
    if (stored.kind === 'unreadable') {
      return {
        done: true,
        outcome: {
          kind: 'unresolved',
          callerKey,
          reason: 'definition_unreadable',
          intent,
        },
      };
    }

    if (stored.kind === 'stored' && stored.revision >= intent.targetRevision) {
      const marker = stored.commitMarker;
      const committedByUs =
        stored.revision === intent.targetRevision &&
        marker !== undefined &&
        marker.revision === intent.targetRevision &&
        marker.commitToken === intent.commitToken &&
        marker.requestFingerprint === intent.requestFingerprint &&
        marker.contentSha256 === intent.contentSha256;

      if (!committedByUs) {
        if (intent.draftKey !== undefined) {
          const ownerCtx = parseWorkspaceContext(intent.owner);
          if (!ownerCtx) {
            return {
              done: true,
              outcome: {
                kind: 'unresolved',
                callerKey,
                reason: 'owner_unconfirmed',
                intent,
              },
            };
          }
          try {
            const draftState = await deps
              .registry()
              .getDraftWorkflowState(intent.draftKey, ownerCtx);
            if (
              draftState.kind === 'promoted' &&
              draftState.promotedDefinitionId === intent.definitionId
            ) {
              if (
                intent.kind === 'create' &&
                draftState.stagedCreate.kind === 'upsert' &&
                draftState.stagedCreate.callerKey === callerKey &&
                draftState.stagedCreate.requestFingerprint ===
                  intent.requestFingerprint &&
                draftState.promotedRevision === intent.targetRevision &&
                draftState.promotedChecksum === intent.checksum
              ) {
                await removeSealedIntent(callerKey);
                await deps
                  .replays()
                  ?.unpinPromotedReceipt(
                    'core.pipeline.definition.upsert',
                    callerKey,
                  )
                  .catch(() => undefined);
                return {
                  done: true,
                  outcome: {
                    kind: 'committed',
                    definitionId: intent.definitionId,
                    revision: intent.targetRevision,
                    checksum: intent.checksum,
                    enabled: draftState.promotedEnabled,
                    intent,
                  },
                };
              }
              await deps
                .registry()
                .recordDraftInterruptedUpsertConflict(
                  intent.draftKey,
                  ownerCtx,
                  {
                    requestFingerprint: intent.requestFingerprint,
                    baseRevision:
                      intent.baseRevision ?? draftState.promotedRevision,
                    observedRevision: stored.revision,
                  },
                );
            }
          } catch {
            return {
              done: true,
              outcome: {
                kind: 'unresolved',
                callerKey,
                reason: 'registry_failed',
                intent,
              },
            };
          }
        }
        await removeSealedIntent(callerKey);
        return {
          done: true,
          outcome: {
            kind: 'conflict',
            definitionId: intent.definitionId,
            baseRevision: intent.baseRevision ?? 0,
            observedRevision: stored.revision,
            intent,
          },
        };
      }

      const ownerConfirmed = deps.confirmOwner(
        intent.definitionId,
        intent.owner,
      );
      if (!ownerConfirmed.ok) {
        return {
          done: true,
          outcome: {
            kind: 'unresolved',
            callerKey,
            reason: 'owner_unconfirmed',
            intent,
          },
        };
      }

      if (prefsSnapshot.status === 'unreadable') {
        return {
          done: true,
          outcome: {
            kind: 'unresolved',
            callerKey,
            reason: 'preferences_unreadable',
            intent,
          },
        };
      }

      const chainUnbroken =
        intent.enablementSuperseded !== true &&
        isPreferencesEnablementChainUnbroken(
          intent.expectedPreferences,
          prefsSnapshot,
        );
      if (chainUnbroken && intent.desiredEnabled !== undefined) {
        const currentEnabled = !prefsSnapshot.disabledPipelineIds.includes(
          intent.definitionId,
        );
        if (currentEnabled !== intent.desiredEnabled) {
          return {
            done: false,
            intent,
            desiredEnabled: intent.desiredEnabled,
          };
        }
      }

      return {
        done: true,
        outcome: await finalizeCommittedIntentUnlocked(callerKey, intent),
      };
    }

    if (
      stored.kind === 'stored' &&
      intent.kind === 'update' &&
      intent.baseRevision !== null &&
      stored.revision === intent.baseRevision
    ) {
      let restoredPreviousBytes = false;
      if (intent.previousBytes !== null) {
        const restored = await deps.restoreDocumentBytes(
          intent.definitionId,
          intent.baseRevision,
          intent.contentSha256,
          intent.previousBytes,
          recoveryWriteKey(callerKey, 'restore'),
        );
        if (!restored.ok) {
          return {
            done: true,
            outcome: {
              kind: 'unresolved',
              callerKey,
              reason: 'restore_failed',
              intent,
            },
          };
        }
        restoredPreviousBytes = restored.value.restored;
      }
      await removeSealedIntent(callerKey);
      return {
        done: true,
        outcome: {
          kind: 'not_committed',
          restoredPreviousBytes,
          intent,
        },
      };
    }

    if (intent.kind === 'create' && stored.kind === 'unlisted') {
      const removed = await deps.removeUnlistedDocument(
        intent.definitionId,
        intent.contentSha256,
        recoveryWriteKey(callerKey, 'unlisted'),
      );
      if (!removed.ok) {
        return {
          done: true,
          outcome: {
            kind: 'unresolved',
            callerKey,
            reason: 'cleanup_failed',
            intent,
          },
        };
      }
    }

    await removeSealedIntent(callerKey);
    return {
      done: true,
      outcome: {
        kind: 'not_committed',
        restoredPreviousBytes: false,
        intent,
      },
    };
  }

  function recoverIntentInGuard(
    callerKey: string,
    definitionId: string,
  ): Promise<PipelineUpsertRecoveryOutcome | null> {
    const existing = inFlightRecoveries.get(callerKey);
    if (existing) return existing;
    const run = (async (): Promise<PipelineUpsertRecoveryOutcome | null> => {
      const prefsSnapshot = await deps.readPreferencesSnapshot();
      const phaseA = await serialize(() =>
        recoverPhaseAUnlocked(callerKey, definitionId, prefsSnapshot),
      );
      if (phaseA.done) return phaseA.outcome;
      try {
        await deps.applyEnabledIfUnbroken(
          phaseA.intent.definitionId,
          phaseA.desiredEnabled,
          phaseA.intent.expectedPreferences,
        );
      } catch {
        return {
          kind: 'unresolved',
          callerKey,
          reason: 'enablement_failed',
          intent: phaseA.intent,
        };
      }
      return serialize(
        async (): Promise<PipelineUpsertRecoveryOutcome | null> => {
          const reloaded = await readSealedIntent(callerKey);
          if (reloaded.kind === 'absent') return null;
          if (reloaded.kind === 'unreadable') {
            return {
              kind: 'unresolved',
              callerKey,
              reason: 'unreadable_intent',
            };
          }
          if (
            reloaded.intent.commitToken !== phaseA.intent.commitToken ||
            reloaded.intent.requestFingerprint !==
              phaseA.intent.requestFingerprint ||
            reloaded.intent.definitionId !== phaseA.intent.definitionId ||
            reloaded.intent.targetRevision !== phaseA.intent.targetRevision
          ) {
            return {
              kind: 'unresolved',
              callerKey,
              reason: 'intent_changed',
              intent: reloaded.intent,
            };
          }
          return finalizeCommittedIntentUnlocked(callerKey, reloaded.intent);
        },
      );
    })();
    inFlightRecoveries.set(callerKey, run);
    void run.finally(() => {
      if (inFlightRecoveries.get(callerKey) === run) {
        inFlightRecoveries.delete(callerKey);
      }
    });
    return run;
  }

  async function recoverIntent(
    callerKey: string,
  ): Promise<PipelineUpsertRecoveryOutcome | null> {
    const route = await serialize(() => readSealedIntent(callerKey));
    if (route.kind === 'absent') return null;
    if (route.kind === 'unreadable') {
      return { kind: 'unresolved', callerKey, reason: 'unreadable_intent' };
    }
    const { definitionId } = route.intent;
    return withPipelineScheduleGuard(definitionId, () =>
      recoverIntentInGuard(callerKey, definitionId),
    );
  }

  return {
    writeIntent: (intent) => serialize(() => writeSealedIntent(intent)),
    readIntent: (callerKey) =>
      serialize(async () => {
        const read = await readSealedIntent(callerKey);
        return read.kind === 'ok' ? read.intent : null;
      }),
    removeIntent: (callerKey) => serialize(() => removeSealedIntent(callerKey)),
    markEnablementSuperseded: (definitionIds) =>
      serialize(async () => {
        const targetIds = new Set(definitionIds);
        if (targetIds.size === 0) return 0;
        const keys = await listKeysUnlocked();
        let marked = 0;
        for (const key of keys) {
          const read = await readSealedIntent(key);
          if (read.kind !== 'ok') continue;
          if (
            !targetIds.has(read.intent.definitionId) ||
            read.intent.enablementSuperseded === true
          ) {
            continue;
          }
          await writeSealedIntent({
            ...read.intent,
            enablementSuperseded: true,
          });
          marked += 1;
        }
        return marked;
      }),
    recoverIntent,
    findUnresolvedIntent: (filter) =>
      serialize(async () => {
        const keys = await listKeysUnlocked();
        let unreadableFallback: {
          readonly callerKey: string;
          readonly intent: null;
          readonly unreadable: true;
        } | null = null;
        for (const key of keys) {
          const read = await readSealedIntent(key);
          if (read.kind === 'absent') continue;
          if (read.kind === 'unreadable') {
            if (read.permanentCause !== undefined) {
              logUnopenableIntent(key, read.permanentCause);
              if (!(await mayBelongToUnopenableIntent(key, filter))) continue;
            }
            unreadableFallback ??= {
              callerKey: key,
              intent: null,
              unreadable: true,
            };
            continue;
          }
          if (
            filter.owner !== undefined &&
            read.intent.owner !== filter.owner
          ) {
            continue;
          }
          if (
            (filter.callerKey !== undefined &&
              read.intent.callerKey === filter.callerKey) ||
            (filter.draftKey !== undefined &&
              read.intent.draftKey === filter.draftKey)
          ) {
            return { callerKey: key, intent: read.intent };
          }
        }
        return unreadableFallback;
      }),
  };
}

let defaultStore: PipelineUpsertIntentStore | null = null;
let enablementObserverRegistered = false;

export function getPipelineUpsertIntentStore(): PipelineUpsertIntentStore {
  defaultStore ??= createPipelineUpsertIntentStore();
  if (!enablementObserverRegistered) {
    enablementObserverRegistered = true;
    registerPipelineEnablementChangeObserver(async (changedIds) => {
      await defaultStore?.markEnablementSuperseded(changedIds);
    });
  }
  return defaultStore;
}
