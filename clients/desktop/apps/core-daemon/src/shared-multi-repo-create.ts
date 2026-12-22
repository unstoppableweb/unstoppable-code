import { join } from 'node:path';
import {
  CanopyOperationError,
  STORAGE_OWNERSHIP,
  type RuntimeModule,
  type StorageOwnershipRow,
} from '@canopy/core-runtime';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git/repository-reads';
import type { OrgProjectCatalogService } from '@canopy/core-runtime/node/org-projects/catalog-service';
import { readStrictOriginUrl } from '@canopy/core-runtime/node/org-projects/links-service';
import type { renameReplacing } from '@canopy/core-runtime/node/rename-replacing';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import type { SharedMultiRepoCreationJournal } from '@canopy/core-runtime/node/workspace/org-shared-multi-repo';
import type { ReferenceRepoRoot } from '@canopy/core-runtime/node/workspace/repo-shadow-baseline';
import {
  CORE_SHARED_MULTI_REPO_CREATE_OPERATION,
  createCoreSharedMultiRepoCreateModule,
  createGuardedSharedMultiRepoJournalStore,
  writeGuardedSharedMultiRepoJournalFile,
  type CoreSharedMultiRepoCreateModule,
  type SharedMultiRepoSetupPort,
} from '@canopy/core-runtime/node/workspace/shared-multi-repo-create-daemon';
import {
  createSharedMultiRepoJournalStore,
  getOrgSharedMultiRepoCreationsDir,
} from '@canopy/core-runtime/node/workspace/shared-multi-repo-journal';
import {
  prepareSharedMultiRepo,
  SharedMultiRepoPrepareRefusal,
  type SharedMultiRepoPrepareAccount,
  type SharedMultiRepoPreparePorts,
} from '@canopy/core-runtime/node/workspace/shared-multi-repo-prepare';
import {
  isOrgProjectSummary,
  type CreateSharedMultiRepoOrgProjectResponse,
} from '@canopy/protocol/org-projects';
import {
  createDaemonSharedMultiRepoWorkspacesReader,
  selectedWorkspaceIdsOf,
} from './shared-multi-repo-prepare';

/*
 * CAN-9912 L6: `core.workspace.sharedMultiRepo.create` on core-daemon.
 *
 * Core owns the creation journal, hosted request and recovery. The existing
 * setup owner receives only the accepted project and pinned identity.
 *
 * Uses the daemon's own Cloud account authority + request port, W5 workspace
 * records, workspace context store, organization catalog, and Git reader; the
 * handler enforces peer-only `core.orgProject.catalog.write` and local/paired
 * desktop caller identity before reading credentials or touching disk.
 */

interface CloudCreateHttpError extends Error {
  readonly status?: number;
  readonly serverCode?: string;
  readonly isValidatedServerError: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function organizationsOf(
  value: unknown,
): SharedMultiRepoPrepareAccount['organizations'] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (!isRecord(entry)) return [];
    const id = entry['id'];
    const role = entry['role'];
    if (typeof id !== 'string' || id.length === 0) return [];
    return [{ id, ...(typeof role === 'string' && { role }) }];
  });
}

