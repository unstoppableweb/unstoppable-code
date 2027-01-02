import type { BrowserWindow } from 'electron';
import { BRAND } from '@canopy/brand/current';
import {
  requireProviderForModel,
  type ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import type {
  ListSharedAgentsResponse,
  SharedAgentDetail,
} from '@canopy/execution-engine/types/agent-models';
import { isAgentDefaultBaseModel } from '@canopy/protocol/agents';
import {
  CoreAgentSharingPackageManifestV1Schema,
  type CoreAgentShareOwner,
  type CoreAgentSharingHostRequestPayload,
  type CoreAgentSharingHostResponsePayload,
  type CoreAgentSharingSerializedHostError,
  SHARED_AGENT_READER_VERSION_HEADER,
} from '@canopy/protocol/canopy-core';
import {
  getShareablePluginRefKey,
  withReviewedRevision,
} from '@canopy/protocol/plugins';
import { z } from 'zod';
import {
  assertAgentOwnerDestination,
  assertAgentShareOrigin,
  recordSharedAgentInstall,
} from '../agents/agent-install-context';
import { assertBaseModel } from '../agents/agent-model-store';
import { getAgentPackageBlob } from '../agents/canopy-server-client';
import {
  agentContextSnapshot,
  agentResourceContextEnabled,
  assertAgentContext,
  assertAgentContextSnapshot,
  listAgentLanes,
} from '../agents/resource-lanes';
import {
  assertCanopyCloudCapability,
  CanopyCloudClientError,
  requestCanopyCloudJson,
  requestCanopyCloudJsonConditional,
  requestCanopyCloudNoContent,
} from '../canopy-cloud/client';
import { trackCloudWrites } from '../canopy-cloud/cloud-write-tracking';
import { recordSharedItemInstall } from '../canopy-cloud/shared-item-subscriptions';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import { daemonNotOfferedError } from '../lib/daemon-mcp-curated-route';
import { RESOURCE_REFUSAL } from '../lib/resource-context-error';
import { mcpServerStatusLookups } from '../mcp/connection-status';
import { listSharedTeams } from '../pipelines/canopy-server-client';
import { operationHostError } from './daemon-agent-sharing-host-error';
import {
  analyzeSubjectCapabilityPackage,
  cancelPackageAnalysis,
  createSubjectCapabilityPackage,
} from '../pipelines/pipeline-package-service';
import {
  loadShareablePluginCatalog,
  matchSharedImportRefs,
  resolveShareablePluginRefs,
} from '../plugins/shareable-plugin-resolution';
import { mapPluginSelectionsToPortable } from '../plugins/workspace-template-authoring';
import {
  pinnedRefKeys,
  prepareSharedImportRefs,
} from '../plugins/workspace-template-import';
import {
  ShareOperationError,
  ShareStageError,
} from '../sharing/share-operation-result';
import { installSubjectCapabilityPackage } from '../skills/skill-package-install';

const API_PREFIX = `/api/v1/${BRAND.web.apiNamespace}`;

const PackageDownloadSchema = z.strictObject({
  digest: z.string().min(1),
  manifest: CoreAgentSharingPackageManifestV1Schema,
});

function serializeHostError(
  error: unknown,
  writeSent: boolean,
  readsOperationErrors: boolean,
): CoreAgentSharingSerializedHostError {
  if (error instanceof ShareStageError) {
    const inner = serializeHostError(
      error.failureCause,
      writeSent,
      readsOperationErrors,
    );
    return {
      ...inner,
      shareStage: inner.shareStage ?? error.stage,
    };
  }
  if (error instanceof CanopyCloudClientError) {
    return {
      kind: 'cloud',
      message: error.message,
      cloudCode: error.code,
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(error.serverCode !== undefined
        ? { serverCode: error.serverCode }
        : {}),
      ...(error.serverReason !== undefined
        ? { serverReason: error.serverReason }
        : {}),
      ...(error.requestId !== undefined ? { requestId: error.requestId } : {}),
      ...(error.retryAfterMs !== undefined
        ? { retryAfterMs: error.retryAfterMs }
        : {}),
      isValidatedServerError: error.isValidatedServerError,
      failedRead: error.failedRead,
      ...(error.requiredPackageVersion !== undefined
        ? { requiredPackageVersion: error.requiredPackageVersion }
        : {}),
      ...(writeSent ? { writeSent: true } : {}),
    };
  }
  if (error instanceof ShareOperationError) {
    return {
      kind: 'share',
      message: error.message,
      shareKind: error.kind,
      ...(error.stage !== undefined ? { shareStage: error.stage } : {}),
      ...(writeSent ? { writeSent: true } : {}),
    };
  }
  if (error instanceof Error && RESOURCE_REFUSAL.test(error.message.trim())) {
    return {
      kind: 'resource_refusal',
      message: error.message.trim(),
      ...(writeSent ? { writeSent: true } : {}),
    };
  }
  const operation = readsOperationErrors
    ? operationHostError(error, writeSent)
    : undefined;
  if (operation) return operation;
  return {
    kind: 'plain',
    message:
      error instanceof Error && error.message.trim().length > 0
        ? error.message
        : 'Host step failed.',
    ...(writeSent ? { writeSent: true } : {}),
  };
}

function emptySelections(): ChatTabPluginSelections {
  return { collectionIds: [], skillRefs: [], pluginRefs: [] };
}

const ALLOWED_CLOUD_HEADER_NAMES = new Set([
  'x-pipeline-package-version',
  SHARED_AGENT_READER_VERSION_HEADER.toLowerCase(),
]);
const SAFE_PATH_SEGMENT = /^[a-zA-Z0-9._:-]+$/;
const ENCODED_TRAVERSAL_PATTERN = /%(?:2e|2f|5c|00)/i;

function decodeSafeSegment(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new Error('Invalid Cloud request path.');
  }
  if (
    decoded === '.' ||
    decoded === '..' ||
    !SAFE_PATH_SEGMENT.test(decoded) ||
    decoded.includes('/') ||
    decoded.includes('\\')
  ) {
    throw new Error('Invalid Cloud request path.');
  }
  return decoded;
}

