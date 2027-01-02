import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  SKILL_REPLACEMENT_JOURNAL,
  getSkillSourceDirectoryName,
} from '@canopy/core-runtime/node/catalog/skill-source-directory';
import {
  SkillContextReadError,
  type SkillInstallShare,
  type SkillStoreRowAccess,
} from '@canopy/core-runtime/node/catalog/skill-store-reads';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon-services';
import { readCapabilityPackageInstalls } from '@canopy/core-runtime/node/pipeline/package-installs/read';
import {
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  findLocalInstallReceipt,
  normalizeReceipt,
  readReceipts,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import {
  workspaceContextStoreOf,
  type DaemonWorkspaceContextHeld,
  type DaemonWorkspaceContextStore,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  ResourceContextRefusal,
  decideAccountResourceContext,
  type ResourceContextAccount,
} from '@canopy/core-runtime/node/workspace/resource-context-guard';
import type {
  CatalogSkillExpectedContext,
  CatalogSkillRef,
} from '@canopy/protocol/canopy-core';
import {
  isInstallReceipt,
  normalizeInstallReceiptDisplayNames,
  type InstallReceipt,
} from '@canopy/protocol/install-receipt';
import { CUSTOM_SKILL_SOURCE_ID } from '@canopy/protocol/skills';
import { isSameWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  readResourceContextAccount,
  resourceContextPolicy,
} from './resource-context-ports';

const SETTLED_READ_PASSES = 3;
const LOCAL_OWNER = { type: 'user', id: 'local', name: null } as const;

type Binding = Awaited<ReturnType<typeof findLocalInstallReceipt>>;

interface Scope {
  readonly store: DaemonWorkspaceContextStore;
  readonly held: DaemonWorkspaceContextHeld;
  readonly account: ResourceContextAccount;
  readonly owners: Map<string, Promise<unknown>>;
}

export interface DaemonSkillContextOptions {
  readonly dataRoot: string;
  readonly authorityId: string;
  readonly platform: NodeJS.Platform;
  readonly workspaceContext?: RuntimeModule;
  readonly cloudAccount?: Pick<DaemonCloudAccountServices, 'custody'>;
  readonly skillShared?: RuntimeModule;
}

export interface DaemonSkillAccess {
  readonly contextEnforced: boolean;
  readonly filter: (localIds: readonly string[]) => Promise<readonly boolean[]>;
}

export interface DaemonSkillContext {
  scoped<T>(
    request: {
      readonly expectedContext?: CatalogSkillExpectedContext | undefined;
    },
    signal: AbortSignal,
    read: (access: DaemonSkillAccess) => Promise<T>,
  ): Promise<T>;
  list<T>(
    request: {
      readonly expectedContext?: CatalogSkillExpectedContext | undefined;
      readonly includeShareState?: boolean | undefined;
    },
    signal: AbortSignal,
    read: (access: SkillStoreRowAccess | undefined) => Promise<T>,
  ): Promise<T>;
  read<T>(
    request: {
      readonly skill: CatalogSkillRef;
      readonly expectedContext?: CatalogSkillExpectedContext | undefined;
    },
    signal: AbortSignal,
    read: () => Promise<T>,
  ): Promise<T>;
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return false;
    throw error;
  }
}