function parseValidatedCloudErrorEnvelope(body: unknown): {
  readonly isValidatedServerError: boolean;
  readonly serverCode?: string;
  readonly message?: string;
} {
  if (!isRecord(body)) {
    return { isValidatedServerError: false };
  }
  let message: string | undefined;
  let serverCode: string | undefined;
  const rawError = body['error'];
  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    message = rawError;
  } else if (isRecord(rawError)) {
    if (
      typeof rawError['message'] === 'string' &&
      rawError['message'].trim().length > 0
    ) {
      message = rawError['message'];
    }
    if (typeof rawError['code'] === 'string' && rawError['code'].length > 0) {
      serverCode = rawError['code'];
    }
  }
  if (
    serverCode === undefined &&
    typeof body['code'] === 'string' &&
    body['code'].length > 0
  ) {
    serverCode = body['code'];
  }
  return {
    isValidatedServerError: message !== undefined,
    ...(serverCode !== undefined ? { serverCode } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function makeCloudCreateError(options: {
  readonly message: string;
  readonly status?: number;
  readonly serverCode?: string;
  readonly isValidatedServerError: boolean;
}): CloudCreateHttpError {
  const err = new Error(options.message);
  return Object.assign(err, {
    ...(options.status !== undefined ? { status: options.status } : {}),
    ...(options.serverCode !== undefined
      ? { serverCode: options.serverCode }
      : {}),
    isValidatedServerError: options.isValidatedServerError,
  });
}

export interface DaemonSharedMultiRepoCreateOptions {
  readonly cloudAccount: Pick<
    DaemonCloudAccountServices,
    'authority' | 'requests'
  >;
  readonly catalog: Pick<OrgProjectCatalogService, 'refresh'>;
  readonly workspaceContext: Pick<
    DaemonWorkspaceContextStore,
    'get' | 'organizationProjectsAvailable'
  >;
  readonly dataRoot: string;
  readonly os: string | null;
  /** The bundled composition's Git reader; split mode has none. */
  readonly git: () => Pick<GitRepositoryReader, 'read'> | undefined;
  readonly gitTimeoutMs: number;
  readonly canopyJson?: CanopyJsonSourcePort;
  readonly repoRoot?: ReferenceRepoRoot;
  /** Optional rename implementation for deterministic atomic-write tests. */
  readonly journalRename?: typeof renameReplacing;
  /** Catalog subscription's install UUID, or null until supplied. */
  readonly readDeviceId?: () => Promise<string | null> | string | null;
  /** Production supplies the desktop's setup owner over its private channel. */
  readonly setup?: SharedMultiRepoSetupPort['setup'];
  /** Storage ownership table; defaults to compiled `STORAGE_OWNERSHIP`. */
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly now?: () => string;
  readonly reportError?: (error: unknown) => void;
}

export interface DaemonSharedMultiRepoCreateOwner {
  readonly module: RuntimeModule;
  readonly coordinator: CoreSharedMultiRepoCreateModule['coordinator'];
  readonly resumePending: CoreSharedMultiRepoCreateModule['resumePending'];
}

export function createDaemonSharedMultiRepoCreateModule(
  options: DaemonSharedMultiRepoCreateOptions,
): DaemonSharedMultiRepoCreateOwner {
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const readWorkspaces = createDaemonSharedMultiRepoWorkspacesReader({
    dataRoot: options.dataRoot,
    git: options.git,
    gitTimeoutMs: options.gitTimeoutMs,
    ...(options.canopyJson ? { canopyJson: options.canopyJson } : {}),
    ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
  });

  async function readSignedInAccount(): Promise<{
    readonly accountId: string;
    readonly credentialGeneration: number;
    readonly organizations: SharedMultiRepoPrepareAccount['organizations'];
    readonly capabilities: string[];
  }> {
    const read = await options.cloudAccount.authority.read();
    if (read.kind === 'unavailable') {
      throw new SharedMultiRepoPrepareRefusal(
        'unavailable',
        'The account could not be read. Try again in a moment.',
      );
    }
    if (
      read.kind !== 'ok' ||
      read.record === null ||
      !read.record.accountId ||
      read.sessionExpired ||
      read.credentialRefused === true
    ) {
      throw new SharedMultiRepoPrepareRefusal(
        'unauthenticated',
        'Sign in to access shared projects',
      );
    }
    return {
      accountId: read.record.accountId,
      credentialGeneration: read.credentialGeneration,
      organizations: organizationsOf(read.record.entry['organizations']),
      capabilities: stringList(read.record.entry['capabilities']),
    };
  }

  async function resolveDeviceId(): Promise<string> {
    const raw = options.readDeviceId ? await options.readDeviceId() : null;
    if (!raw || raw.trim().length === 0) {
      throw new SharedMultiRepoPrepareRefusal(
        'unavailable',
        'The desktop install identity is unavailable.',
      );
    }
    return raw;
  }

  const preparePorts: SharedMultiRepoPreparePorts = {
    account: async () => {
      const read = await options.cloudAccount.authority.read();
      if (read.kind === 'unavailable') {
        throw new SharedMultiRepoPrepareRefusal(
          'unavailable',
          'The account could not be read. Try again in a moment.',
        );
      }
      if (
        read.kind !== 'ok' ||
        read.record === null ||
        read.sessionExpired ||
        read.credentialRefused === true
      ) {
        return { accountId: undefined, organizations: [], capabilities: [] };
      }
      return {
        accountId: read.record.accountId ?? undefined,
        organizations: organizationsOf(read.record.entry['organizations']),
        capabilities: stringList(read.record.entry['capabilities']),
      };
    },
    workspaces: () => readWorkspaces(),
    selectedOrganizationId: async () => {
      const { context } = await options.workspaceContext.get();
      return context.kind === 'organization'
        ? context.organizationId
        : undefined;
    },
    refreshCatalog: (organizationId) =>
      options.catalog.refresh(
        { kind: 'organization', organizationId },
        { force: true },
      ),
    remoteUrl: (repoPath) => {
      const reader = options.git();
      if (reader === undefined) {
        return Promise.reject(
          new SharedMultiRepoPrepareRefusal(
            'unavailable',
            'Repository checks are unavailable. Try again in a moment.',
          ),
        );
      }
      return readStrictOriginUrl(reader, repoPath, options.gitTimeoutMs);
    },
    organizationProjectsAvailable: () =>
      options.workspaceContext.organizationProjectsAvailable(),
  };

  async function requireJournalIdentity(
    journal: SharedMultiRepoCreationJournal,
  ): Promise<{
    readonly accountId: string;
    readonly credentialGeneration: number;
  }> {
    const account = await readSignedInAccount();
    const deviceId = await resolveDeviceId();
    if (
      account.accountId !== journal.accountId ||
      deviceId !== journal.deviceId
    ) {
      throw new CanopyOperationError({
        kind: 'conflict',
        code: 'core.workspace.sharedMultiRepo.conflict',
        message: 'The account or desktop changed',
        retry: { kind: 'never' },
      });
    }
    if (
      !account.organizations.some(
        (org) => org.id === journal.status.organizationId,
      )
    ) {
      throw new SharedMultiRepoPrepareRefusal(
        'permission_denied',
        'Organization access is unavailable',
      );
    }
    return {
      accountId: account.accountId,
      credentialGeneration: account.credentialGeneration,
    };
  }

  const journalRoot = getOrgSharedMultiRepoCreationsDir(options.dataRoot);
  const journalStagingDir = join(journalRoot, '.staging');
  const rawStore = createSharedMultiRepoJournalStore({
    rootDir: () => journalRoot,
    writeAtomic: (path, content) =>
      writeGuardedSharedMultiRepoJournalFile(path, content, {
        ownership,
        platform: options.os,
        dataRoot: options.dataRoot,
        stagingDir: journalStagingDir,
        ...(options.journalRename ? { rename: options.journalRename } : {}),
      }),
  });
  const journalStore = createGuardedSharedMultiRepoJournalStore({
    store: rawStore,
    ownership,
    platform: options.os,
    dataRoot: options.dataRoot,
    rootDir: journalRoot,
  });

  const defaultSetup: SharedMultiRepoSetupPort['setup'] = async (
    _caller,
    journal,
  ) => {
    await requireJournalIdentity(journal);
    return {
      state: 'setup-failed',
      errorCode: 'setup_unavailable',
    };
  };

  const composed = createCoreSharedMultiRepoCreateModule({
    identity: async () => {
      const account = await readSignedInAccount();
      const deviceId = await resolveDeviceId();
      return { accountId: account.accountId, deviceId };
    },
    authorize: async (_caller, organizationId) => {
      const account = await readSignedInAccount();
      if (!account.organizations.some((org) => org.id === organizationId)) {
        throw new SharedMultiRepoPrepareRefusal(
          'permission_denied',
          'Organization access is unavailable',
        );
      }
    },
    inspect: async (_caller, params) => {
      await readSignedInAccount();
      const selectedWorkspaceIds = selectedWorkspaceIdsOf(params.selections);
      return prepareSharedMultiRepo(
        {
          ...preparePorts,
          workspaces: () => readWorkspaces(selectedWorkspaceIds),
        },
        params,
      );
    },
    create: async (
      _caller,
      journal,
    ): Promise<CreateSharedMultiRepoOrgProjectResponse> => {
      const pinned = await requireJournalIdentity(journal);
      const result = await options.cloudAccount.requests.request({
        audience: {
          operation: CORE_SHARED_MULTI_REPO_CREATE_OPERATION,
          key: `shared-multi-repo-create:${journal.params.request.creationKey}`,
        },
        method: 'POST',
        path: '/api/v1/projects/shared/multi-repo',
        body: journal.params.request,
        expectedAccountId: pinned.accountId,
        expectedCredentialGeneration: pinned.credentialGeneration,
        requireValidated401: true,
        keepRefusalStatusOnBodyError: true,
        requireApplicationJsonErrors: true,
      });
      if (result.kind === 'refused') {
        if (result.reason === 'rejected') {
          const parsed = parseValidatedCloudErrorEnvelope(result.body);
          throw makeCloudCreateError({
            message: parsed.message ?? 'Unauthorized',
            status: 401,
            serverCode: parsed.serverCode ?? 'unauthorized',
            isValidatedServerError: true,
          });
        }
        if (
          result.reason === 'signed_out' ||
          result.reason === 'session_expired' ||
          result.reason === 'account_mismatch' ||
          result.reason === 'inactive' ||
          result.reason === 'no_cloud'
        ) {
          throw makeCloudCreateError({
            message: 'Cloud account access is unavailable',
            status: 401,
            serverCode: result.reason,
            isValidatedServerError: true,
          });
        }
        throw makeCloudCreateError({
          message: `Shared creation request refused (${result.reason})`,
          isValidatedServerError: false,
        });
      }
      if (result.status < 200 || result.status >= 300) {
        const parsed = parseValidatedCloudErrorEnvelope(result.body);
        throw makeCloudCreateError({
          message: parsed.message ?? `HTTP ${String(result.status)}`,
          status: result.status,
          ...(parsed.serverCode !== undefined
            ? { serverCode: parsed.serverCode }
            : {}),
          isValidatedServerError: parsed.isValidatedServerError,
        });
      }
      const body = result.body;
      if (
        !isRecord(body) ||
        typeof body['creationKey'] !== 'string' ||
        !isOrgProjectSummary(body['project'])
      ) {
        throw makeCloudCreateError({
          message: 'Invalid shared creation response',
          isValidatedServerError: false,
        });
      }
      return {
        creationKey: body['creationKey'],
        project: body['project'],
      };
    },
    setup: async (caller, journal) => {
      await requireJournalIdentity(journal);
      return (options.setup ?? defaultSetup)(caller, journal);
    },
    refresh: async (organizationId) => {
      await options.catalog.refresh(
        { kind: 'organization', organizationId },
        { force: true },
      );
    },
    journal: journalStore,
    ...(options.now ? { now: options.now } : {}),
    ...(options.reportError ? { reportError: options.reportError } : {}),
  });

  return composed;
}
