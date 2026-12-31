import { AsyncLocalStorage } from 'node:async_hooks';
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CatalogHostRefusedError,
  CatalogMutationRuns,
  createCoreCatalogHandlers,
  type CatalogHostRefusal,
  type CoreCatalogHost,
} from '@canopy/core-runtime/node/catalog';
import { CATALOG_READ_SELECTION_PEER_GRANT } from '@canopy/core-runtime/node/catalog/host';
import { getSkillSourceDirectoryName } from '@canopy/core-runtime/node/catalog/skill-source-directory';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon-services';
import type {
  CloudAccountRequestPort,
  CloudAccountRequestResult,
} from '@canopy/core-runtime/node/cloud-account/request-port';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import {
  ContainedPathRefusedError,
  resolveContainedRealPath,
  withContainedFile,
} from '@canopy/core-runtime/node/path-safety';
import { workspaceContextStoreOf } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import { ResourceContextRefusal } from '@canopy/core-runtime/node/workspace/resource-context-guard';
import {
  CATALOG_GRANTS,
  CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
} from '@canopy/protocol/pipelines';
import { parseShareRemoteMetadata } from '@canopy/protocol/sharing';
import { CUSTOM_SKILL_SOURCE_ID } from '@canopy/protocol/skills';
import { isSameWorkspaceContext } from '@canopy/protocol/workspace-context';
import { createDaemonCollectionResourceContextGuard } from './resource-context-ports';

/*
 * CAN-9911: `core.catalog.entry.unpublish` on core-daemon. Removes a private
 * cloud copy of a custom skill published from this desktop (CAN-6176 D10) and
 * clears its local cloud-copy consent and share link through the daemon's sole
 * `<data>/skills` writer.
 *
 * Cloud reads and the delete run through the CAN-6997 request port, pinned to
 * the account and credential generation read at the start of the call. Before
 * deleting, the remote copy is read twice (CAN-6337) to guard against a
 * concurrent share or edit. Local consent clears before the share link so a
 * failed consent write leaves the link intact for a retry.
 */

const OP = 'core.catalog.entry.unpublish' as const;
const STORED_SKILL_FILTER_PASSES = 3;
const SKILLS_DIR = 'skills';
const SHARE_LINKS_FILE = '.share-links.json';
const SKILL_FILE = 'SKILL.md';
const MAX_SHARE_LINKS_BYTES = 8 * 1024 * 1024;
const MAX_SKILL_DIR_ENTRIES = 2_000;

const refused = (refusal: CatalogHostRefusal): CatalogHostRefusedError =>
  new CatalogHostRefusedError(refusal);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    codes.includes(error.code)
  );
}

async function readContainedShareLinks(
  skillsRoot: string,
): Promise<Buffer | null> {
  try {
    return await withContainedFile(
      skillsRoot,
      join(skillsRoot, SHARE_LINKS_FILE),
      async (handle) => {
        const { size } = await handle.stat();
        if (size > MAX_SHARE_LINKS_BYTES)
          throw refused('publish-remote-unavailable');
        const bytes = await handle.readFile();
        if (bytes.length > MAX_SHARE_LINKS_BYTES)
          throw refused('publish-remote-unavailable');
        return bytes;
      },
    );
  } catch (error) {
    if (error instanceof CatalogHostRefusedError) throw error;
    if (error instanceof ContainedPathRefusedError)
      throw refused('publish-remote-unavailable');
    if (hasErrorCode(error, 'ENOENT', 'ENOTDIR')) return null;
    throw refused('publish-remote-unavailable');
  }
}

function parseShareLinkEntries(
  bytes: Buffer | null,
): Map<string, { readonly remoteId: string; readonly accountId?: string }> {
  const links = new Map<
    string,
    { readonly remoteId: string; readonly accountId?: string }
  >();
  if (bytes === null || !isUtf8(bytes)) return links;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return links;
  }
  if (!isRecord(parsed)) return links;
  const read = new Map<
    string,
    { readonly remoteId: string; readonly accountId?: string }
  >();
  for (const [localId, value] of Object.entries(parsed)) {
    const remote = parseShareRemoteMetadata(value);
    if (!remote) return links;
    read.set(localId, {
      remoteId: remote.remoteId,
      ...(remote.accountId !== undefined
        ? { accountId: remote.accountId }
        : {}),
    });
  }
  return read;
}

