import { createHash, randomUUID } from 'node:crypto';
import { PROJECT_COLORS } from '@canopy/protocol/project-colors';
import { orgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import { isOrgTeamsLapsed } from '@canopy/protocol/canopy-server/org-billing-state-parsing';
import type {
  CanopyJsonValue,
  CoreCoworkOrgDefaultEnsureParams,
  CoreCoworkOrgDefaultEnsureResult,
  CoreCoworkOrganizationOwner,
  CoreCoworkProvisionParams,
  CoreCoworkProvisionResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { validateId } from '../identifiers';
import { isJsonObject } from '../w5/file-store';
import type { WorkspaceIndexReadEntry } from './read-formats';
import type { StoredWorkspaceIndexRepository } from '../w5/workspace-index-repository';
import type { WorkspaceManifestRepository } from '../w5/workspace-manifest-repository';
import { WORKSPACE_MANIFEST_KEYS } from '../w5/workspace-metadata/manifest-keys';
import type { CloudAccountAuthorityRead } from '../cloud-account/authority';
import type {
  CloudAccountRequestPort,
  CloudAccountRequestRefusal,
  CloudAccountResponse,
} from '../cloud-account/request-port';

const ORG_PROJECTS_CAPABILITY = 'org-projects-v1';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is CanopyJsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return true;
  }
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (isRecord(value)) {
    return Object.values(value).every((v) => v === undefined || isJsonValue(v));
  }
  return false;
}

function toJsonObject(value: unknown): Record<string, CanopyJsonValue> {
  if (!isRecord(value)) return {};
  const out: Record<string, CanopyJsonValue> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (isJsonValue(v)) out[k] = v;
  }
  return out;
}

export function orderManifestKeys(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  for (const key of WORKSPACE_MANIFEST_KEYS) {
    if (
      Object.prototype.hasOwnProperty.call(raw, key) &&
      raw[key] !== undefined
    ) {
      ordered[key] = raw[key];
    }
  }
  for (const [key, value] of Object.entries(raw)) {
    if (
      !Object.prototype.hasOwnProperty.call(ordered, key) &&
      value !== undefined
    ) {
      ordered[key] = value;
    }
  }
  return ordered;
}

function paletteColor(count: number): string {
  return PROJECT_COLORS[count % PROJECT_COLORS.length] ?? PROJECT_COLORS[0];
}

function provisionRefused(
  reason: string,
  message: string,
  kind: 'unavailable' | 'failed_precondition' = 'failed_precondition',
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code: 'core.workspace.cowork.provision.refused',
    message,
    retry:
      kind === 'unavailable' ? { kind: 'same_request' } : { kind: 'never' },
    details: { refusalReason: reason },
  });
}

function sameOwnerBinding(
  left: CoreCoworkOrganizationOwner | undefined,
  right: CoreCoworkOrganizationOwner | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.type === right.type &&
    left.organizationId === right.organizationId &&
    left.projectId === right.projectId &&
    left.instanceId === right.instanceId &&
    left.bindingGeneration === right.bindingGeneration
  );
}

export function projectItemFromManifest(
  entry: WorkspaceIndexReadEntry<string>,
  manifest: Readonly<Record<string, unknown>>,
): Record<string, CanopyJsonValue> {
  const classifiedOwner = classifyPersistedWorkspaceOwner(manifest.owner);
  const item: Record<string, unknown> = {
    id: entry.id,
    name: entry.name,
    type: 'cowork',
    color: entry.color,
    collapsed: entry.collapsed,
    order: entry.order,
    ...(typeof manifest.alwaysShow === 'boolean' && {
      alwaysShow: manifest.alwaysShow,
    }),
    ...(typeof manifest.externalPath === 'string' && {
      externalPath: manifest.externalPath,
    }),
    ...(typeof manifest.privateMemory === 'boolean' && {
      privateMemory: manifest.privateMemory,
    }),
    ...(manifest.privateMemoryManagedBy === 'organization' && {
      privateMemoryManagedBy: 'organization',
    }),
    ...(isRecord(manifest.cowork) && { cowork: manifest.cowork }),
    ...(isRecord(manifest.defaultPluginSelections) && {
      defaultPluginSelections: manifest.defaultPluginSelections,
    }),
    ...(typeof manifest.sharedTemplatePublicationKey === 'string' && {
      sharedTemplatePublicationKey: manifest.sharedTemplatePublicationKey,
    }),
    ...(typeof manifest.sharedTemplateExternalId === 'string' && {
      sharedTemplateExternalId: manifest.sharedTemplateExternalId,
    }),
    ...(typeof manifest.sharedTemplateContentHash === 'string' && {
      sharedTemplateContentHash: manifest.sharedTemplateContentHash,
    }),
    ...(typeof manifest.installedFromTemplateExternalId === 'string' && {
      installedFromTemplateExternalId: manifest.installedFromTemplateExternalId,
    }),
    ...(typeof manifest.installedFromTemplateContentHash === 'string' && {
      installedFromTemplateContentHash:
        manifest.installedFromTemplateContentHash,
    }),
    ...(typeof manifest.seededFromBlueprintExternalId === 'string' && {
      seededFromBlueprintExternalId: manifest.seededFromBlueprintExternalId,
    }),
    ...(classifiedOwner.kind === 'organization' && {
      owner: classifiedOwner.owner,
    }),
  };
  return toJsonObject(item);
}

