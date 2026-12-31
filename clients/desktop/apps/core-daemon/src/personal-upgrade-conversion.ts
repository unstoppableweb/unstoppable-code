import { access, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon';
import type { CloudAccountRequestRefusal } from '@canopy/core-runtime/node/cloud-account/request-port';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import type { OrgProjectCatalogService } from '@canopy/core-runtime/node/org-projects/catalog-service';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { readW5ManifestView } from '@canopy/core-runtime/node/w5/workspace-metadata/manifest-edit';
import { normalizeCoreWorkspaceActivitySectionOrder } from '@canopy/core-runtime/node/workspace/core-workspace-projection';
import { w5CoreWorkspaceManifestRead } from '@canopy/core-runtime/node/workspace/core-workspace-w5-reads';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  createCorePersonalUpgradeConversionModule,
  createPersonalUpgradeConversionService,
  PersonalUpgradeAccountChangedError,
  PersonalUpgradeDestinationUnavailableError,
  PersonalUpgradeStorageUnavailableError,
  type PersonalUpgradeConversionService,
  type PersonalUpgradeIdentity,
  type PersonalUpgradeMaterializationPort,
  type PersonalUpgradeWorkspace,
} from '@canopy/core-runtime/node/workspace/personal-upgrade-conversion';
import {
  createPersonalUpgradeJournal,
  PERSONAL_UPGRADE_JOURNAL_FILENAME,
} from '@canopy/core-runtime/node/workspace/personal-upgrade-journal';
import { normalizeSuppressedRepoIds } from '@canopy/core-runtime/node/workspace/source-overlay';
import {
  assertCheckoutResolves,
  CheckoutConfigInvalidError,
  readOverlaidRepos,
  type CheckoutWorkspaceConfig,
  type WorkspaceCheckoutReads,
} from '@canopy/core-runtime/node/workspace/workspace-checkout-reads';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { ShareMemberProjectResultSchema } from '@canopy/protocol/organizations';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';

/*
 * CAN-9912 L6: core-daemon host for personal-to-organization project
 * conversion (`core.workspace.personalUpgrade.convert`), status inspection /
 * terminal acknowledgement (`core.workspace.personalUpgrade.status`), and
 * startup recovery (`resume()`).
 *
 * Production `STORAGE_OWNERSHIP` assigns `personal_organization_upgrade` to
 * `transitionOwner: daemon`, so `core-daemon` is the sole writer of
 * `<data>/personal-organization-upgrade.json` and delegates legacy local
 * project materialization and renderer context-switch notifications over the
 * peer-only `core.workspace.personalUpgrade.{hostRequests,hostRespond}` channel.
 */

const MEMBER_CODE_CAPABILITY = 'org-member-code-projects-v1';

const DEFAULT_UNAVAILABLE_MATERIALIZATION: PersonalUpgradeMaterializationPort =
  {
    createSingle: () => Promise.resolve({ ok: false, code: 'unavailable' }),
    createMulti: () => Promise.resolve({ ok: false, code: 'unavailable' }),
  };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function isAccountRefusal(refusal: CloudAccountRequestRefusal): boolean {
  return (
    refusal.reason === 'account_mismatch' ||
    refusal.reason === 'stale' ||
    refusal.reason === 'rejected' ||
    refusal.reason === 'signed_out' ||
    refusal.reason === 'session_expired'
  );
}

function responseServerCode(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const code = body['code'];
  if (typeof code === 'string') return code;
  const error = body['error'];
  if (isRecord(error) && typeof error['code'] === 'string') {
    return error['code'];
  }
  return undefined;
}

function checkoutConfigOf(
  document: Readonly<Record<string, unknown>>,
): CheckoutWorkspaceConfig {
  const { view } = readW5ManifestView(document);
  return {
    type: view.type,
    ...(view.repoPath !== undefined ? { repoPath: view.repoPath } : {}),
    ...(view.sourceRepoPath !== undefined
      ? { sourceRepoPath: view.sourceRepoPath }
      : {}),
    repos: view.repos,
    ...(view.scripts !== undefined ? { scripts: view.scripts } : {}),
    suppressedRepoIds: normalizeSuppressedRepoIds(document.suppressedRepoIds),
  };
}

