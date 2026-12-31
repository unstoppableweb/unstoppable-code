import { join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { CollectionStore } from '@canopy/core-runtime/node/catalog/collection-store';
import type { DaemonCloudEndpoint } from '@canopy/core-runtime/node/cloud-account/daemon';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon-services';
import {
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  findLocalInstallReceipt,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import type {
  CoreCoworkTemplateBuildPorts,
  CoworkTemplateBuildAccountMcpConnection,
  CoworkTemplateBuildCollection,
  CoworkTemplateBuildSkillRow,
} from '@canopy/core-runtime/node/workspace/cowork-chat-project-module';
import { workspaceContextStoreOf } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  ResourceContextRefusal,
  decideAccountResourceContext,
  type ResourceContextAccount,
} from '@canopy/core-runtime/node/workspace/resource-context-guard';
import { publicShareSnapshotApiPath } from '@canopy/protocol/share-deep-link';
import { isSameWorkspaceContext } from '@canopy/protocol/workspace-context';
import { readDaemonAccountMcpList } from './account-mcp-ref-reader';
import {
  daemonResourceContextPolicy,
  readResourceContextAccount,
} from './resource-context-ports';

const SAFE_COLLECTION_ID = /^[a-f0-9-]+$/;
const STORED_SKILL_FILTER_PASSES = 3;
const PUBLIC_SHARE_TIMEOUT_MS = 15_000;
const MAX_PUBLIC_SHARE_BYTES = 2 * 1024 * 1024;
const NEVER = { kind: 'never' } as const;

const resourceContextPolicy = daemonResourceContextPolicy;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeExpectedAccountId(
  expectedCloudAccountId: string | undefined,
): string | null {
  if (
    typeof expectedCloudAccountId !== 'string' ||
    expectedCloudAccountId.trim().length === 0
  ) {
    return null;
  }
  return expectedCloudAccountId;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isCancellationError(
  error: unknown,
  signal: AbortSignal | undefined,
): boolean {
  return (
    Boolean(signal?.aborted) ||
    isAbortError(error) ||
    (error instanceof CanopyOperationError &&
      error.payload.kind === 'cancelled')
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new CanopyOperationError({
    kind: 'cancelled',
    message: 'Template build was cancelled.',
    retry: NEVER,
  });
}

function translateCollectionSharedError(
  error: unknown,
  signal: AbortSignal | undefined,
): never {
  if (isCancellationError(error, signal)) {
    throw new CanopyOperationError(
      {
        kind: 'cancelled',
        message:
          error instanceof CanopyOperationError
            ? error.payload.message
            : 'Template build was cancelled.',
        retry: NEVER,
      },
      error,
    );
  }
  if (error instanceof CanopyOperationError) {
    const { code, kind, message, details, retry } = error.payload;
    const queryRetry =
      retry.kind === 'same_request'
        ? retry.delayMs === undefined
          ? ({ kind: 'same_request' } as const)
          : ({ kind: 'same_request', delayMs: retry.delayMs } as const)
        : NEVER;
    if (
      code === 'core.catalog.collection.shared.notFound' ||
      kind === 'not_found'
    ) {
      throw new CanopyOperationError(
        {
          kind: 'not_found',
          code: 'core.workspace.templateShare.resourceContextDenied',
          message,
          retry: NEVER,
          ...(details !== undefined && { details }),
        },
        error,
      );
    }
    if (
      kind === 'permission_denied' ||
      code === 'core.catalog.collection.shared.accountMismatch'
    ) {
      throw new CanopyOperationError(
        {
          kind:
            kind === 'permission_denied'
              ? 'permission_denied'
              : 'failed_precondition',
          code: 'core.workspace.templateShare.resourceContextDenied',
          message,
          retry: NEVER,
          ...(details !== undefined && { details }),
        },
        error,
      );
    }
    if (kind === 'unauthenticated') {
      throw new CanopyOperationError(
        {
          kind: 'unauthenticated',
          code: 'core.workspace.templateShare.unauthenticated',
          message,
          retry: NEVER,
          ...(details !== undefined && { details }),
        },
        error,
      );
    }
    throw new CanopyOperationError(
      {
        kind,
        code: 'core.workspace.templateShare.unavailable',
        message,
        retry: queryRetry,
        ...(details !== undefined && { details }),
      },
      error,
    );
  }
  throw error;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ResourceContextRefusal('access-removed', false);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const combined = Buffer.concat(chunks, total);
    return combined.toString('utf8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > maxBytes) {
    throw new ResourceContextRefusal('access-removed', false);
  }
  return text;
}

function internalDaemonContext(
  authorityId: string,
  consumer: string,
  expectedCloudAccountId: string | undefined,
  signal: AbortSignal | undefined,
): CanopyHandlerContext {
  return {
    requestId: consumer,
    caller: {
      principalId: 'core',
      clientInstanceId: consumer,
      authorityId,
      interfaceKind: 'daemon',
      grants: ['core.catalog.read'],
    },
    signal: signal ?? new AbortController().signal,
    metadata:
      expectedCloudAccountId !== undefined && expectedCloudAccountId.length > 0
        ? { expectedCloudAccountId }
        : {},
  };
}

async function verifyPublicCollectionShare(
  cloud: DaemonCloudEndpoint | null,
  remoteId: string,
  fetcher: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<void> {
  if (!cloud) {
    throw new ResourceContextRefusal('access-removed', false);
  }
  const timeout = AbortSignal.timeout(PUBLIC_SHARE_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const path = publicShareSnapshotApiPath(
    cloud.apiNamespace,
    'collection',
    remoteId,
  );
  let response: Response;
  try {
    response = await fetcher(`${cloud.baseUrl}${path}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: combined,
    });
  } catch (error) {
    if (signal?.aborted) {
      throw new CanopyOperationError(
        {
          kind: 'cancelled',
          message: 'Template build was cancelled.',
          retry: NEVER,
        },
        error,
      );
    }
    if (
      timeout.aborted ||
      (error instanceof Error && error.name === 'TimeoutError')
    ) {
      throw new CanopyOperationError(
        {
          kind: 'deadline_exceeded',
          code: 'core.workspace.templateShare.unavailable',
          message: 'Public Collection share verification timed out.',
          retry: { kind: 'same_request' },
        },
        error,
      );
    }
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        code: 'core.workspace.templateShare.unavailable',
        message: 'Unable to verify public Collection share.',
        retry: { kind: 'same_request' },
      },
      error,
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResourceContextRefusal('access-removed', false);
  }
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_PUBLIC_SHARE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResourceContextRefusal('access-removed', false);
  }
  let text: string;
  try {
    text = await readBoundedResponseText(response, MAX_PUBLIC_SHARE_BYTES);
  } catch (error) {
    if (error instanceof ResourceContextRefusal) throw error;
    if (signal?.aborted) {
      throw new CanopyOperationError(
        {
          kind: 'cancelled',
          message: 'Template build was cancelled.',
          retry: NEVER,
        },
        error,
      );
    }
    throw new CanopyOperationError(
      {
        kind:
          timeout.aborted ||
          (error instanceof Error && error.name === 'TimeoutError')
            ? 'deadline_exceeded'
            : 'unavailable',
        code: 'core.workspace.templateShare.unavailable',
        message: 'Unable to verify public Collection share.',
        retry: { kind: 'same_request' },
      },
      error,
    );
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) {
      throw new ResourceContextRefusal('access-removed', false);
    }
  } catch (error) {
    if (error instanceof ResourceContextRefusal) throw error;
    throw new ResourceContextRefusal('access-removed', false);
  }
}

export interface DaemonCoworkTemplateBuildHostOptions {
  readonly dataRoot: string;
  readonly authorityId: string;
  readonly collectionStore?: CollectionStore;
  readonly mcpAccountOps?: RuntimeModule;
  readonly skillShared?: RuntimeModule;
  readonly collectionShared?: RuntimeModule;
  readonly workspaceContext?: RuntimeModule;
  readonly cloudAccount?: DaemonCloudAccountServices;
  readonly cloud: DaemonCloudEndpoint | null;
  readonly fetch?: typeof globalThis.fetch;
}

/**
 * Composes core-daemon's read-only host ports for
 * `core.workspace.templateShare.document.build` (CAN-9912 L6):
 * - Collection reads through the daemon's single `CollectionStore`, guarded by
 *   read-only install receipts + `workspaceContext` + `collectionShared`
 * - Account MCP connection reads through `core.catalog.mcpAccount.list`
 * - Skill resource-context filtering through read-only install receipts +
 *   `workspaceContext` + `skillShared` (`core.catalog.skill.shared.get`).
 */
export function createDaemonCoworkTemplateBuildPorts(
  options: DaemonCoworkTemplateBuildHostOptions,
): CoreCoworkTemplateBuildPorts {
  const contextStore = options.workspaceContext
    ? workspaceContextStoreOf(options.workspaceContext)
    : undefined;
  const receiptsPath = join(
    options.dataRoot,
    RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  );
  const fetcher = options.fetch ?? globalThis.fetch;

  async function readAccount(): Promise<ResourceContextAccount> {
    if (!options.cloudAccount) {
      return { status: 'unavailable' as const, entry: null };
    }
    return readResourceContextAccount(options.cloudAccount).catch(() => ({
      status: 'unavailable' as const,
      entry: null,
    }));
  }

  async function fetchSharedCollectionOwner(
    collectionId: string,
    accountId: string,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const getHandler =
      options.collectionShared?.handlers.queries[
        'core.catalog.collection.shared.get'
      ];
    if (!getHandler) {
      throw new ResourceContextRefusal('access-removed', false);
    }
    let raw: unknown;
    try {
      raw = await getHandler(
        { collectionId },
        internalDaemonContext(
          options.authorityId,
          'daemon-cowork-template-build-collection',
          accountId,
          signal,
        ),
      );
    } catch (error) {
      return translateCollectionSharedError(error, signal);
    }
    return isRecord(raw) ? raw.owner : undefined;
  }

  async function fetchSharedSkillOwner(
    skillId: string,
    accountId: string,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const getHandler =
      options.skillShared?.handlers.queries['core.catalog.skill.shared.get'];
    if (!getHandler) {
      throw new ResourceContextRefusal('access-removed', false);
    }
    const raw: unknown = await getHandler(
      { skillId },
      internalDaemonContext(
        options.authorityId,
        'daemon-cowork-template-build-skill',
        accountId,
        signal,
      ),
    );
    return isRecord(raw) ? raw.owner : undefined;
  }

  async function loadCollection(
    id: string,
    expectedCloudAccountId: string | undefined,
    signal?: AbortSignal,
  ): Promise<CoworkTemplateBuildCollection | null> {
    if (!id || !SAFE_COLLECTION_ID.test(id)) {
      throw new Error(`Invalid Collection id: ${id}`);
    }
    if (!options.collectionStore) {
      return null;
    }
    throwIfAborted(signal);
    const expectedAccountId = normalizeExpectedAccountId(
      expectedCloudAccountId,
    );

    const activeContextStore =
      contextStore !== undefined && contextStore.organizationProjectsAvailable()
        ? contextStore
        : null;

    let beforeSnapshot:
      | Awaited<ReturnType<NonNullable<typeof contextStore>['get']>>
      | undefined;

    if (activeContextStore) {
      beforeSnapshot = await activeContextStore.get();
      if (beforeSnapshot.accountEpoch === 0) {
        throw new ResourceContextRefusal('context-unavailable', false);
      }
      const account = await readAccount();
      const syncedAccountId = activeContextStore.accountId();
      if (
        account.status === 'ok' &&
        (account.entry?.accountId ?? null) !== syncedAccountId
      ) {
        if (
          (await activeContextStore.get()).accountEpoch !==
          beforeSnapshot.accountEpoch
        ) {
          throw new ResourceContextRefusal('access-removed', true);
        }
        throw new ResourceContextRefusal('context-unavailable', false);
      }
      const currentAccountId =
        account.status === 'ok' ? (account.entry?.accountId ?? null) : null;
      const authenticatedAccountId =
        expectedAccountId !== null &&
        currentAccountId !== null &&
        expectedAccountId === currentAccountId
          ? expectedAccountId
          : null;
      const effectiveAccount: ResourceContextAccount =
        expectedAccountId === null
          ? { status: 'ok', entry: null }
          : authenticatedAccountId !== null
            ? account
            : { status: 'unavailable', entry: null };
      const binding = await findLocalInstallReceipt(
        receiptsPath,
        'collections',
        id,
      );
      if (!binding) {
        const afterCheck = await activeContextStore.get();
        const decision = decideAccountResourceContext(
          resourceContextPolicy,
          {
            resource: { owner: { type: 'user', id: 'local', name: null } },
            invocation: { mode: 'foreground', context: beforeSnapshot.context },
          },
          effectiveAccount,
          beforeSnapshot.context,
          afterCheck.accountEpoch !== beforeSnapshot.accountEpoch,
        );
        if (!decision.allow) {
          throw new ResourceContextRefusal(decision.reason, true);
        }
      } else {
        const isPublic = binding.receipt.sourceKind === 'public-share';
        if (
          !isPublic &&
          (authenticatedAccountId === null ||
            binding.accountId !== authenticatedAccountId)
        ) {
          throw new ResourceContextRefusal('access-removed', true);
        }
        let owner: unknown;
        if (isPublic) {
          await verifyPublicCollectionShare(
            options.cloud,
            binding.receipt.remoteId,
            fetcher,
            signal,
          );
          owner = { shareScope: 'private' };
        } else {
          if (authenticatedAccountId === null) {
            throw new ResourceContextRefusal('access-removed', true);
          }
          owner = await fetchSharedCollectionOwner(
            binding.receipt.remoteId,
            authenticatedAccountId,
            signal,
          );
        }
        const afterCheck = await activeContextStore.get();
        const decision = decideAccountResourceContext(
          resourceContextPolicy,
          {
            resource: { owner, provenance: binding.receipt },
            invocation: { mode: 'foreground', context: beforeSnapshot.context },
          },
          effectiveAccount,
          beforeSnapshot.context,
          afterCheck.accountEpoch !== beforeSnapshot.accountEpoch,
        );
        if (!decision.allow) {
          throw new ResourceContextRefusal(decision.reason, true);
        }
      }
    }

    let { read } = await options.collectionStore.readConfig(id, false, signal);
    if (read.status === 'missing') {
      ({ read } = await options.collectionStore.readConfig(id, true, signal));
    }
    if (read.status === 'failed') {
      throw new Error(read.message);
    }
    if (read.status === 'missing') {
      if (activeContextStore && beforeSnapshot) {
        const afterSnapshot = await activeContextStore.get();
        if (
          afterSnapshot.accountEpoch !== beforeSnapshot.accountEpoch ||
          afterSnapshot.revision !== beforeSnapshot.revision ||
          !isSameWorkspaceContext(afterSnapshot.context, beforeSnapshot.context)
        ) {
          throw new ResourceContextRefusal('context-mismatch', true);
        }
      }
      return null;
    }

    if (activeContextStore && beforeSnapshot && read.collection.sharedSource) {
      const account = await readAccount();
      const currentAccountId =
        account.status === 'ok' ? (account.entry?.accountId ?? null) : null;
      const authenticatedAccountId =
        expectedAccountId !== null &&
        currentAccountId !== null &&
        expectedAccountId === currentAccountId
          ? expectedAccountId
          : null;
      const effectiveAccount: ResourceContextAccount =
        expectedAccountId === null
          ? { status: 'ok', entry: null }
          : authenticatedAccountId !== null
            ? account
            : { status: 'unavailable', entry: null };
      const source = read.collection.sharedSource;
      let owner: unknown;
      if (source.fromPublicShare) {
        await verifyPublicCollectionShare(
          options.cloud,
          source.remoteId,
          fetcher,
          signal,
        );
        owner = { shareScope: 'private' };
      } else {
        if (authenticatedAccountId === null) {
          throw new ResourceContextRefusal('access-removed', true);
        }
        owner = await fetchSharedCollectionOwner(
          source.remoteId,
          authenticatedAccountId,
          signal,
        );
      }
      const afterSource = await activeContextStore.get();
      const decision = decideAccountResourceContext(
        resourceContextPolicy,
        {
          resource: { owner },
          invocation: { mode: 'foreground', context: beforeSnapshot.context },
        },
        effectiveAccount,
        beforeSnapshot.context,
        afterSource.accountEpoch !== beforeSnapshot.accountEpoch,
      );
      if (!decision.allow) {
        throw new ResourceContextRefusal(decision.reason, true);
      }
    }

    if (activeContextStore && beforeSnapshot) {
      const afterSnapshot = await activeContextStore.get();
      if (
        afterSnapshot.accountEpoch !== beforeSnapshot.accountEpoch ||
        afterSnapshot.revision !== beforeSnapshot.revision ||
        !isSameWorkspaceContext(afterSnapshot.context, beforeSnapshot.context)
      ) {
        throw new ResourceContextRefusal('context-mismatch', true);
      }
    }

    return {
      skills: read.collection.skills,
      plugins: read.collection.plugins,
      mcpServers: read.collection.mcpServers,
    };
  }

  async function loadAccountConnections(
    expectedCloudAccountId: string | undefined,
    signal?: AbortSignal,
  ): Promise<readonly CoworkTemplateBuildAccountMcpConnection[]> {
    const expectedAccountId = normalizeExpectedAccountId(
      expectedCloudAccountId,
    );
    if (
      !options.mcpAccountOps ||
      !options.cloud ||
      expectedAccountId === null
    ) {
      return [];
    }
    const rows = await readDaemonAccountMcpList(
      options.mcpAccountOps,
      options.authorityId,
      expectedAccountId,
      {
        signal: signal ?? new AbortController().signal,
        consumer: 'daemon-cowork-template-build',
      },
    ).catch((): null => null);
    if (!rows) return [];
    return rows.map((row) => ({
      id: row.id,
      serverKey: row.serverKey,
      configId: row.configId,
      kind: row.kind,
    }));
  }

  async function filterStoredSkillContexts(
    rows: readonly CoworkTemplateBuildSkillRow[],
    expectedCloudAccountId: string | undefined,
    signal?: AbortSignal,
  ): Promise<readonly CoworkTemplateBuildSkillRow[]> {
    if (rows.length === 0) return rows;
    if (!contextStore || !contextStore.organizationProjectsAvailable()) {
      return rows;
    }
    const expectedAccountId = normalizeExpectedAccountId(
      expectedCloudAccountId,
    );

    for (let pass = 1; pass <= STORED_SKILL_FILTER_PASSES; pass += 1) {
      throwIfAborted(signal);
      const before = await contextStore.get();
      if (before.accountEpoch === 0) {
        throw new ResourceContextRefusal('context-unavailable', false);
      }
      const account = await readAccount();
      const syncedAccountId = contextStore.accountId();
      if (
        account.status === 'ok' &&
        (account.entry?.accountId ?? null) !== syncedAccountId
      ) {
        if ((await contextStore.get()).accountEpoch !== before.accountEpoch) {
          throw new ResourceContextRefusal('access-removed', true);
        }
        throw new ResourceContextRefusal('context-unavailable', false);
      }
      const currentAccountId =
        account.status === 'ok' ? (account.entry?.accountId ?? null) : null;
      const authenticatedAccountId =
        expectedAccountId !== null &&
        currentAccountId !== null &&
        expectedAccountId === currentAccountId
          ? expectedAccountId
          : null;
      const effectiveAccount: ResourceContextAccount =
        expectedAccountId === null
          ? { status: 'ok', entry: null }
          : authenticatedAccountId !== null
            ? account
            : { status: 'unavailable', entry: null };

      const allowed = await Promise.all(
        rows.map(async (row): Promise<boolean> => {
          throwIfAborted(signal);
          try {
            const localId = `${row.sourceId}/${row.name}`;
            const binding = await findLocalInstallReceipt(
              receiptsPath,
              'skills',
              localId,
            );
            if (!binding) {
              const current = await contextStore.get();
              const decision = decideAccountResourceContext(
                resourceContextPolicy,
                {
                  resource: {
                    owner: { type: 'user', id: 'local', name: null },
                  },
                  invocation: { mode: 'foreground', context: before.context },
                },
                effectiveAccount,
                before.context,
                current.accountEpoch !== before.accountEpoch,
              );
              return decision.allow;
            }
            if (
              authenticatedAccountId === null ||
              binding.accountId !== authenticatedAccountId
            ) {
              return false;
            }
            const owner = await fetchSharedSkillOwner(
              binding.receipt.remoteId,
              authenticatedAccountId,
              signal,
            );
            const current = await contextStore.get();
            const decision = decideAccountResourceContext(
              resourceContextPolicy,
              {
                resource: { owner, provenance: binding.receipt },
                invocation: { mode: 'foreground', context: before.context },
              },
              effectiveAccount,
              before.context,
              current.accountEpoch !== before.accountEpoch,
            );
            return decision.allow;
          } catch (error) {
            if (isCancellationError(error, signal)) {
              throw error;
            }
            return false;
          }
        }),
      );

      const after = await contextStore.get();
      const unchanged =
        after.accountEpoch === before.accountEpoch &&
        after.revision === before.revision &&
        isSameWorkspaceContext(after.context, before.context);
      if (unchanged) {
        return rows.filter((_row, index) => allowed[index]);
      }
      if (pass === STORED_SKILL_FILTER_PASSES) {
        throw new ResourceContextRefusal('context-mismatch', true);
      }
    }

    return [];
  }

  return {
    loadCollection,
    loadAccountConnections,
    filterStoredSkillContexts,
  };
}