async function containedEntry(
  root: string,
  candidate: string,
): Promise<Stats | null> {
  try {
    await resolveContainedRealPath(root, candidate);
    return await lstat(candidate);
  } catch (error) {
    if (error instanceof ContainedPathRefusedError)
      throw refused('publish-remote-unavailable');
    if (hasErrorCode(error, 'ENOENT', 'ENOTDIR')) return null;
    throw refused('publish-remote-unavailable');
  }
}

/** Custom skill localIds on disk whose share link matches `(publicationId, accountId)`. */
async function findLinkedCustomSkillIds(options: {
  readonly dataRoot: string;
  readonly platform: NodeJS.Platform;
  readonly publicationId: string;
  readonly accountId: string;
}): Promise<string[]> {
  const skillsRoot = join(options.dataRoot, SKILLS_DIR);
  const links = parseShareLinkEntries(
    await readContainedShareLinks(skillsRoot),
  );
  const customDir = join(
    skillsRoot,
    getSkillSourceDirectoryName(CUSTOM_SKILL_SOURCE_ID, options.platform),
  );
  const found = await containedEntry(skillsRoot, customDir);
  if (found === null || !found.isDirectory()) return [];
  const entries = await readdir(customDir, { withFileTypes: true });
  if (entries.length > MAX_SKILL_DIR_ENTRIES)
    throw refused('publish-remote-unavailable');
  const matched: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
    const directory = join(customDir, entry.name);
    const skillFile = await containedEntry(
      skillsRoot,
      join(directory, SKILL_FILE),
    );
    if (skillFile === null || skillFile.isSymbolicLink()) continue;
    const localId = `${CUSTOM_SKILL_SOURCE_ID}/${entry.name}`;
    const link = links.get(localId);
    if (
      link !== undefined &&
      link.remoteId === options.publicationId &&
      link.accountId === options.accountId
    )
      matched.push(localId);
  }
  return matched;
}

const notServedHere = (): Promise<never> =>
  Promise.reject(
    new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This module serves only core.catalog.entry.unpublish.',
      retry: { kind: 'never' },
    }),
  );

interface RemoteSkillDetail {
  readonly shareScope: string;
  readonly canDelete: boolean;
  readonly publicShare: Record<string, unknown> | null;
  readonly contentHash: string;
  readonly owner: Record<string, unknown>;
}

function parseRemoteSkillDetail(body: unknown): RemoteSkillDetail | null {
  if (!isRecord(body)) return null;
  const { shareScope, canDelete, publicShare, contentHash, owner } = body;
  if (
    typeof shareScope !== 'string' ||
    typeof canDelete !== 'boolean' ||
    (publicShare !== null && !isRecord(publicShare)) ||
    typeof contentHash !== 'string' ||
    !isRecord(owner)
  )
    return null;
  return {
    shareScope,
    canDelete,
    publicShare,
    contentHash,
    owner,
  };
}

function stepDownVersion(body: unknown): number | null {
  if (!isRecord(body)) return null;
  const code = body['code'] ?? body['serverCode'];
  const required = body['requiredPackageVersion'];
  if (
    code !== 'pipeline_package_client_upgrade_required' ||
    typeof required !== 'number' ||
    !Number.isInteger(required) ||
    required < 1 ||
    required >= PIPELINE_PACKAGE_CLIENT_VERSION
  )
    return null;
  return required;
}

/** Reads one hosted shared skill, stepping down package version once on 426. */
async function fetchSharedSkill(
  requests: CloudAccountRequestPort,
  apiPrefix: string,
  skillId: string,
  pin: {
    readonly expectedAccountId: string;
    readonly expectedCredentialGeneration: number;
    readonly signal?: AbortSignal;
  },
): Promise<RemoteSkillDetail | null> {
  const path = `${apiPrefix}/skills/${encodeURIComponent(skillId)}`;
  const send = async (
    version: number,
  ): Promise<CloudAccountRequestResult | null> =>
    requests
      .request({
        audience: { operation: OP, key: randomUUID() },
        method: 'GET',
        path,
        headers: {
          [PIPELINE_PACKAGE_VERSION_HEADER]: String(version),
        },
        expectedAccountId: pin.expectedAccountId,
        expectedCredentialGeneration: pin.expectedCredentialGeneration,
        requireValidated401: true,
        ...(pin.signal ? { signal: pin.signal } : {}),
      })
      .catch(() => null);

  let reply = await send(PIPELINE_PACKAGE_CLIENT_VERSION);
  if (reply?.kind === 'response' && reply.status === 426) {
    const fallback = stepDownVersion(reply.body);
    if (fallback !== null) reply = await send(fallback);
  }
  if (reply === null || reply.kind === 'refused')
    throw refused('publish-remote-unavailable');
  if (reply.status === 404) return null;
  if (reply.status < 200 || reply.status > 299)
    throw refused('publish-remote-unavailable');
  const detail = parseRemoteSkillDetail(reply.body);
  if (detail === null) throw refused('publish-remote-unavailable');
  return detail;
}