async function countCommittedArchivedContainers(
  dataRoot: string,
  workspaceId: string,
): Promise<number> {
  if (!isValidId(workspaceId)) return 0;
  const archiveRoot = join(
    dataRoot,
    'workspaces',
    workspaceId,
    'archived-containers',
  );
  let entries;
  try {
    entries = await readdir(archiveRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidId(entry.name)) continue;
    try {
      await access(join(archiveRoot, entry.name, 'container.json'));
      count += 1;
    } catch {
      // Uncommitted/janitor-pending container directories are invisible.
    }
  }
  return count;
}

export interface DaemonPersonalUpgradeConversionOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly apiNamespace: string;
  readonly cloudAccount: Pick<
    DaemonCloudAccountServices,
    'authority' | 'refresher' | 'requests'
  >;
  readonly workspaceContext: Pick<DaemonWorkspaceContextStore, 'get' | 'set'>;
  readonly catalog: Pick<OrgProjectCatalogService, 'refresh'>;
  readonly canopyJson?: CanopyJsonSourcePort;
  readonly repoRoot?: WorkspaceCheckoutReads['repoRoot'];
  readonly materialization?: PersonalUpgradeMaterializationPort;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly now?: () => string;
  readonly nowMs?: () => number;
  readonly onResumeFailure?: () => void;
  readonly onContextSwitched?: (organizationId: string) => Promise<void>;
}

export interface DaemonPersonalUpgradeConversionOwner {
  readonly module: RuntimeModule;
  readonly service: PersonalUpgradeConversionService;
  validateJournal(): Promise<void>;
}