export interface W5CoworkProvisionDeps {
  readonly index: Pick<StoredWorkspaceIndexRepository, 'read' | 'update'>;
  readonly manifests: Pick<
    WorkspaceManifestRepository,
    'read' | 'serialize' | 'replaceDocument'
  >;
}

/**
 * Single-writer W5 default Cowork workspace provisioning in core-daemon.
 * Commits the index entry and manifest through W5CommitLogHost; returns
 * `{ item, scaffold, notify }` so Electron main runs any post-commit managed
 * home scaffold and sidebar refresh.
 */
export async function provisionCoworkWorkspaceInW5(
  deps: W5CoworkProvisionDeps,
  params: CoreCoworkProvisionParams,
): Promise<CoreCoworkProvisionResult> {
  validateId(params.workspaceId, 'workspaceId');
  const publishToIndex = params.publishToIndex !== false;

  let deferredManifestDoc: Record<string, unknown> | null = null;
  let scaffold = false;

  const outcome = await deps.index.update(async (snapshot) => {
    if (snapshot.authority !== 'ok' && snapshot.authority !== 'absent') {
      throw provisionRefused(
        'index-unavailable',
        'The workspace index is unavailable',
        'unavailable',
      );
    }
    const existingEntry = snapshot.entries.find(
      (candidate) => candidate.id === params.workspaceId,
    );
    if (existingEntry && existingEntry.type !== 'cowork') {
      throw provisionRefused(
        'configuration-unavailable',
        `The ${params.name} project configuration is unavailable`,
      );
    }

    const defaultEntry: WorkspaceIndexReadEntry<string> = existingEntry ?? {
      id: params.workspaceId,
      name: params.name,
      type: 'cowork',
      color: paletteColor(snapshot.entries.length),
      collapsed: false,
      order: snapshot.entries.length,
    };

    const initialManifest: Record<string, unknown> = {
      version: 1,
      type: 'cowork',
      repos: [],
      cowork: {
        createdAt: params.createdAt,
        archiveRetentionDays: 7,
      },
      ...(params.owner ? { owner: params.owner } : {}),
    };

    const manifestResult = await deps.manifests.serialize(
      params.workspaceId,
      async () => {
        const read = await deps.manifests.read(params.workspaceId);
        if (read.authority === 'unreadable') {
          throw provisionRefused(
            'configuration-unavailable',
            `The ${params.name} project configuration is unavailable`,
          );
        }
        if (read.authority !== 'absent') {
          if (!isJsonObject(read.document) || read.document.type !== 'cowork') {
            throw provisionRefused(
              'configuration-unavailable',
              `The ${params.name} project configuration is unavailable`,
            );
          }
          const classified = classifyPersistedWorkspaceOwner(
            read.document.owner,
          );
          if (classified.kind === 'malformed') {
            throw provisionRefused(
              'configuration-unavailable',
              `The ${params.name} project configuration is unavailable`,
            );
          }
          const existingOwner =
            classified.kind === 'organization' ? classified.owner : undefined;
          const same =
            params.owner === undefined ||
            sameOwnerBinding(existingOwner, params.owner);
          if (same) {
            return {
              item: projectItemFromManifest(defaultEntry, read.document),
              scaffold: false,
            };
          }
          const updated: Record<string, unknown> = {
            ...read.document,
            owner: params.owner,
          };
          delete updated.ownershipTransfer;
          await deps.manifests.replaceDocument(
            params.workspaceId,
            orderManifestKeys(updated),
            read,
          );
          return {
            item: projectItemFromManifest(defaultEntry, updated),
            scaffold: false,
          };
        }

        // Absent manifest:
        if (existingEntry && !params.owner) {
          return {
            item: toJsonObject({
              ...existingEntry,
              type: 'cowork',
            }),
            scaffold: false,
          };
        }
        const ordered = orderManifestKeys(initialManifest);
        if (!params.owner) {
          // Unbound default: publish index first, then write manifest.
          deferredManifestDoc = ordered;
          return {
            item: projectItemFromManifest(defaultEntry, ordered),
            scaffold: true,
          };
        }
        await deps.manifests.replaceDocument(params.workspaceId, ordered, read);
        return {
          item: projectItemFromManifest(defaultEntry, ordered),
          scaffold: true,
        };
      },
    );

    scaffold = manifestResult.scaffold;
    if (!publishToIndex || existingEntry !== undefined) {
      return {
        result: {
          item: manifestResult.item,
          notify: false,
        },
      };
    }

    return {
      result: {
        item: manifestResult.item,
        notify: true,
      },
      entries: [...snapshot.entries, defaultEntry],
    };
  });

  if (deferredManifestDoc !== null) {
    const docToWrite = deferredManifestDoc;
    await deps.manifests.serialize(params.workspaceId, async () => {
      const read = await deps.manifests.read(params.workspaceId);
      if (read.authority !== 'absent') return;
      await deps.manifests.replaceDocument(
        params.workspaceId,
        docToWrite,
        read,
      );
    });
  }

  return {
    item: outcome.item,
    scaffold,
    notify: outcome.notify,
  };
}