function assertRemovable(
  detail: RemoteSkillDetail,
  expectedRemoteVersion: string | null,
): void {
  // A public link keeps the copy private, but deleting it would revoke a URL
  // the person published on purpose: that stays with the share dialog.
  if (
    detail.shareScope !== 'private' ||
    !detail.canDelete ||
    detail.publicShare !== null
  )
    throw refused('unpublish-shared');
  if (
    expectedRemoteVersion !== null &&
    detail.contentHash !== expectedRemoteVersion
  )
    throw refused('unpublish-version-moved');
}

function assertUnpublishPeer(context: CanopyHandlerContext): void {
  const { caller } = context;
  if (
    !isDesktopPeerCaller(caller) ||
    caller.interfaceKind !== 'desktop' ||
    !caller.grants.includes(CATALOG_GRANTS.write) ||
    !caller.grants.includes(CATALOG_READ_SELECTION_PEER_GRANT)
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'This app connection cannot unpublish catalog entries here.',
      retry: { kind: 'never' },
    });
}

export interface DaemonCatalogEntryUnpublishOptions {
  readonly dataRoot: string;
  readonly operations: OperationServicePort;
  readonly platform?: NodeJS.Platform;
  /** Cloud account custody + request port; absent in local-only / no-cloud builds. */
  readonly cloudAccount?: DaemonCloudAccountServices;
  /** Cloud API prefix (e.g. `/api/v1/${cloud.apiNamespace}`); absent without Cloud. */
  readonly apiPrefix?: string;
  /** Workspace context module for resource-context enforcement. */
  readonly workspaceContext?: RuntimeModule;
  /** Clears the local cloud-copy consent through the daemon's sole skill writer. */
  readonly clearCloudCopyConsent: (
    remoteId: string,
    context: CanopyHandlerContext,
  ) => Promise<void>;
  /** Clears the local skill remote metadata through the daemon's sole skill writer. */
  readonly clearSkillRemoteMetadata: (
    remoteId: string,
    context: CanopyHandlerContext,
  ) => Promise<void>;
}