export function createDaemonPersonalUpgradeConversionModule(
  options: DaemonPersonalUpgradeConversionOptions,
): DaemonPersonalUpgradeConversionOwner {
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const now = options.now ?? ((): string => new Date().toISOString());
  const materialization =
    options.materialization ?? DEFAULT_UNAVAILABLE_MATERIALIZATION;

  const readers = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });
  const index = readers.index(normalizeCoreWorkspaceActivitySectionOrder);
  const manifests = readers.manifest();
  const worktreeLists = readers.worktrees((row) => row);

  const journal = createPersonalUpgradeJournal({
    path: () => join(options.dataRoot, PERSONAL_UPGRADE_JOURNAL_FILENAME),
    ownership,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    renameOptions: { platform: options.os },
  });

  async function identity(): Promise<PersonalUpgradeIdentity> {
    const read = await options.cloudAccount.authority.read();
    if (
      read.kind !== 'ok' ||
      read.record === null ||
      !read.record.accountId ||
      read.sessionExpired ||
      read.credentialRefused === true
    ) {
      throw new PersonalUpgradeAccountChangedError();
    }
    return {
      accountId: read.record.accountId,
      credentialGeneration: read.credentialGeneration,
      capabilities: stringList(read.record.entry['capabilities']),
    };
  }

  async function destination(
    organizationId: string,
    captured: PersonalUpgradeIdentity,
  ): Promise<boolean> {
    if (!captured.capabilities.includes(MEMBER_CODE_CAPABILITY)) return false;
    const response = await options.cloudAccount.requests.request({
      audience: {
        operation: 'core.workspace.personalUpgrade.convert',
        key: `destination:${organizationId}`,
      },
      method: 'GET',
      path: `/api/v1/${encodeURIComponent(options.apiNamespace)}/account`,
      expectedAccountId: captured.accountId,
      expectedCredentialGeneration: captured.credentialGeneration,
    });
    if (response.kind === 'refused') {
      if (isAccountRefusal(response)) {
        throw new PersonalUpgradeAccountChangedError();
      }
      throw new PersonalUpgradeDestinationUnavailableError(
        `Destination policy check failed: ${response.reason}`,
      );
    }
    if (response.status < 200 || response.status >= 300) {
      throw new PersonalUpgradeDestinationUnavailableError(
        `Destination policy HTTP ${String(response.status)}`,
      );
    }
    const body = response.body;
    if (!isRecord(body) || !isRecord(body['account'])) {
      throw new PersonalUpgradeDestinationUnavailableError(
        'Invalid account policy response',
      );
    }
    if (body['account']['id'] !== captured.accountId) {
      throw new PersonalUpgradeAccountChangedError();
    }
    const after = await identity();
    if (
      after.accountId !== captured.accountId ||
      after.credentialGeneration !== captured.credentialGeneration
    ) {
      throw new PersonalUpgradeAccountChangedError();
    }
    const organizations = Array.isArray(body['organizations'])
      ? body['organizations']
      : [];
    return organizations.some(
      (org) => isRecord(org) && org['id'] === organizationId,
    );
  }

  async function refreshAccount(
    captured: PersonalUpgradeIdentity,
  ): Promise<PersonalUpgradeIdentity> {
    const before = await identity();
    if (
      before.accountId !== captured.accountId ||
      before.credentialGeneration !== captured.credentialGeneration
    ) {
      throw new PersonalUpgradeAccountChangedError();
    }
    const refreshed = await options.cloudAccount.refresher.refresh({
      expectedAccountId: before.accountId,
      expectedCredentialGeneration: before.credentialGeneration,
    });
    if (refreshed.outcome !== 'applied') {
      if (
        refreshed.outcome === 'superseded' ||
        refreshed.outcome === 'unauthenticated' ||
        refreshed.outcome === 'stale-probe' ||
        refreshed.outcome === 'no-key'
      ) {
        throw new PersonalUpgradeAccountChangedError();
      }
      throw new Error(`Account refresh failed: ${refreshed.outcome}`);
    }
    const after = await identity();
    if (
      after.accountId !== before.accountId ||
      after.credentialGeneration < before.credentialGeneration ||
      after.credentialGeneration > before.credentialGeneration + 1
    ) {
      throw new PersonalUpgradeAccountChangedError();
    }
    return after;
  }

  async function checkContext(organizationId: string): Promise<void> {
    const snapshot = await options.workspaceContext.get();
    if (!snapshot.organizations.some(({ id }) => id === organizationId)) {
      throw new Error('Organization unavailable');
    }
  }

  async function switchContext(organizationId: string): Promise<void> {
    await options.workspaceContext.set({
      kind: 'organization',
      organizationId,
    });
    await options.onContextSwitched?.(organizationId).catch(() => undefined);
  }

  async function share(
    organizationId: string,
    projectId: string,
    captured: PersonalUpgradeIdentity,
  ): Promise<void> {
    const encodedId = encodeURIComponent(projectId);
    const sharePath = `/api/v1/projects/${encodedId}/share-with-organization`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const detailRes = await options.cloudAccount.requests.request({
        audience: {
          operation: 'core.workspace.personalUpgrade.convert',
          key: `share-read:${projectId}:${String(attempt)}`,
        },
        method: 'GET',
        path: sharePath,
        expectedAccountId: captured.accountId,
        expectedCredentialGeneration: captured.credentialGeneration,
      });
      if (detailRes.kind === 'refused') {
        if (isAccountRefusal(detailRes)) {
          throw new PersonalUpgradeAccountChangedError();
        }
        throw new Error(`Project share detail failed: ${detailRes.reason}`);
      }
      if (detailRes.status < 200 || detailRes.status >= 300) {
        throw new Error(
          `Project share detail HTTP ${String(detailRes.status)}`,
        );
      }
      const detail = detailRes.body;
      if (
        !isRecord(detail) ||
        detail['organizationId'] !== organizationId ||
        typeof detail['authorizationVersion'] !== 'number'
      ) {
        throw new Error('Project destination changed');
      }
      const current = await identity();
      if (
        current.accountId !== captured.accountId ||
        current.credentialGeneration !== captured.credentialGeneration
      ) {
        throw new PersonalUpgradeAccountChangedError();
      }
      const postRes = await options.cloudAccount.requests.request({
        audience: {
          operation: 'core.workspace.personalUpgrade.convert',
          key: `share-write:${projectId}:${String(attempt)}`,
        },
        method: 'POST',
        path: sharePath,
        body: {
          projectId,
          authorizationVersion: detail['authorizationVersion'],
        },
        expectedAccountId: captured.accountId,
        expectedCredentialGeneration: captured.credentialGeneration,
      });
      if (postRes.kind === 'refused') {
        if (isAccountRefusal(postRes)) {
          throw new PersonalUpgradeAccountChangedError();
        }
        throw new Error(`Project share failed: ${postRes.reason}`);
      }
      if (
        postRes.status === 409 &&
        responseServerCode(postRes.body) === 'conflict' &&
        attempt === 0
      ) {
        continue;
      }
      if (postRes.status < 200 || postRes.status >= 300) {
        throw new Error(`Project share HTTP ${String(postRes.status)}`);
      }
      const parsed = ShareMemberProjectResultSchema.safeParse(postRes.body);
      if (!parsed.success || parsed.data.projectId !== projectId) {
        throw new Error('Invalid project sharing response');
      }
      return;
    }
  }

  async function refreshCatalog(organizationId: string): Promise<void> {
    const snapshot = await options.catalog.refresh(
      { kind: 'organization', organizationId },
      { force: true },
    );
    if (snapshot.error || snapshot.stale) {
      throw new Error('Catalog refresh unavailable');
    }
  }

  async function workspaces(selected?: {
    readonly workspaceIds: readonly string[];
    readonly reportInvalidConfig: (workspaceId: string) => void;
  }): Promise<PersonalUpgradeWorkspace[]> {
    const snapshot = await index.readStored();
    if (snapshot.authority !== 'ok' && snapshot.authority !== 'absent') {
      throw new PersonalUpgradeStorageUnavailableError(
        'Workspace index unavailable',
      );
    }
    const selectedIds = selected ? new Set(selected.workspaceIds) : undefined;
    const checkout: WorkspaceCheckoutReads | undefined = options.canopyJson
      ? {
          dataRoot: options.dataRoot,
          canopyJson: options.canopyJson,
          ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
        }
      : undefined;
    const result: PersonalUpgradeWorkspace[] = [];
    for (const entry of snapshot.entries) {
      const manifestRead = await manifests.read(entry.id).catch(() => null);
      if (!manifestRead || manifestRead.authority !== 'ok') continue;
      const manifest = w5CoreWorkspaceManifestRead(manifestRead);
      if (manifest.type !== 'single-repo' && manifest.type !== 'multi-repo') {
        continue;
      }
      const classified = classifyPersistedWorkspaceOwner(
        manifestRead.document.owner,
      );
      if (classified.kind === 'malformed') continue;
      const owner =
        classified.kind === 'organization'
          ? {
              organizationId: classified.owner.organizationId,
              projectId: classified.owner.projectId,
            }
          : undefined;

      const workspacePath =
        manifest.type === 'single-repo'
          ? manifest.repoPath
          : (manifest.sourceRepoPath ??
            join(options.dataRoot, 'workspaces', entry.id));

      if (manifest.type === 'single-repo') {
        if (!workspacePath || !isAbsolute(workspacePath)) continue;
      }

      if (checkout && (!selected || selectedIds?.has(entry.id))) {
        const config = checkoutConfigOf(manifestRead.document);
        try {
          const repos = await readOverlaidRepos(config, checkout);
          await assertCheckoutResolves(manifest.type, config, repos, checkout);
        } catch (error) {
          if (
            error instanceof CheckoutConfigInvalidError &&
            selected &&
            selectedIds?.has(entry.id) &&
            !owner
          ) {
            selected.reportInvalidConfig(entry.id);
          }
          continue;
        }
      }

      if (manifest.type === 'multi-repo') {
        const isTemporary = manifestRead.document.temporary === true;
        const alwaysShow = manifest.fields.alwaysShow === true;
        if (isTemporary && !alwaysShow) {
          const wtRead = await worktreeLists.read(entry.id).catch(() => null);
          const wtCount =
            wtRead && wtRead.authority === 'ok' ? wtRead.worktrees.length : 0;
          if (wtCount === 0) {
            const archivedCount = await countCommittedArchivedContainers(
              options.dataRoot,
              entry.id,
            );
            if (archivedCount === 0) continue;
          }
        }
      }

      if (!workspacePath) continue;
      result.push({
        workspaceId: entry.id,
        name: entry.name,
        kind: manifest.type,
        path: workspacePath,
        ...(owner ? { owner } : {}),
      });
    }
    return result;
  }

  const service = createPersonalUpgradeConversionService({
    identity,
    destination,
    workspaces,
    refreshAccount,
    checkContext,
    switchContext,
    materialization,
    share,
    refreshCatalog,
    journal,
    now,
    ...(options.onResumeFailure
      ? { onResumeFailure: options.onResumeFailure }
      : {}),
  });

  const module = createCorePersonalUpgradeConversionModule({
    service,
    ownership,
  });

  return {
    module,
    service,
    async validateJournal(): Promise<void> {
      await journal.read();
    },
  };
}