export interface DaemonOrgDefaultCoworkDeps extends W5CoworkProvisionDeps {
  readonly requests?: CloudAccountRequestPort;
  readonly organizationProjectsAvailable: () => boolean;
  readonly readAccount?: () => Promise<CloudAccountAuthorityRead>;
}

function cloudErrorFromRefusal(
  refusal: CloudAccountRequestRefusal,
): CanopyOperationError {
  if (
    refusal.reason === 'signed_out' ||
    refusal.reason === 'session_expired' ||
    refusal.reason === 'rejected'
  ) {
    return new CanopyOperationError({
      kind: 'unauthenticated',
      code: 'core.workspace.templateShare.unauthenticated',
      message: 'Sign in to Canopy Cloud to continue.',
      retry: { kind: 'never' },
      details: {
        cloudErrorCode:
          refusal.reason === 'rejected' ? 'http-error' : 'missing-api-key',
        ...(refusal.reason === 'rejected' && { httpStatus: 401 }),
      },
    });
  }
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.workspace.templateShare.cloudError',
    message: 'Unable to reach Canopy Cloud.',
    retry: { kind: 'same_request' },
    details: { cloudErrorCode: 'network-error' },
  });
}

function cloudErrorFromResponse(
  response: CloudAccountResponse,
): CanopyOperationError {
  const body = isRecord(response.body) ? response.body : null;
  const nested = body && isRecord(body.error) ? body.error : null;
  const message =
    typeof nested?.message === 'string'
      ? `HTTP ${response.status}: ${nested.message}`
      : typeof body?.message === 'string'
        ? `HTTP ${response.status}: ${body.message}`
        : `HTTP ${response.status}`;
  const serverCode =
    typeof nested?.code === 'string'
      ? nested.code
      : typeof body?.code === 'string'
        ? body.code
        : undefined;
  return new CanopyOperationError({
    kind:
      response.status === 403
        ? 'permission_denied'
        : response.status === 404
          ? 'not_found'
          : response.status === 409
            ? 'conflict'
            : response.status >= 500
              ? 'unavailable'
              : 'failed_precondition',
    code: 'core.workspace.templateShare.cloudError',
    message,
    retry: { kind: 'never' },
    details: {
      cloudErrorCode: 'http-error',
      httpStatus: response.status,
      ...(serverCode !== undefined && { serverCode }),
    },
  });
}