export function assertRelativeCloudPath(pathname: string): string {
  if (
    !pathname.startsWith('/') ||
    pathname.startsWith('//') ||
    pathname.includes('..') ||
    pathname.includes('\\') ||
    pathname.includes('//') ||
    pathname.includes('@') ||
    /[\r\n\0\t ]/.test(pathname) ||
    ENCODED_TRAVERSAL_PATTERN.test(pathname)
  ) {
    throw new Error('Invalid Cloud request path.');
  }
  let parsed: URL;
  try {
    parsed = new URL(pathname, 'https://cloud.invalid');
  } catch {
    throw new Error('Invalid Cloud request path.');
  }
  if (
    parsed.origin !== 'https://cloud.invalid' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error('Invalid Cloud request path.');
  }
  const canonicalPath = parsed.pathname;
  if (
    canonicalPath.includes('..') ||
    canonicalPath.includes('//') ||
    ENCODED_TRAVERSAL_PATTERN.test(canonicalPath)
  ) {
    throw new Error('Invalid Cloud request path.');
  }
  const agentsBase = `${API_PREFIX}/agents`;
  if (canonicalPath === agentsBase) {
    return `${canonicalPath}${parsed.search}`;
  }
  if (canonicalPath.startsWith(`${agentsBase}/`)) {
    const remainder = canonicalPath.slice(`${agentsBase}/`.length).split('/');
    if (remainder.length === 1) {
      decodeSafeSegment(remainder[0]);
      return `${canonicalPath}${parsed.search}`;
    }
    if (remainder.length === 2 && remainder[1] === 'public-share') {
      decodeSafeSegment(remainder[0]);
      return `${canonicalPath}${parsed.search}`;
    }
    throw new Error('Invalid Cloud request path.');
  }
  const packagePrefix = '/api/v1/agents/';
  if (canonicalPath.startsWith(packagePrefix)) {
    const remainder = canonicalPath.slice(packagePrefix.length).split('/');
    if (remainder.length === 2 && remainder[1] === 'package') {
      decodeSafeSegment(remainder[0]);
      return `${canonicalPath}${parsed.search}`;
    }
  }
  throw new Error('Invalid Cloud request path.');
}

function sanitizeCloudHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!ALLOWED_CLOUD_HEADER_NAMES.has(key.toLowerCase())) {
      throw new Error(`Disallowed Cloud request header: ${key}`);
    }
    sanitized[key] = value;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error('Agent sharing host request was cancelled.');
  }
}

export interface AgentSharingHostExecutorOptions {
  readonly getWindow: () => BrowserWindow | null;
  readonly signal?: AbortSignal;
  readonly readsOperationErrors?: boolean;
  readonly finalizePackagedImport?: (input: {
    readonly importToken: string;
    readonly installedSkillNames: readonly string[];
  }) => Promise<{ readonly contentHash: string }>;
  readonly rollbackPackagedImport?: (input: {
    readonly importToken: string;
  }) => Promise<void>;
}

export async function executeAgentSharingHostRequest(
  payload: CoreAgentSharingHostRequestPayload,
  options: AgentSharingHostExecutorOptions,
): Promise<CoreAgentSharingHostResponsePayload> {
  const tracked = trackCloudWrites(async (): Promise<unknown> => {
    throwIfAborted(options.signal);
    switch (payload.action) {
      case 'cloud.assertCapability': {
        await assertCanopyCloudCapability(payload.capability);
        return undefined;
      }

      case 'cloud.http': {
        const canonicalPath = assertRelativeCloudPath(payload.path);
        const headers = sanitizeCloudHeaders(payload.headers);
        const init: RequestInit = {
          method: payload.method,
          ...(headers ? { headers } : {}),
          ...(payload.bodyJson !== undefined ? { body: payload.bodyJson } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        };
        if (payload.expect === 'no-content') {
          await requestCanopyCloudNoContent(canonicalPath, init);
          return undefined;
        }
        return requestCanopyCloudJson<unknown>(canonicalPath, init);
      }

      case 'context.listLanes': {
        return listAgentLanes(
          {
            ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
            ...(payload.cursor !== undefined ? { cursor: payload.cursor } : {}),
            ...(payload.query !== undefined ? { query: payload.query } : {}),
            ...(payload.createdBy !== undefined
              ? { createdBy: payload.createdBy }
              : {}),
          },
          (lane, cursor, etag) => {
            const query = new URLSearchParams();
            if (payload.limit !== undefined)
              query.set('limit', String(payload.limit));
            if (cursor) query.set('cursor', cursor);
            if (payload.query) query.set('q', payload.query);
            if (payload.createdBy) query.set('createdBy', payload.createdBy);
            query.set(
              'shareScope',
              lane.kind === 'personal' ? 'private' : 'organization',
            );
            if (lane.kind === 'organization') {
              query.set('organizationId', lane.organizationId);
            }
            return requestCanopyCloudJsonConditional<ListSharedAgentsResponse>(
              `${API_PREFIX}/agents?${query.toString()}`,
              { etag },
            );
          },
        );
      }

      case 'context.getState': {
        const enabled = agentResourceContextEnabled();
        const account = await readCanopyCloudAccountWithStatus();
        const accountId =
          account.status === 'ok' ? account.entry?.account?.id : undefined;
        const cloudDisplayName = `${BRAND.displayName} Cloud`;
        if (!enabled) {
          return {
            enabled: false,
            cloudDisplayName,
            ...(accountId !== undefined ? { accountId } : {}),
          };
        }
        const snapshot = await agentContextSnapshot();
        return {
          enabled: true,
          snapshot,
          cloudDisplayName,
          ...(accountId !== undefined ? { accountId } : {}),
        };
      }

      case 'context.assertSnapshot': {
        await assertAgentContextSnapshot(payload.snapshot);
        return undefined;
      }

      case 'context.assertOwner': {
        await assertAgentContext({ owner: payload.owner });
        return undefined;
      }

      case 'context.assertStoredAgent': {
        throw daemonNotOfferedError();
      }

      case 'context.assertShareDestination': {
        if (!agentResourceContextEnabled()) {
          return { owner: null };
        }
        let owner: CoreAgentShareOwner | undefined;
        if (payload.shareScope === 'organization' && payload.organizationId) {
          owner = {
            type: 'organization',
            id: payload.organizationId,
            name: null,
          };
        } else if (payload.shareScope === 'team' && payload.teamId) {
          const team = (
            await listSharedTeams({ id: payload.teamId })
          ).data.find((row) => row.id === payload.teamId);
          owner = team
            ? {
                type: 'team',
                id: team.id,
                name: team.name,
                organization: {
                  id: team.organization.id,
                  name: team.organization.name,
                },
              }
            : undefined;
        } else {
          owner = { type: 'user', id: 'local', name: null };
        }
        await assertAgentContext({ owner });
        return { owner: owner ?? null };
      }

      case 'context.assertShareOrigin': {
        await assertAgentShareOrigin(
          payload.localId,
          payload.destinationOwner ?? undefined,
        );
        return undefined;
      }

      case 'context.assertOwnerDestination': {
        await assertAgentOwnerDestination(
          payload.sourceOwner,
          payload.destinationOwner ?? undefined,
        );
        return undefined;
      }

      case 'context.assertBaseModel': {
        assertBaseModel(payload.baseModel);
        return undefined;
      }

      case 'context.recordInstall': {
        const detail: SharedAgentDetail = payload.detail;
        await recordSharedAgentInstall(
          detail,
          payload.localId,
          options.signal,
          payload.checkedFor,
        );
        return undefined;
      }

      case 'plugins.resolveRefs': {
        const selections = emptySelections();
        if (payload.refs.length === 0) {
          return { selections, matchedRefs: [], unmatchedRefs: [] };
        }
        const pinnedKeys = pinnedRefKeys(payload.refs);
        if (payload.installMissing) await prepareSharedImportRefs(payload.refs);
        const providerOptions = isAgentDefaultBaseModel(payload.baseModel)
          ? {}
          : { providerType: requireProviderForModel(payload.baseModel) };
        const catalog =
          payload.forImport === true || payload.installMissing
            ? null
            : await loadShareablePluginCatalog();
        const matches =
          catalog === null
            ? await matchSharedImportRefs(payload.refs, {
                preview: false,
                pinnedKeys,
                ...providerOptions,
              })
            : resolveShareablePluginRefs(
                payload.refs,
                catalog,
                providerOptions,
              );
        const revisions: Record<string, string> = {};
        const matchedRefs: string[] = [];
        const unmatchedRefs: string[] = [];
        for (const match of matches) {
          if (match.matchState === 'unmatched') {
            unmatchedRefs.push(getShareablePluginRefKey(match.ref));
            continue;
          }
          matchedRefs.push(match.catalogKey);
          if (match.selection.kind === 'skill') {
            selections.skillRefs.push({
              sourceId: match.selection.sourceId,
              skillName: match.selection.skillName,
            });
          } else {
            selections.pluginRefs.push({
              marketplaceId: match.selection.marketplaceId,
              pluginName: match.selection.pluginName,
            });
            const { marketplaceId, pluginName } = match.selection;
            const row =
              payload.pinRevisions === true && catalog !== null
                ? catalog.marketplaces
                    .find(({ id }) => id === marketplaceId)
                    ?.plugins.find(({ name }) => name === pluginName)
                : undefined;
            const pinned =
              row === undefined
                ? undefined
                : withReviewedRevision(match.ref, row);
            if (
              (pinned?.type === 'plugin' || pinned?.type === 'claude_plugin') &&
              pinned.revision !== undefined
            )
              revisions[getShareablePluginRefKey(match.ref)] = pinned.revision;
          }
        }
        return {
          selections,
          matchedRefs,
          unmatchedRefs,
          ...(payload.pinRevisions === true ? { revisions } : {}),
        };
      }

      case 'plugins.mapPortable': {
        const { refs, unresolved } = await mapPluginSelectionsToPortable(
          payload.pluginSelections,
          undefined,
          { includeMcpServers: false },
        );
        return { refs, unresolved };
      }

      case 'plugins.resolvePackageMcpRefs': {
        const refs = new Map<string, { serverId: string; configId: string }>();
        const lookups = mcpServerStatusLookups(options.signal);
        for (const requirement of payload.packageSummary
          .environmentRequirements) {
          if (requirement.kind !== 'mcp') continue;
          const status =
            (await lookups.byCatalogId(requirement.displayName)) ??
            (await lookups.byName(requirement.displayName));
          const config = status?.configs[0];
          if (!status || !config) continue;
          refs.set(`${status.serverId}/${config.configId}`, {
            serverId: status.serverId,
            configId: config.configId,
          });
        }
        return { mcpServerRefs: Array.from(refs.values()) };
      }

      case 'package.analyze': {
        return analyzeSubjectCapabilityPackage({
          rawContent: payload.rawContent,
          scopeKey: payload.scopeKey,
          selections: payload.selections,
          promptTexts: payload.promptTexts,
          dismissedInvocations: payload.dismissedInvocations,
        });
      }

      case 'package.cancel': {
        await cancelPackageAnalysis(payload.analysisId);
        return undefined;
      }

      case 'package.commit': {
        return createSubjectCapabilityPackage(
          {
            analysisId: payload.analysisId,
            selectedOptionalResourceIds: payload.selectedOptionalResourceIds,
          },
          options.getWindow,
          undefined,
          () => throwIfAborted(options.signal),
        );
      }

      case 'package.install': {
        throwIfAborted(options.signal);
        if (
          !options.finalizePackagedImport ||
          !options.rollbackPackagedImport
        ) {
          throw new Error(
            'Daemon package finalization callbacks are required for packaged Agent installs.',
          );
        }
        const finalizePackagedImport = options.finalizePackagedImport;
        const rollbackPackagedImport = options.rollbackPackagedImport;
        const parsedDownload = PackageDownloadSchema.parse(
          JSON.parse(payload.downloadJson),
        );
        const installedSkillNames: string[] = [];
        const installSnapshot = agentResourceContextEnabled()
          ? await agentContextSnapshot()
          : undefined;
        await installSubjectCapabilityPackage({
          owner: { kind: 'agent', localId: payload.ownerLocalId },
          originExternalId: payload.originExternalId,
          packageRef: payload.packageRef,
          download: parsedDownload,
          fetchBlob: (sha256) =>
            getAgentPackageBlob(
              payload.originExternalId,
              payload.packageRef.digest,
              sha256,
            ),
          finalizeInstall: async (installed) => {
            throwIfAborted(options.signal);
            if (installSnapshot !== undefined) {
              await assertAgentContextSnapshot(installSnapshot);
            }
            throwIfAborted(options.signal);
            installedSkillNames.length = 0;
            for (const skill of installed.installedSkills) {
              installedSkillNames.push(skill.localName);
            }
            const finalized = await finalizePackagedImport({
              importToken: payload.importToken,
              installedSkillNames,
            });
            return finalized.contentHash;
          },
          rollbackFinalization: async () => {
            await rollbackPackagedImport({
              importToken: payload.importToken,
            });
          },
        });
        return { installedSkillNames };
      }

      case 'subscriptions.recordSharedInstall': {
        recordSharedItemInstall({
          kind: 'agent',
          remoteId: payload.remoteId,
          sourceKind: 'shared',
          contentHash: payload.contentHash,
          localId: payload.localId,
        });
        return undefined;
      }
    }
  });

  try {
    const value = await tracked.result;
    return value === undefined
      ? { ok: true }
      : { ok: true, valueJson: JSON.stringify(value) };
  } catch (error) {
    return {
      ok: false,
      error: serializeHostError(
        error,
        tracked.writeSent(),
        options.readsOperationErrors === true,
      ),
    };
  }
}