/** `core.catalog.entry.unpublish` on core-daemon (CAN-9911). */
export function createDaemonCatalogEntryUnpublish(
  options: DaemonCatalogEntryUnpublishOptions,
): RuntimeModule {
  const platform = options.platform ?? hostPlatformOperatingSystem();
  const guard = createDaemonCollectionResourceContextGuard({
    ...(options.workspaceContext
      ? { workspaceContext: options.workspaceContext }
      : {}),
    ...(options.cloudAccount ? { cloudAccount: options.cloudAccount } : {}),
    dataRoot: options.dataRoot,
  });
  const wsContext = options.workspaceContext
    ? workspaceContextStoreOf(options.workspaceContext)
    : undefined;
  const activeContext = new AsyncLocalStorage<CanopyHandlerContext>();

  async function hasAllowedLinkedSkill(
    candidates: readonly string[],
    requests: CloudAccountRequestPort,
    apiPrefix: string,
    pin: {
      readonly expectedAccountId: string;
      readonly expectedCredentialGeneration: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<boolean> {
    if (candidates.length === 0) return false;
    if (!guard || !wsContext) return true;
    const readRemoteOwner = async (remoteId: string): Promise<unknown> => {
      const detail = await fetchSharedSkill(requests, apiPrefix, remoteId, pin);
      if (detail === null)
        throw new ResourceContextRefusal('access-removed', false);
      return detail.owner;
    };
    for (let pass = 1; ; pass++) {
      const before = await wsContext.get();
      let contextMoved = false;
      let anyAllowed = false;
      for (const localId of candidates) {
        try {
          await guard.assertStoredSkill(
            localId,
            readRemoteOwner,
            before,
            pin.signal,
          );
          anyAllowed = true;
        } catch (error) {
          if (
            error instanceof CanopyOperationError &&
            error.payload.kind === 'capability_unavailable'
          )
            throw refused('publish-remote-unavailable');
          if (
            error instanceof ResourceContextRefusal &&
            !error.policy &&
            error.reason === 'context-mismatch'
          ) {
            contextMoved = true;
            break;
          }
          // Any other refusal (policy denial, missing/unreadable receipt,
          // remote read failure) filters this candidate out, matching main's
          // `filterStoredSkillContexts`.
        }
      }
      const after = await wsContext.get();
      const unchanged =
        !contextMoved &&
        after.accountEpoch === before.accountEpoch &&
        after.revision === before.revision &&
        isSameWorkspaceContext(after.context, before.context);
      if (unchanged) return anyAllowed;
      if (pass >= STORED_SKILL_FILTER_PASSES)
        throw refused('publish-remote-unavailable');
    }
  }

  const host: CoreCatalogHost = {
    snapshot: notServedHere,
    readSelection: notServedHere,
    replaceGlobalSelection: notServedHere,
    replaceWorkspaceSelection: notServedHere,
    listSources: notServedHere,
    addGitSource: notServedHere,
    deleteSource: notServedHere,
    refreshSources: notServedHere,
    findPlugin: notServedHere,
    installPlugin: notServedHere,
    unpublishSkill: async (publicationId, expectedRemoteVersion) => {
      const context = activeContext.getStore();
      if (!context) throw refused('publish-remote-unavailable');
      const { cloudAccount, apiPrefix } = options;
      if (!cloudAccount || !apiPrefix)
        throw refused('publish-remote-unavailable');
      const identity = await cloudAccount.requests.current().catch(() => null);
      if (identity?.kind !== 'ready' || !identity.accountId?.trim())
        throw refused('publish-remote-unavailable');
      const accountId = identity.accountId.trim();
      const pin = {
        expectedAccountId: accountId,
        expectedCredentialGeneration: identity.credentialGeneration,
        signal: context.signal,
      };
      const candidates = await findLinkedCustomSkillIds({
        dataRoot: options.dataRoot,
        platform,
        publicationId,
        accountId,
      }).catch(() => {
        throw refused('publish-remote-unavailable');
      });
      const linked = await hasAllowedLinkedSkill(
        candidates,
        cloudAccount.requests,
        apiPrefix,
        pin,
      );
      if (!linked) throw refused('unpublish-not-found');

      const readChecked = async (): Promise<RemoteSkillDetail | null> => {
        const before = guard && wsContext ? await wsContext.get() : null;
        const detail = await fetchSharedSkill(
          cloudAccount.requests,
          apiPrefix,
          publicationId,
          pin,
        );
        if (detail !== null && before !== null && guard) {
          try {
            await guard.assertRemoteOwner(detail.owner, before, context.signal);
          } catch {
            throw refused('publish-remote-unavailable');
          }
        }
        return detail;
      };

      const current = await readChecked();
      if (current !== null) {
        assertRemovable(current, expectedRemoteVersion);
        // The hosted delete is unconditional, so check again right before it:
        // a share or an edit since the first read keeps the copy (CAN-6337).
        const latest = await readChecked();
        if (latest !== null) {
          assertRemovable(latest, expectedRemoteVersion);
          context.markDispatched?.();
          const deleted = await cloudAccount.requests
            .request({
              audience: { operation: OP, key: randomUUID() },
              method: 'DELETE',
              path: `${apiPrefix}/skills/${encodeURIComponent(publicationId)}`,
              expectedAccountId: pin.expectedAccountId,
              expectedCredentialGeneration: pin.expectedCredentialGeneration,
              requireValidated401: true,
              signal: context.signal,
            })
            .catch(() => null);
          if (deleted === null || deleted.kind === 'refused')
            throw refused('publish-remote-unavailable');
          if (
            deleted.status !== 404 &&
            (deleted.status < 200 || deleted.status > 299)
          )
            throw refused('publish-remote-unavailable');
        }
      }
      // Consent first: if its write fails, the link stays and a retry can finish.
      context.markDispatched?.();
      await options.clearCloudCopyConsent(publicationId, context);
      await options.clearSkillRemoteMetadata(publicationId, context);
    },
  };

  const handlers = createCoreCatalogHandlers({
    host,
    // Electron's ledger owner session registers the core.catalog domain.
    runs: new CatalogMutationRuns({
      operations: options.operations,
      ownerRegistered: true,
    }),
  });
  const unpublish = handlers.instructions[OP];

  return defineRuntimeModule({
    name: OP,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.catalog.entry.unpublish':
          CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS[
            'core.catalog.entry.unpublish'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.catalog.entry.unpublish': async (
          params: Parameters<typeof unpublish>[0],
          context,
        ) => {
          assertUnpublishPeer(context);
          return activeContext.run(context, () => unpublish(params, context));
        },
      },
      streams: {},
    },
  });
}
