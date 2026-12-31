import { PERSONAL_WORKSPACE_CONTEXT } from '@canopy/protocol/workspace-context';
import { getWorkspaceScopingContext } from '../lib/workspace-context-service';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { BRAND } from '@canopy/brand/current';
import {
  DESKTOP_INVENTORY_DEVICE_SCOPE_KEY,
  DESKTOP_INVENTORY_KINDS,
  MAX_DESKTOP_INVENTORY_DOCUMENTS_PER_REQUEST,
  MAX_DESKTOP_INVENTORY_REMOVALS_PER_REQUEST,
  MAX_DESKTOP_INVENTORY_REQUEST_BYTES,
  stableStringify,
  parseWorktreeInventoryScopeKey,
  isDesktopInventoryDeleteResponse,
  isDesktopInventoryDeviceStatusResponse,
  type DesktopInventoryDeviceStatusRequest,
  type DesktopInventoryDocument,
  type DesktopInventoryKind,
  type DesktopInventoryManifestResponse,
  type DesktopInventoryDocumentOf,
  type DesktopInventoryPayloadMap,
  type DesktopInventoryRemoval,
  type DesktopInventorySyncRequest,
  type DesktopInventorySyncResponse,
} from '@canopy/protocol/desktop-inventory';
import {
  CanopyCloudClientError,
  type CanopyCloudCredentialContext,
  requestCanopyCloudJson,
} from '../canopy-cloud/client';
import {
  getCanopyCloudCredentials,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import { logMainProcessError } from '../lib/main-process-logging';
import { installedItemService } from '../installed-items/installed-item-service';
import { subscribeInvocableInventoryChanges } from '../plugins/invocable-inventory-service';
import { getInstallId } from '../lib/install-identity';
import {
  listWorktreePipelineInventoryDocuments,
  type WorktreePipelineInventoryRead,
} from './desktop-inventory-pipeline-documents';
import { subscribeDesktopInventoryChanges } from './desktop-inventory-sync-signals';
import {
  listRemoteControlMarketplaces,
  listRemoteControlMcpServers,
  listPersonalRemoteControlCollections,
  listPersonalRemoteControlSkills,
} from './plugin-catalog-service';

export const DESKTOP_INVENTORY_SYNC_DEBOUNCE_MS = 2_000;
export const DESKTOP_INVENTORY_SYNC_RECONCILE_INTERVAL_MS = 30 * 60 * 1000;
export const DESKTOP_INVENTORY_SYNC_RETRY_MS = [
  15_000,
  60_000,
  5 * 60 * 1000,
] as const;

export const DESKTOP_INVENTORY_DELETE_STEADY_RETRY_MS = 5 * 60 * 1000;
export const DESKTOP_INVENTORY_DELETE_UNSUPPORTED_RETRY_MS = 6 * 60 * 60 * 1000;
export const DESKTOP_INVENTORY_OPT_OUT_SETTLE_TIMEOUT_MS = 10_000;

export const DESKTOP_INVENTORY_OPT_OUT_CONFIRM_DELAY_MS = 15_000;

export const DESKTOP_INVENTORY_STATUS_UNSUPPORTED_RETRY_MS = 6 * 60 * 60 * 1000;

export type DesktopInventoryDeleteStatus = 'idle' | 'pending' | 'failed';

export type DesktopInventoryUploadStatus = 'off' | 'paused' | 'syncing';

const DEVICE_STATUS_PATH = '/api/v1/desktop-inventory/device-status';

export interface DesktopInventoryDeleteHooks {
  currentAccountKeys: () => readonly string[];
  onDeleteSucceeded: (accountKeys: readonly string[]) => Promise<void>;
  onDeleteStatusChanged: (status: DesktopInventoryDeleteStatus) => void;
}

export const DESKTOP_INVENTORY_DEVICE_KINDS = [
  'marketplaces',
  'skills',
  'mcp_servers',
  'collections',
  'installed_items',
] as const satisfies readonly DesktopInventoryKind[];

export type DesktopInventoryDeviceKind =
  (typeof DESKTOP_INVENTORY_DEVICE_KINDS)[number];

type DeviceKindReaders = {
  [K in DesktopInventoryDeviceKind]: () => Promise<
    DesktopInventoryPayloadMap[K]
  >;
};

interface Readers extends DeviceKindReaders {
  pipelines: () => Promise<WorktreePipelineInventoryRead>;
}

const READERS: Readers = {
  marketplaces: listRemoteControlMarketplaces,
  skills: listPersonalRemoteControlSkills,
  mcp_servers: listRemoteControlMcpServers,
  collections: listPersonalRemoteControlCollections,
  installed_items: () =>
    installedItemService.listStatus(
      getWorkspaceScopingContext() === undefined
        ? null
        : PERSONAL_WORKSPACE_CONTEXT,
    ),
  pipelines: listWorktreePipelineInventoryDocuments,
};

export function hashDesktopInventoryPayload(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function deviceDocument<K extends DesktopInventoryDeviceKind>(
  kind: K,
  payload: DesktopInventoryPayloadMap[K],
  capturedAt: string,
): DesktopInventoryDocumentOf<K> {
  return {
    kind,
    scopeKey: DESKTOP_INVENTORY_DEVICE_SCOPE_KEY,
    contentHash: hashDesktopInventoryPayload(payload),
    capturedAt,
    payload,
  };
}

function documentIdentity(
  kind: DesktopInventoryKind,
  scopeKey: string,
): string {
  return `${kind} ${scopeKey}`;
}

function isSuspendingStatus(status: number | undefined): boolean {
  return status === 401 || status === 403 || status === 404;
}

function isDeleteRefusedStatus(status: number | undefined): boolean {
  return status === 401 || status === 403;
}

function isDeleteUnsupported(error: CanopyCloudClientError): boolean {
  return (
    error.status === 405 ||
    (error.status === 404 && error.isValidatedServerError)
  );
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

async function settleWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    promise.then(
      (): void => undefined,
      (): void => undefined,
    ),
    new Promise<void>((resolve): void => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  if (timer !== null) clearTimeout(timer);
}

const REQUEST_ENVELOPE_HEADROOM_BYTES = 16 * 1024;
const REQUEST_BUDGET_BYTES =
  MAX_DESKTOP_INVENTORY_REQUEST_BYTES - REQUEST_ENVELOPE_HEADROOM_BYTES;

const OWN_REQUEST_KINDS: ReadonlySet<DesktopInventoryKind> =
  new Set<DesktopInventoryKind>(['installed_items']);

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

interface SyncBatch {
  documents: DesktopInventoryDocument[];
  removals: DesktopInventoryRemoval[];
}

function splitIntoBatches(
  documents: readonly DesktopInventoryDocument[],
  removals: readonly DesktopInventoryRemoval[],
): SyncBatch[] {
  const batches: SyncBatch[] = [];
  let current: SyncBatch = { documents: [], removals: [] };
  let currentBytes = 0;
  const flush = (): void => {
    if (current.documents.length > 0 || current.removals.length > 0) {
      batches.push(current);
    }
    current = { documents: [], removals: [] };
    currentBytes = 0;
  };
  for (const removal of removals) {
    const bytes = utf8Bytes(removal);
    if (
      current.removals.length >= MAX_DESKTOP_INVENTORY_REMOVALS_PER_REQUEST ||
      (currentBytes + bytes > REQUEST_BUDGET_BYTES &&
        current.removals.length > 0)
    ) {
      flush();
    }
    current.removals.push(removal);
    currentBytes += bytes;
  }
  flush();
  for (const document of documents) {
    if (OWN_REQUEST_KINDS.has(document.kind)) continue;
    const bytes = utf8Bytes(document);
    if (
      current.documents.length >= MAX_DESKTOP_INVENTORY_DOCUMENTS_PER_REQUEST ||
      (currentBytes + bytes > REQUEST_BUDGET_BYTES &&
        current.documents.length > 0)
    ) {
      flush();
    }
    current.documents.push(document);
    currentBytes += bytes;
  }
  flush();
  for (const document of documents) {
    if (!OWN_REQUEST_KINDS.has(document.kind)) continue;
    current.documents.push(document);
    flush();
  }
  return batches;
}

export class DesktopInventorySyncService {
  private gateOpen = false;
  private started = false;
  private disposed = false;
  private suspended = false;

  private readonly pendingKinds = new Set<DesktopInventoryKind>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private retryAttempt = 0;
  private flushInFlight: Promise<void> | null = null;
  private flushAbort: AbortController | null = null;

  private pendingDeleteAccounts: readonly string[] = [];
  private confirmDeleteAfterAbort = false;
  private deleteHooks: DesktopInventoryDeleteHooks | null = null;
  private deleteInFlight: Promise<void> | null = null;
  private deleteRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private deleteRetryAttempt = 0;
  private deleteRefused = false;

  private desiredStatus: DesktopInventoryUploadStatus | null = null;
  private confirmedStatus: 'paused' | 'syncing' | null = null;
  private statusInFlight = false;
  private statusAbort: AbortController | null = null;
  private statusGeneration = 0;
  private statusRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private statusRetryAttempt = 0;
  private statusConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  private statusConfirmPending = false;
  private statusRefused = false;
  private statusAwaitingCredentials = false;
  private statusRejectedFor: DesktopInventoryUploadStatus | null = null;
  private deleteStatus: DesktopInventoryDeleteStatus = 'idle';
  private optSequence = 0;
  private identityGeneration = 0;
  private awaitingCredentials = false;
  private reconcilePending = false;
  private manifestLoaded = false;

  private readonly acceptedHashes = new Map<string, string>();
  private readonly unsubscribers: Array<() => void> = [];

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.unsubscribers.push(
      subscribeInvocableInventoryChanges((): void => {
        this.schedule([
          'marketplaces',
          'skills',
          'mcp_servers',
          'installed_items',
        ]);
      }),
      subscribeDesktopInventoryChanges((kinds): void => {
        this.schedule(kinds);
      }),
      subscribeCanopyCloudAccountChanges((): void => {
        this.identityGeneration += 1;
        this.acceptedHashes.clear();
        this.manifestLoaded = false;
        this.suspended = false;
        this.awaitingCredentials = false;
        this.scheduleAll();
        this.deleteRefused = false;
        this.deleteRetryAttempt = 0;
        this.kickPendingDelete();
        this.resetStatusReports();
        this.kickStatusReport();
      }),
    );
    this.reconcileTimer = setInterval((): void => {
      this.reconcilePending = true;
      this.scheduleAll();
    }, DESKTOP_INVENTORY_SYNC_RECONCILE_INTERVAL_MS);
    this.scheduleAll();
  }

  setGateOpen(open: boolean): void {
    if (this.gateOpen === open) return;
    this.gateOpen = open;
    if (open) {
      this.suspended = false;
      this.scheduleAll();
    } else {
      this.clearTimers();
      this.pendingKinds.clear();
      this.flushAbort?.abort();
    }
  }

  setUploadStatus(status: DesktopInventoryUploadStatus): void {
    if (this.disposed) return;
    if (status === 'off') {
      this.desiredStatus = 'off';
      this.resetStatusReports();
      return;
    }
    if (status !== this.desiredStatus) {
      this.statusConfirmPending =
        status === 'paused' && this.flushInFlight !== null;
      if (status !== 'paused') this.clearStatusConfirm();
      this.statusRejectedFor = null;
      this.statusRetryAttempt = 0;
      this.clearStatusRetry();
      this.desiredStatus = status;
    }
    this.kickStatusReport();
  }

  setDeleteHooks(hooks: DesktopInventoryDeleteHooks): void {
    this.deleteHooks = hooks;
  }

  restorePendingDelete(accountKeys: readonly string[]): void {
    if (this.disposed) return;
    this.pendingDeleteAccounts = accountKeys;
    this.setDeleteStatus(accountKeys.length === 0 ? 'idle' : 'pending');
    this.kickPendingDelete();
  }

  async optOut(accountKeys: readonly string[]): Promise<void> {
    if (this.disposed) return;
    this.setUploadStatus('off');
    this.optSequence += 1;
    const sequence = this.optSequence;
    if (this.flushInFlight) this.confirmDeleteAfterAbort = true;
    this.setGateOpen(false);
    this.flushAbort?.abort();
    if (this.flushInFlight) {
      await settleWithin(
        this.flushInFlight,
        DESKTOP_INVENTORY_OPT_OUT_SETTLE_TIMEOUT_MS,
      );
      if (this.disposed || sequence !== this.optSequence) return;
    }
    this.acceptedHashes.clear();
    this.manifestLoaded = false;
    this.reconcilePending = false;
    this.pendingDeleteAccounts = accountKeys;
    this.deleteRefused = false;
    this.deleteRetryAttempt = 0;
    this.setDeleteStatus(accountKeys.length === 0 ? 'idle' : 'pending');
    this.kickPendingDelete();
  }

  async optIn(keepDeleteFor: readonly string[]): Promise<void> {
    if (this.disposed) return;
    this.optSequence += 1;
    const sequence = this.optSequence;
    this.pendingDeleteAccounts = keepDeleteFor;
    this.confirmDeleteAfterAbort = false;
    this.clearDeleteRetry();
    this.deleteRetryAttempt = 0;
    if (this.deleteInFlight) {
      await this.deleteInFlight;
      if (this.disposed || sequence !== this.optSequence) return;
    }
    this.setDeleteStatus(keepDeleteFor.length === 0 ? 'idle' : 'pending');
    this.acceptedHashes.clear();
    this.manifestLoaded = false;
    this.suspended = false;
    this.scheduleAll();
    this.kickPendingDelete();
  }

  schedule(kinds: readonly DesktopInventoryKind[]): void {
    if (this.disposed || kinds.length === 0) return;
    for (const kind of kinds) this.pendingKinds.add(kind);
    if (!this.gateOpen || this.suspended) return;
    if (this.retryTimer !== null) return;
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout((): void => {
      this.debounceTimer = null;
      void this.flush();
    }, DESKTOP_INVENTORY_SYNC_DEBOUNCE_MS);
  }

  scheduleAll(): void {
    this.schedule(DESKTOP_INVENTORY_KINDS);
  }

  async flush(): Promise<void> {
    if (this.flushInFlight) {
      return this.flushInFlight;
    }
    this.flushInFlight = this.runFlush().finally((): void => {
      this.flushInFlight = null;
      if (
        this.pendingKinds.size > 0 &&
        this.retryTimer === null &&
        !this.awaitingCredentials
      ) {
        this.schedule(Array.from(this.pendingKinds));
      }
    });
    return this.flushInFlight;
  }

  private async runFlush(): Promise<void> {
    if (this.deleteInFlight) await this.deleteInFlight;
    if (this.disposed || !this.gateOpen || this.suspended) return;
    const kinds = Array.from(this.pendingKinds);
    this.pendingKinds.clear();
    if (kinds.length === 0) return;
    const generation = this.identityGeneration;
    const reconcile = this.reconcilePending;
    this.reconcilePending = false;
    const abort = new AbortController();
    this.flushAbort = abort;
    try {
      await this.runFlushRequests(kinds, generation, reconcile, abort.signal);
    } finally {
      if (this.flushAbort === abort) this.flushAbort = null;
    }
  }

  private async runFlushRequests(
    kinds: DesktopInventoryKind[],
    generation: number,
    initialReconcile: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    let reconcile = initialReconcile;

    let credentials: CanopyCloudCredentialContext;
    try {
      credentials = await getCanopyCloudCredentials();
    } catch {
      this.awaitingCredentials = true;
      this.requeue(kinds);
      return;
    }

    const clientDeviceId = await getInstallId();
    if (this.flushAborted(generation)) {
      this.requeue(kinds);
      return;
    }
    if (!this.manifestLoaded) {
      const loaded = await this.loadManifest(
        clientDeviceId,
        generation,
        credentials,
        signal,
      );
      if (loaded === 'suspended') {
        this.requeue(kinds);
        return;
      }
      if (loaded === 'loaded') {
        reconcile = true;
        this.reconcilePending = false;
      }
    }

    const capturedAt = new Date().toISOString();
    const documents: DesktopInventoryDocument[] = [];
    const removals: DesktopInventoryRemoval[] = [];
    for (const kind of kinds) {
      if (kind === 'pipelines') {
        const result = await this.buildPipelineDocuments(capturedAt, reconcile);
        documents.push(...result.documents);
        removals.push(...result.removals);
        continue;
      }
      const document = await this.buildDeviceDocument(kind, capturedAt);
      if (document && (reconcile || !this.isAccepted(document))) {
        documents.push(document);
      }
    }
    if (documents.length === 0 && removals.length === 0) return;

    const clientName = hostname() || BRAND.displayName;
    try {
      for (const batch of splitIntoBatches(documents, removals)) {
        if (this.flushAborted(generation)) {
          this.requeue(kinds);
          return;
        }
        const request: DesktopInventorySyncRequest = {
          clientDeviceId,
          clientName,
          documents: batch.documents,
          ...(batch.removals.length > 0 ? { removals: batch.removals } : {}),
        };
        const response =
          await requestCanopyCloudJson<DesktopInventorySyncResponse>(
            `/api/v1/${BRAND.web.apiNamespace}/desktop-inventory/documents`,
            {
              method: 'PUT',
              body: JSON.stringify(request),
              credentialContext: credentials,
              signal,
            },
          );
        if (generation !== this.identityGeneration) return;
        response.accepted.forEach((accepted): void => {
          this.acceptedHashes.set(
            documentIdentity(accepted.kind, accepted.scopeKey),
            accepted.contentHash,
          );
        });
        for (const removal of batch.removals) {
          this.acceptedHashes.delete(
            documentIdentity(removal.kind, removal.scopeKey),
          );
        }
      }
      this.retryAttempt = 0;
    } catch (error) {
      if (generation !== this.identityGeneration) return;
      if (isAbortError(error) || !this.gateOpen) {
        this.requeue(kinds);
        return;
      }
      this.handleUploadFailure(error, kinds);
    }
  }

  private flushAborted(generation: number): boolean {
    return (
      this.disposed || !this.gateOpen || generation !== this.identityGeneration
    );
  }

  private async loadManifest(
    clientDeviceId: string,
    generation: number,
    credentials: CanopyCloudCredentialContext,
    signal: AbortSignal,
  ): Promise<'loaded' | 'skipped' | 'suspended'> {
    try {
      const manifest =
        await requestCanopyCloudJson<DesktopInventoryManifestResponse>(
          documentsPath(clientDeviceId),
          { credentialContext: credentials, signal },
        );
      if (generation !== this.identityGeneration || !this.gateOpen) {
        return 'skipped';
      }
      this.acceptedHashes.clear();
      for (const entry of manifest.documents) {
        this.acceptedHashes.set(
          documentIdentity(entry.kind, entry.scopeKey),
          entry.contentHash,
        );
      }
      this.manifestLoaded = true;
      this.reconcilePending = true;
      return 'loaded';
    } catch (error) {
      if (generation !== this.identityGeneration || isAbortError(error)) {
        return 'skipped';
      }
      if (
        error instanceof CanopyCloudClientError &&
        isSuspendingStatus(error.status) &&
        error.isValidatedServerError
      ) {
        this.suspended = true;
        logMainProcessError('Desktop inventory sync suspended', error);
        return 'suspended';
      }
      logMainProcessError('Desktop inventory manifest read failed', error);
      return 'skipped';
    }
  }

  private isAccepted(document: DesktopInventoryDocument): boolean {
    return (
      this.acceptedHashes.get(
        documentIdentity(document.kind, document.scopeKey),
      ) === document.contentHash
    );
  }

  private async buildDeviceDocument(
    kind: DesktopInventoryDeviceKind,
    capturedAt: string,
  ): Promise<DesktopInventoryDocument | null> {
    try {
      switch (kind) {
        case 'marketplaces':
          return deviceDocument(kind, await READERS.marketplaces(), capturedAt);
        case 'skills':
          return deviceDocument(kind, await READERS.skills(), capturedAt);
        case 'mcp_servers': {
          const payload = await READERS.mcp_servers();
          return deviceDocument(
            kind,
            {
              ...payload,
              servers: payload.servers.filter(
                (server): boolean => server.scope !== 'account',
              ),
            },
            capturedAt,
          );
        }
        case 'collections':
          return deviceDocument(kind, await READERS.collections(), capturedAt);
        case 'installed_items':
          return deviceDocument(
            kind,
            await READERS.installed_items(),
            capturedAt,
          );
      }
    } catch (error) {
      logMainProcessError(`Desktop inventory read failed (${kind})`, error);
      return null;
    }
  }

  private async buildPipelineDocuments(
    capturedAt: string,
    reconcile: boolean,
  ): Promise<SyncBatch> {
    let read: WorktreePipelineInventoryRead;
    try {
      read = await READERS.pipelines();
    } catch (error) {
      logMainProcessError('Desktop inventory read failed (pipelines)', error);
      return { documents: [], removals: [] };
    }
    const documents: DesktopInventoryDocument<'pipelines'>[] = [];
    const currentScopeKeys = new Set<string>();
    for (const source of read.documents) {
      currentScopeKeys.add(source.scopeKey);
      const document: DesktopInventoryDocument<'pipelines'> = {
        kind: 'pipelines',
        scopeKey: source.scopeKey,
        contentHash: hashDesktopInventoryPayload(source.payload),
        capturedAt,
        payload: source.payload,
      };
      if (reconcile || !this.isAccepted(document)) documents.push(document);
    }
    const removals: DesktopInventoryRemoval[] = [];
    const nonPersonalWorkspaceIds = new Set(read.nonPersonalWorkspaceIds ?? []);
    if (this.manifestLoaded && nonPersonalWorkspaceIds.size > 0) {
      const prefix = documentIdentity('pipelines', '');
      for (const identity of Array.from(this.acceptedHashes.keys())) {
        if (!identity.startsWith(prefix)) continue;
        const scopeKey = identity.slice(prefix.length);
        const scope = parseWorktreeInventoryScopeKey(scopeKey);
        if (scope && nonPersonalWorkspaceIds.has(scope.workspaceLocalId)) {
          removals.push({ kind: 'pipelines', scopeKey });
        }
      }
    }
    if (!this.manifestLoaded || !read.complete) return { documents, removals };
    const prefix = documentIdentity('pipelines', '');
    for (const identity of Array.from(this.acceptedHashes.keys())) {
      if (!identity.startsWith(prefix)) continue;
      const scopeKey = identity.slice(prefix.length);
      if (
        !currentScopeKeys.has(scopeKey) &&
        !removals.some((removal) => removal.scopeKey === scopeKey)
      ) {
        removals.push({ kind: 'pipelines', scopeKey });
      }
    }
    return { documents, removals };
  }

  private requeue(kinds: readonly DesktopInventoryKind[]): void {
    for (const kind of kinds) this.pendingKinds.add(kind);
  }

  private handleUploadFailure(
    error: unknown,
    kinds: readonly DesktopInventoryKind[],
  ): void {
    if (
      error instanceof CanopyCloudClientError &&
      isSuspendingStatus(error.status) &&
      error.isValidatedServerError
    ) {
      this.suspended = true;
      this.requeue(kinds);
      logMainProcessError('Desktop inventory sync suspended', error);
      return;
    }
    if (
      error instanceof CanopyCloudClientError &&
      error.isValidatedServerError &&
      error.status !== undefined &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 429
    ) {
      logMainProcessError('Desktop inventory sync rejected', error);
      return;
    }
    this.requeue(kinds);
    const retryAfterMs =
      error instanceof CanopyCloudClientError && error.retryAfterMs
        ? error.retryAfterMs
        : DESKTOP_INVENTORY_SYNC_RETRY_MS[
            Math.min(
              this.retryAttempt,
              DESKTOP_INVENTORY_SYNC_RETRY_MS.length - 1,
            )
          ];
    this.retryAttempt += 1;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout((): void => {
      this.retryTimer = null;
      void this.flush();
    }, retryAfterMs);
  }

  private setDeleteStatus(status: DesktopInventoryDeleteStatus): void {
    if (this.deleteStatus === status) return;
    this.deleteStatus = status;
    this.deleteHooks?.onDeleteStatusChanged(status);
  }

  private clearDeleteRetry(): void {
    if (this.deleteRetryTimer !== null) {
      clearTimeout(this.deleteRetryTimer);
      this.deleteRetryTimer = null;
    }
  }

  private kickPendingDelete(): void {
    if (
      this.disposed ||
      this.pendingDeleteAccounts.length === 0 ||
      this.deleteInFlight !== null ||
      this.deleteRefused
    ) {
      return;
    }
    this.clearDeleteRetry();
    const run = this.runPendingDelete().then(
      (succeeded): void => {
        if (this.deleteInFlight === run) this.deleteInFlight = null;
        if (succeeded) this.kickPendingDelete();
      },
      (): void => {
        if (this.deleteInFlight === run) this.deleteInFlight = null;
      },
    );
    this.deleteInFlight = run;
  }

  private signedInPendingDelete(): string | undefined {
    const keys = this.deleteHooks?.currentAccountKeys() ?? [];
    return this.pendingDeleteAccounts.find((key) => keys.includes(key));
  }

  private async runPendingDelete(): Promise<boolean> {
    const accountKey = this.signedInPendingDelete();
    if (accountKey === undefined || this.deleteHooks === null) return false;
    const hooks = this.deleteHooks;
    const accountForms: readonly string[] = [
      ...new Set([accountKey, ...hooks.currentAccountKeys()]),
    ];
    let credentials: CanopyCloudCredentialContext;
    try {
      credentials = await getCanopyCloudCredentials();
    } catch {
      return false;
    }
    if (this.disposed || this.signedInPendingDelete() !== accountKey) {
      return false;
    }
    try {
      const clientDeviceId = await getInstallId();
      const response = await requestCanopyCloudJson<unknown>(
        documentsPath(clientDeviceId),
        { method: 'DELETE', credentialContext: credentials },
      );
      if (!isDesktopInventoryDeleteResponse(response)) {
        throw new Error('Inventory delete returned an unexpected response.');
      }
    } catch (error) {
      if (this.disposed || !this.pendingDeleteAccounts.includes(accountKey)) {
        return false;
      }
      this.setDeleteStatus('failed');
      if (
        error instanceof CanopyCloudClientError &&
        error.isValidatedServerError &&
        isDeleteRefusedStatus(error.status)
      ) {
        this.deleteRefused = true;
        logMainProcessError('Desktop inventory delete refused', error);
        return false;
      }
      if (
        error instanceof CanopyCloudClientError &&
        isDeleteUnsupported(error)
      ) {
        logMainProcessError('Desktop inventory delete unsupported', error);
        this.scheduleDeleteRetry(DESKTOP_INVENTORY_DELETE_UNSUPPORTED_RETRY_MS);
        return false;
      }
      logMainProcessError('Desktop inventory delete failed', error);
      this.scheduleDeleteRetry();
      return false;
    }
    if (!this.pendingDeleteAccounts.includes(accountKey)) return false;
    this.deleteRetryAttempt = 0;
    if (this.confirmDeleteAfterAbort) {
      this.confirmDeleteAfterAbort = false;
      this.scheduleDeleteRetry(DESKTOP_INVENTORY_OPT_OUT_CONFIRM_DELAY_MS);
      return false;
    }
    this.pendingDeleteAccounts = this.pendingDeleteAccounts.filter(
      (key) => !accountForms.includes(key),
    );
    this.setDeleteStatus(
      this.pendingDeleteAccounts.length === 0 ? 'idle' : 'pending',
    );
    try {
      await hooks.onDeleteSucceeded(accountForms);
    } catch (error) {
      logMainProcessError('Desktop inventory delete marker not cleared', error);
    }
    return true;
  }

  private scheduleDeleteRetry(fixedDelayMs?: number): void {
    if (this.disposed) return;
    let delayMs = fixedDelayMs;
    if (delayMs === undefined) {
      delayMs =
        this.deleteRetryAttempt < DESKTOP_INVENTORY_SYNC_RETRY_MS.length
          ? DESKTOP_INVENTORY_SYNC_RETRY_MS[this.deleteRetryAttempt]
          : DESKTOP_INVENTORY_DELETE_STEADY_RETRY_MS;
      this.deleteRetryAttempt += 1;
    }
    this.clearDeleteRetry();
    this.deleteRetryTimer = setTimeout((): void => {
      this.deleteRetryTimer = null;
      this.kickPendingDelete();
    }, delayMs);
  }

  private kickStatusReport(): void {
    if (
      this.disposed ||
      this.statusInFlight ||
      this.statusRetryTimer !== null ||
      this.statusRefused ||
      this.statusAwaitingCredentials
    ) {
      return;
    }
    const status = this.desiredStatus;
    if (status !== 'paused' && status !== 'syncing') return;
    if (status === this.confirmedStatus || status === this.statusRejectedFor) {
      return;
    }
    this.statusInFlight = true;
    void this.runStatusReport(status).finally((): void => {
      this.statusInFlight = false;
      this.kickStatusReport();
    });
  }

  private async runStatusReport(status: 'paused' | 'syncing'): Promise<void> {
    const generation = this.statusGeneration;
    const identity = this.identityGeneration;
    const stale = (): boolean =>
      this.disposed ||
      generation !== this.statusGeneration ||
      identity !== this.identityGeneration;
    let credentials: CanopyCloudCredentialContext;
    try {
      credentials = await getCanopyCloudCredentials();
    } catch {
      if (!stale()) this.statusAwaitingCredentials = true;
      return;
    }
    if (stale()) return;
    const abort = new AbortController();
    this.statusAbort = abort;
    try {
      const clientDeviceId = await getInstallId();
      const request: DesktopInventoryDeviceStatusRequest =
        status === 'paused'
          ? {
              clientDeviceId,
              uploadsPaused: true,
              reason: 'allow_incoming_off',
            }
          : { clientDeviceId, uploadsPaused: false };
      const response = await requestCanopyCloudJson<unknown>(
        DEVICE_STATUS_PATH,
        {
          method: 'PUT',
          body: JSON.stringify(request),
          credentialContext: credentials,
          signal: abort.signal,
        },
      );
      if (stale()) return;
      if (!isDesktopInventoryDeviceStatusResponse(response)) {
        throw new Error(
          'Inventory device status returned an unexpected response.',
        );
      }
      this.confirmedStatus = status;
      this.statusRetryAttempt = 0;
      if (status === 'paused' && this.statusConfirmPending) {
        this.statusConfirmPending = false;
        this.scheduleStatusConfirm(generation);
      }
    } catch (error) {
      if (stale()) return;
      if (error instanceof CanopyCloudClientError) {
        if (
          error.isValidatedServerError &&
          isDeleteRefusedStatus(error.status)
        ) {
          this.statusRefused = true;
          logMainProcessError('Desktop inventory status refused', error);
          return;
        }
        if (error.isValidatedServerError && error.status === 400) {
          this.statusRejectedFor = status;
          logMainProcessError('Desktop inventory status rejected', error);
          return;
        }
        if (isDeleteUnsupported(error)) {
          this.scheduleStatusRetry(
            DESKTOP_INVENTORY_STATUS_UNSUPPORTED_RETRY_MS,
          );
          return;
        }
        if (error.status === 404) {
          this.scheduleStatusRetry(
            this.statusRetryAttempt < DESKTOP_INVENTORY_SYNC_RETRY_MS.length
              ? undefined
              : DESKTOP_INVENTORY_STATUS_UNSUPPORTED_RETRY_MS,
          );
          return;
        }
      }
      logMainProcessError('Desktop inventory status failed', error);
      this.scheduleStatusRetry();
    } finally {
      if (this.statusAbort === abort) this.statusAbort = null;
    }
  }

  private scheduleStatusRetry(fixedDelayMs?: number): void {
    if (this.disposed) return;
    let delayMs = fixedDelayMs;
    if (delayMs === undefined) {
      delayMs =
        this.statusRetryAttempt < DESKTOP_INVENTORY_SYNC_RETRY_MS.length
          ? DESKTOP_INVENTORY_SYNC_RETRY_MS[this.statusRetryAttempt]
          : DESKTOP_INVENTORY_DELETE_STEADY_RETRY_MS;
      this.statusRetryAttempt += 1;
    }
    this.clearStatusRetry();
    this.statusRetryTimer = setTimeout((): void => {
      this.statusRetryTimer = null;
      this.kickStatusReport();
    }, delayMs);
  }

  private scheduleStatusConfirm(generation: number): void {
    this.clearStatusConfirm();
    this.statusConfirmTimer = setTimeout((): void => {
      this.statusConfirmTimer = null;
      if (
        this.disposed ||
        generation !== this.statusGeneration ||
        this.desiredStatus !== 'paused'
      ) {
        return;
      }
      this.confirmedStatus = null;
      this.kickStatusReport();
    }, DESKTOP_INVENTORY_OPT_OUT_CONFIRM_DELAY_MS);
  }

  private resetStatusReports(): void {
    this.statusGeneration += 1;
    this.statusAbort?.abort();
    this.statusAbort = null;
    this.clearStatusRetry();
    this.clearStatusConfirm();
    this.confirmedStatus = null;
    this.statusConfirmPending = false;
    this.statusRetryAttempt = 0;
    this.statusRefused = false;
    this.statusAwaitingCredentials = false;
    this.statusRejectedFor = null;
  }

  private clearStatusRetry(): void {
    if (this.statusRetryTimer !== null) {
      clearTimeout(this.statusRetryTimer);
      this.statusRetryTimer = null;
    }
  }

  private clearStatusConfirm(): void {
    if (this.statusConfirmTimer !== null) {
      clearTimeout(this.statusConfirmTimer);
      this.statusConfirmTimer = null;
    }
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.clearDeleteRetry();
    this.resetStatusReports();
    this.flushAbort?.abort();
    if (this.reconcileTimer !== null) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    this.pendingKinds.clear();
  }
}

function documentsPath(clientDeviceId: string): string {
  return `/api/v1/${BRAND.web.apiNamespace}/desktop-inventory/documents?clientDeviceId=${encodeURIComponent(clientDeviceId)}`;
}

let singleton: DesktopInventorySyncService | null = null;

export function getDesktopInventorySyncService(): DesktopInventorySyncService {
  if (!singleton) singleton = new DesktopInventorySyncService();
  return singleton;
}