export function createDaemonSkillContext(
  options: DaemonSkillContextOptions,
): DaemonSkillContext {
  const receiptsFile = join(
    options.dataRoot,
    RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  );
  const customSkillsDir = join(
    options.dataRoot,
    'skills',
    getSkillSourceDirectoryName(CUSTOM_SKILL_SOURCE_ID, options.platform),
  );

  async function readAccount(): Promise<ResourceContextAccount> {
    const unavailable = { status: 'unavailable', entry: null } as const;
    return options.cloudAccount
      ? readResourceContextAccount(options.cloudAccount).catch(
          () => unavailable,
        )
      : unavailable;
  }

  async function open(
    expected: CatalogSkillExpectedContext | undefined,
  ): Promise<Scope> {
    const store =
      options.workspaceContext &&
      workspaceContextStoreOf(options.workspaceContext);
    if (!store) throw new SkillContextReadError('context_not_ready');
    const held = await store.hold((current) => Promise.resolve(current));
    if (held.snapshot.accountEpoch === 0)
      throw new SkillContextReadError('context_not_ready');
    if (
      expected &&
      (expected.accountId !== held.accountId ||
        expected.revision !== held.snapshot.revision ||
        !isSameWorkspaceContext(expected.context, held.snapshot.context))
    )
      throw new SkillContextReadError('context_not_current');
    const account = await readAccount();
    const custodian =
      account.status === 'ok' ? (account.entry?.accountId ?? null) : null;
    if (
      held.organizationProjectsAvailable &&
      (account.status === 'ok' || held.accountId !== null) &&
      custodian !== held.accountId
    )
      throw new SkillContextReadError('context_not_ready');
    return { store, held, account, owners: new Map() };
  }

  async function unmoved(scope: Scope): Promise<boolean> {
    if (
      scope.held.organizationProjectsAvailable &&
      !isDeepStrictEqual(await readAccount(), scope.account)
    )
      return false;
    await scope.store.get();
    return scope.store.isCurrent(scope.held);
  }

  async function settledRead<T>(
    expected: CatalogSkillExpectedContext | undefined,
    signal: AbortSignal,
    work: (scope: Scope) => Promise<T>,
  ): Promise<T> {
    for (let pass = 1; pass <= SETTLED_READ_PASSES; pass += 1) {
      signal.throwIfAborted();
      const scope = await open(expected);
      let settle: () => T;
      try {
        const value = await work(scope);
        settle = (): T => value;
      } catch (error) {
        signal.throwIfAborted();
        settle = (): never => {
          throw error;
        };
      }
      if (await unmoved(scope)) return settle();
    }
    throw new SkillContextReadError('context_changed');
  }

  async function readOwner(
    scope: Scope,
    remoteId: string,
    accountId: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    const get =
      options.skillShared?.handlers.queries['core.catalog.skill.shared.get'];
    if (!get) throw new SkillContextReadError('context_not_ready');
    const known = scope.owners.get(remoteId);
    if (known) return known;
    const owner = (async (): Promise<unknown> => {
      let detail: unknown;
      try {
        detail = await get(
          { skillId: remoteId },
          {
            requestId: 'daemon-skill-context',
            caller: {
              principalId: 'core',
              clientInstanceId: 'daemon-skill-context',
              authorityId: options.authorityId,
              interfaceKind: 'daemon',
              grants: ['core.catalog.read'],
            },
            signal,
            metadata: { expectedCloudAccountId: accountId },
          },
        );
      } catch {
        throw new SkillContextReadError('owner_unreadable');
      }
      return typeof detail === 'object' && detail !== null && 'owner' in detail
        ? detail.owner
        : undefined;
    })();
    scope.owners.set(remoteId, owner);
    return owner;
  }

  async function bindingOf(localId: string): Promise<Binding> {
    try {
      return await findLocalInstallReceipt(receiptsFile, 'skills', localId);
    } catch {
      throw new SkillContextReadError('owner_unreadable');
    }
  }

  async function authorize(
    scope: Scope,
    localId: string,
    signal: AbortSignal,
  ): Promise<Binding> {
    const binding = await bindingOf(localId);
    const accountId = scope.account.entry?.accountId;
    if (binding && (!accountId || binding.accountId !== accountId))
      throw new ResourceContextRefusal('access-removed', false);
    const owner =
      binding && accountId
        ? await readOwner(scope, binding.receipt.remoteId, accountId, signal)
        : LOCAL_OWNER;
    if (
      resourceContextPolicy.classifyResourceOwner(owner, { strict: true }) ===
      'unknown'
    )
      throw new ResourceContextRefusal('unknown-provenance', true);
    const { context } = scope.held.snapshot;
    const decision = decideAccountResourceContext(
      resourceContextPolicy,
      {
        resource: { owner, ...(binding && { provenance: binding.receipt }) },
        invocation: { mode: 'foreground', context },
      },
      scope.account,
      context,
      false,
    );
    if (!decision.allow)
      throw new ResourceContextRefusal(decision.reason, true);
    return binding;
  }

  function allowed(
    scope: Scope,
    localIds: readonly string[],
    signal: AbortSignal,
  ): Promise<readonly boolean[]> {
    if (!scope.held.organizationProjectsAvailable)
      return Promise.resolve(localIds.map(() => true));
    return Promise.all(
      localIds.map(async (localId): Promise<boolean> => {
        try {
          await authorize(scope, localId, signal);
          return true;
        } catch (error) {
          signal.throwIfAborted();
          if (
            error instanceof SkillContextReadError &&
            error.reason === 'context_not_ready'
          )
            throw error;
          return false;
        }
      }),
    );
  }

  async function installShares(
    scope: Scope,
    localIds: readonly string[],
  ): Promise<ReadonlyMap<string, SkillInstallShare>> {
    const shares = new Map<string, SkillInstallShare>();
    const accountId = scope.account.entry?.accountId;
    if (!accountId) return shares;
    const { byAccount } = await readReceipts(receiptsFile, true);
    const rows = Object.prototype.hasOwnProperty.call(byAccount, accountId)
      ? byAccount[accountId]
      : [];
    const wanted = new Set(localIds);
    const newest = new Map<string, { receipt: InstallReceipt; at: number }>();
    for (const row of rows) {
      if (!isInstallReceipt(row))
        throw new Error('Invalid resource install receipt');
      if (row.family !== 'skills') continue;
      const receipt = normalizeReceipt(row);
      const at = Date.parse(receipt.authorizedAt);
      for (const localId of receipt.localResourceIds ?? []) {
        const current = newest.get(localId);
        if (wanted.has(localId) && (current === undefined || at > current.at))
          newest.set(localId, { receipt, at });
      }
    }
    if (newest.size === 0) return shares;
    const packages = await readCapabilityPackageInstalls(options.dataRoot);
    for (const [localId, { receipt }] of newest) {
      const name = localId.slice(localId.lastIndexOf('/') + 1);
      const installed = packages.find(
        (record) =>
          record.owner.kind === 'skill' &&
          record.owner.localId === name &&
          record.originExternalId === receipt.remoteId &&
          record.supportingFilesComplete !== false &&
          record.distributionMode !== 'definition_only',
      );
      const contentHash =
        receipt.localContentHashes?.[localId] ??
        (receipt.localResourceIds?.length === 1 && !receipt.localContentHashes
          ? receipt.hash
          : undefined);
      shares.set(localId, {
        remoteId: receipt.remoteId,
        ...((await exists(
          join(customSkillsDir, name, SKILL_REPLACEMENT_JOURNAL),
        )) && { replacementPending: true }),
        shareScope: receipt.shareScope,
        ownerContext: receipt.ownerContext,
        ...(contentHash && { contentHash }),
        authorizedAt: receipt.authorizedAt,
        ...normalizeInstallReceiptDisplayNames(receipt),
        ...(installed &&
          'packageDigest' in installed && {
            packageDigest: installed.packageDigest,
          }),
      });
    }
    return shares;
  }

  return {
    scoped: ({ expectedContext }, signal, read) =>
      settledRead(expectedContext, signal, async (scope) => {
        const contextEnforced = scope.held.organizationProjectsAvailable;
        if (expectedContext && !contextEnforced)
          throw new SkillContextReadError('context_not_current');
        return await read({
          contextEnforced,
          filter: (localIds) => allowed(scope, localIds, signal),
        });
      }),
    list: ({ expectedContext, includeShareState = false }, signal, read) =>
      settledRead(expectedContext, signal, (scope) =>
        read({
          includeShareState,
          filter: (localIds) => allowed(scope, localIds, signal),
          installShares: async (localIds) => {
            if (!scope.held.organizationProjectsAvailable) return new Map();
            try {
              if (scope.account.status !== 'ok')
                throw new Error('Account verification failed');
              return await installShares(scope, localIds);
            } catch {
              if (includeShareState)
                throw new SkillContextReadError('share_state_unreadable');
              return new Map();
            }
          },
        }),
      ),
    read: ({ skill, expectedContext }, signal, read) =>
      settledRead(expectedContext, signal, async (scope) => {
        if (!scope.held.organizationProjectsAvailable) return read();
        const localId = `${skill.sourceId}/${skill.skillName}`;
        const before = await authorize(scope, localId, signal);
        const value = await read();
        if (!isDeepStrictEqual(await bindingOf(localId), before))
          throw new SkillContextReadError('context_changed');
        return value;
      }),
  };
}