function claimIdempotencyKey(
  projectId: string,
  deviceId: string,
  installationGeneration: number,
): string {
  return createHash('sha256')
    .update(`${projectId}:${deviceId}:${installationGeneration}`)
    .digest('hex');
}

export interface DaemonOrgDefaultCoworkService {
  ensure(
    params: CoreCoworkOrgDefaultEnsureParams,
    expectedAccountId?: string,
  ): Promise<CoreCoworkOrgDefaultEnsureResult>;
}

export function createDaemonOrgDefaultCoworkService(
  deps: DaemonOrgDefaultCoworkDeps,
): DaemonOrgDefaultCoworkService {
  const attempts = new Map<string, Promise<CoreCoworkOrgDefaultEnsureResult>>();

  async function runEnsure(
    params: CoreCoworkOrgDefaultEnsureParams,
    expectedAccountId?: string,
  ): Promise<CoreCoworkOrgDefaultEnsureResult> {
    if (!deps.organizationProjectsAvailable() || !deps.requests) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.cowork.unavailable',
        message: 'Organization Chats is not available',
        retry: { kind: 'never' },
      });
    }
    if (deps.readAccount) {
      const accountRead = await deps.readAccount();
      if (accountRead.kind !== 'ok') {
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.workspace.cowork.unavailable',
          message: 'The cloud account store is temporarily unavailable',
          retry: { kind: 'same_request' },
        });
      }
      const record = accountRead.record;
      const capabilities: unknown = record?.entry['capabilities'];
      const eligible =
        record !== null &&
        record.organizationIds.includes(params.organizationId.toLowerCase()) &&
        !isOrgTeamsLapsed(record.orgBillingStates, params.organizationId) &&
        Array.isArray(capabilities) &&
        capabilities.includes(ORG_PROJECTS_CAPABILITY);
      if (!eligible) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.workspace.cowork.unavailable',
          message: 'Organization Chats is not available',
          retry: { kind: 'never' },
        });
      }
    }

    const localWorkspaceId = orgDefaultCoworkWorkspaceId(params.organizationId);
    validateId(localWorkspaceId, 'workspaceId');

    // 1. Ensure hosted default Chats project definition.
    const defaultChatsRes = await deps.requests.request({
      audience: {
        operation: 'core.workspace.cowork.orgDefault.ensure',
        key: randomUUID(),
      },
      method: 'POST',
      path: '/api/v1/projects/default-chats',
      body: { organizationId: params.organizationId },
      requireValidated401: true,
      ...(expectedAccountId !== undefined && { expectedAccountId }),
    });
    if (defaultChatsRes.kind === 'refused') {
      throw cloudErrorFromRefusal(defaultChatsRes);
    }
    if (defaultChatsRes.status < 200 || defaultChatsRes.status > 299) {
      throw cloudErrorFromResponse(defaultChatsRes);
    }
    const projectId =
      isRecord(defaultChatsRes.body) &&
      typeof defaultChatsRes.body.id === 'string'
        ? defaultChatsRes.body.id
        : null;
    if (!projectId) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.workspace.templateShare.cloudError',
        message: 'Invalid default-chats response from Canopy Cloud.',
        retry: { kind: 'same_request' },
      });
    }

    // 2. Check existing local ownership before claiming.
    const manifestRead = await deps.manifests.read(localWorkspaceId);
    let persistedOwner: CoreCoworkOrganizationOwner | null = null;
    if (manifestRead.authority === 'unreadable') {
      throw provisionRefused(
        'configuration-unavailable',
        'The local Cowork workspace configuration is unavailable',
      );
    }
    if (manifestRead.authority === 'ok') {
      const doc = isJsonObject(manifestRead.document)
        ? manifestRead.document
        : null;
      const classified = classifyPersistedWorkspaceOwner(doc?.owner);
      if (
        doc?.type === 'cowork' &&
        classified.kind === 'organization' &&
        classified.owner.organizationId === params.organizationId &&
        classified.owner.projectId === projectId
      ) {
        persistedOwner = classified.owner;
      } else {
        throw provisionRefused(
          'identity-changed',
          'The local workspace id is already in use',
        );
      }
    }

    // 3. Claim workspace instance on Cloud.
    const claimRes = await deps.requests.request({
      audience: {
        operation: 'core.workspace.cowork.orgDefault.ensure',
        key: randomUUID(),
      },
      method: 'POST',
      path: `/api/v1/projects/${encodeURIComponent(projectId)}/instances/claim`,
      body: {
        idempotencyKey: claimIdempotencyKey(
          projectId,
          params.deviceId,
          params.installationGeneration,
        ),
        deviceId: params.deviceId,
        installationGeneration: params.installationGeneration,
        localWorkspaceId,
      },
      requireValidated401: true,
      ...(defaultChatsRes.accountId !== null && {
        expectedAccountId: defaultChatsRes.accountId,
      }),
      expectedCredentialGeneration: defaultChatsRes.credentialGeneration,
    });
    if (claimRes.kind === 'refused') {
      throw cloudErrorFromRefusal(claimRes);
    }
    if (claimRes.status < 200 || claimRes.status > 299) {
      throw cloudErrorFromResponse(claimRes);
    }
    const claimBody = isRecord(claimRes.body) ? claimRes.body : null;
    const instanceId =
      typeof claimBody?.instanceId === 'string' ? claimBody.instanceId : null;
    const operationId =
      typeof claimBody?.operationId === 'string' ? claimBody.operationId : null;
    const fencingGeneration =
      typeof claimBody?.fencingGeneration === 'number' &&
      Number.isInteger(claimBody.fencingGeneration) &&
      claimBody.fencingGeneration >= 0
        ? claimBody.fencingGeneration
        : null;
    if (!instanceId || !operationId || fencingGeneration === null) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.workspace.templateShare.cloudError',
        message: 'Invalid claim response from Canopy Cloud.',
        retry: { kind: 'same_request' },
      });
    }

    const owner: CoreCoworkOrganizationOwner = {
      type: 'organization',
      organizationId: params.organizationId,
      projectId,
      instanceId,
      bindingGeneration: fencingGeneration,
    };

    // 4. Stage local W5 manifest if owner binding changed.
    let scaffold = false;
    if (!sameOwnerBinding(persistedOwner ?? undefined, owner)) {
      const staged = await provisionCoworkWorkspaceInW5(deps, {
        workspaceId: localWorkspaceId,
        owner,
        publishToIndex: false,
        name: params.name,
        createdAt: params.createdAt,
      });
      scaffold = scaffold || staged.scaffold;
    }

    // 5. Mark instance ready on Cloud.
    const completeRes = await deps.requests.request({
      audience: {
        operation: 'core.workspace.cowork.orgDefault.ensure',
        key: randomUUID(),
      },
      method: 'POST',
      path: `/api/v1/projects/instances/${encodeURIComponent(instanceId)}/complete`,
      body: {
        operationId,
        fencingGeneration,
        outcome: 'ready',
      },
      requireValidated401: true,
      ...(claimRes.accountId !== null && {
        expectedAccountId: claimRes.accountId,
      }),
      expectedCredentialGeneration: claimRes.credentialGeneration,
    });
    if (completeRes.kind === 'refused') {
      throw cloudErrorFromRefusal(completeRes);
    }
    if (completeRes.status < 200 || completeRes.status > 299) {
      throw cloudErrorFromResponse(completeRes);
    }

    // 6. Publish local W5 index entry.
    const published = await provisionCoworkWorkspaceInW5(deps, {
      workspaceId: localWorkspaceId,
      owner,
      publishToIndex: true,
      name: params.name,
      createdAt: params.createdAt,
    });
    scaffold = scaffold || published.scaffold;

    return {
      workspaceId: localWorkspaceId,
      instanceId,
      scaffold,
      notify: published.notify,
    };
  }

  return {
    ensure(
      params: CoreCoworkOrgDefaultEnsureParams,
      expectedAccountId?: string,
    ): Promise<CoreCoworkOrgDefaultEnsureResult> {
      const key = params.organizationId.toLowerCase();
      const previous = attempts.get(key) ?? Promise.resolve();
      const current = previous
        .catch(() => undefined)
        .then(() => runEnsure(params, expectedAccountId));
      attempts.set(key, current);
      const cleanup = (): void => {
        if (attempts.get(key) === current) attempts.delete(key);
      };
      void current.then(cleanup, cleanup);
      return current;
    },
  };
}
