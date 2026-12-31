import { createHash } from 'node:crypto';
import { serializedByteLength } from '@canopy/protocol/agents';
import { isCuratedAutomationDetail } from '@canopy/protocol/automation-catalog';
import { isSharedAutomationContentHash } from '@canopy/protocol/automations';
import {
  CORE_SHARE_RESOLVE_QUERY_DEFINITIONS,
  CORE_SHARE_SNAPSHOT_MAX_BYTES,
  type CoreShareResolveParams,
  type CoreShareResolveResult,
  type CoreWorkspaceContextSnapshot,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
  isPipelineContentHash,
  isPipelinePackageDigest,
} from '@canopy/protocol/pipelines';
import {
  SHARED_PLUGIN_READER_VERSION,
  SHARED_PLUGIN_READER_VERSION_HEADER,
} from '@canopy/protocol/plugins';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import { isResourceOwner } from '@canopy/protocol/resource-owner';
import { publicShareSnapshotApiPath } from '@canopy/protocol/share-deep-link';
import { isWorkspaceTemplateContentHash } from '@canopy/protocol/workspace-templates';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { ResourceContextRefusal } from '../workspace/resource-context-guard';

/*
 * CAN-9913 L7: `core.share.resolve`, the deep-link landing's share read, on
 * the daemon. Public shares are read without credentials; team and
 * organization shares under the daemon's own cloud account, then checked
 * against its workspace context as main's resource lanes did. Every failure
 * is the landing's typed refusal. The scoped Agent arm stays on
 * `core.agentSharing.get` and is not read here.
 */

export interface ShareResolveCloudResponse {
  readonly status: number;
  readonly body: unknown;
}

/** No cloud account credential to present: the landing asks to sign in. */
export class ShareResolveSignedOut extends Error {
  constructor() {
    super('No cloud account is signed in.');
    this.name = 'ShareResolveSignedOut';
  }
}

export interface ShareResolveHost {
  readonly apiNamespace: string;
  /**
   * One GET under the cloud origin's `/api/v1/`; `account` presents the
   * daemon's cloud account credential (throws {@link ShareResolveSignedOut}
   * without one), otherwise none. Transport failures throw.
   */
  get(
    path: string,
    init: {
      readonly account: boolean;
      readonly headers: Readonly<Record<string, string>>;
      readonly signal: AbortSignal;
    },
  ): Promise<ShareResolveCloudResponse>;
  /** Organization projects available: the policy plane is on. Read once per resolve. */
  contextEnabled(): boolean;
  contextSnapshot(): Promise<CoreWorkspaceContextSnapshot>;
  /** Throws {@link ResourceContextRefusal} like main's lanes. */
  assertOwner(
    owner: unknown,
    before: CoreWorkspaceContextSnapshot,
    signal: AbortSignal,
  ): Promise<void>;
  /** The reader's own organization owning a refused share, or null. */
  organizationSwitch(
    owner: unknown,
  ): Promise<{ id: string; name: string } | null>;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UPGRADE_CODE = 'pipeline_package_client_upgrade_required';
const CHANGED_CODES: ReadonlySet<string> = new Set([
  'pipeline_share_changed',
  'workspace_template_share_changed',
  'automation_share_changed',
]);

type Snapshot = Record<string, unknown>;
type Refusal = Extract<CoreShareResolveResult, { ok: false }>;

/** A cloud answer outside 2xx, as main's client error carried it. */
class CloudStatus extends Error {
  constructor(
    readonly status: number,
    readonly serverCode?: string,
    readonly requiredPackageVersion?: number,
  ) {
    super(`Cloud answered ${status}`);
  }
}

/** A context refusal of a scoped read, with the owner it refused. */
class ScopedRefusal extends Error {
  constructor(
    readonly reason: string,
    readonly owner: unknown,
  ) {
    super(`Resource unavailable (${reason})`);
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function cloudStatus({ status, body }: ShareResolveCloudResponse): CloudStatus {
  const payload = record(body);
  const nested = record(payload?.['error']);
  const code: unknown = nested?.['code'] ?? payload?.['code'];
  const required: unknown = payload?.['requiredPackageVersion'];
  return new CloudStatus(
    status,
    typeof code === 'string' ? code : undefined,
    typeof required === 'number' &&
      Number.isSafeInteger(required) &&
      required > 0
      ? required
      : undefined,
  );
}

function notFound(): CloudStatus {
  return new CloudStatus(404);
}

function query(entries: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(entries))
    if (value !== undefined) search.set(key, value);
  return search.size > 0 ? `?${search.toString()}` : '';
}

/** Team or organization only; anything else is an unavailable share. */
function scopedShare(detail: Record<string, unknown>): 'team' | 'organization' {
  const scope = detail['shareScope'];
  if (scope === 'team' || scope === 'organization') return scope;
  throw notFound();
}

function sharedBy(
  detail: Record<string, unknown>,
  shareScope: 'team' | 'organization',
): Snapshot {
  const owner = detail['owner'];
  const name = record(detail['createdBy'])?.['name'];
  return isResourceOwner(owner)
    ? {
        sharedBy: {
          name: typeof name === 'string' ? name : null,
          owner,
          shareScope,
        },
      }
    : {};
}

/**
 * The snapshot as the wire carries it: keys the cloud left out (undefined)
 * dropped, as main's IPC did, and refused past the snapshot byte bound.
 */
function wireJson(snapshot: Snapshot): Snapshot | undefined {
  const text = JSON.stringify(snapshot);
  if (
    text.length > CORE_SHARE_SNAPSHOT_MAX_BYTES ||
    Buffer.byteLength(text) > CORE_SHARE_SNAPSHOT_MAX_BYTES
  )
    return undefined;
  return JSON.parse(text) as Snapshot;
}

export function createShareResolver(host: ShareResolveHost): {
  resolve(
    params: CoreShareResolveParams,
    signal: AbortSignal,
  ): Promise<CoreShareResolveResult>;
} {
  const prefix = `/api/v1/${host.apiNamespace}`;

  async function json(
    path: string,
    account: boolean,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const response = await host.get(path, { account, headers, signal });
    if (response.status < 200 || response.status > 299)
      throw cloudStatus(response);
    const body = record(response.body);
    if (!body) throw new Error('Cloud returned an invalid share.');
    return body;
  }

  /** Speaks the newest package version, stepping down once when asked. */
  async function negotiated(
    path: string,
    account: boolean,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const send = (version: number): Promise<Record<string, unknown>> =>
      json(
        path,
        account,
        { ...headers, [PIPELINE_PACKAGE_VERSION_HEADER]: String(version) },
        signal,
      );
    try {
      return await send(PIPELINE_PACKAGE_CLIENT_VERSION);
    } catch (error) {
      const required =
        error instanceof CloudStatus &&
        error.status === 426 &&
        error.serverCode === UPGRADE_CODE
          ? error.requiredPackageVersion
          : undefined;
      if (required === undefined || required >= PIPELINE_PACKAGE_CLIENT_VERSION)
        throw error;
      return send(required);
    }
  }

  /** A scoped read, checked against the context taken before it. */
  async function scoped(
    read: () => Promise<Record<string, unknown>>,
    enabled: boolean,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const before = enabled ? await host.contextSnapshot() : undefined;
    const detail = await read();
    if (before)
      await host.assertOwner(detail['owner'], before, signal).catch((error) => {
        throw error instanceof ResourceContextRefusal
          ? new ScopedRefusal(error.reason, detail['owner'])
          : error;
      });
    return detail;
  }

  const publicPath = (
    entity: CoreShareResolveParams['entity'],
    id: string,
  ): string => publicShareSnapshotApiPath(host.apiNamespace, entity, id);

  async function scopedSkill(
    id: string,
    enabled: boolean,
    signal: AbortSignal,
  ): Promise<Snapshot> {
    const skill = await scoped(
      () =>
        negotiated(
          `${prefix}/skills/${encodeURIComponent(id)}`,
          true,
          {},
          signal,
        ),
      enabled,
      signal,
    );
    const shareScope = scopedShare(skill);
    return {
      ...(enabled ? { sourceRemoteId: skill['id'] } : {}),
      entity: 'skill',
      externalId: skill['id'],
      name: skill['name'],
      description: skill['description'],
      rawSkill: skill['rawSkill'],
      contentHash: skill['contentHash'],
      dependencies: [],
      distributionMode: skill['distributionMode'],
      package: skill['package'],
      scopedShare: true,
      authorUsername: null,
      ...sharedBy(skill, shareScope),
      updatedAt: skill['updatedAt'],
    };
  }

  async function publicFirst(
    read: () => Promise<Snapshot>,
    fallback: () => Promise<Snapshot>,
  ): Promise<Snapshot> {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof CloudStatus) || error.status !== 404) throw error;
      return fallback();
    }
  }

  async function pipeline(
    id: string,
    params: CoreShareResolveParams,
    enabled: boolean,
    signal: AbortSignal,
  ): Promise<Snapshot> {
    const pin = query({
      expectedPipelineContentHash: isPipelineContentHash(
        params.expectedPipelineContentHash,
      )
        ? params.expectedPipelineContentHash
        : undefined,
      expectedDistributionMode: params.expectedDistributionMode,
      expectedPackageDigest: isPipelinePackageDigest(
        params.expectedPackageDigest,
      )
        ? params.expectedPackageDigest
        : undefined,
    });
    return publicFirst(
      () =>
        negotiated(`${publicPath('pipeline', id)}${pin}`, false, {}, signal),
      async () => {
        const path = `${prefix}/pipelines/${encodeURIComponent(id)}`;
        const detail = enabled
          ? await scoped(
              () => negotiated(path, true, {}, signal),
              enabled,
              signal,
            )
          : await json(path, true, {}, signal);
        scopedShare(detail);
        const raw = detail['rawPipeline'];
        return {
          entity: 'pipeline',
          ...(enabled
            ? {
                sourceRemoteId: detail['id'],
                distributionMode:
                  detail['distributionMode'] ?? 'definition_only',
                ...(detail['package'] ? { package: detail['package'] } : {}),
              }
            : {}),
          externalId: detail['id'],
          name: detail['name'],
          description: detail['description'],
          rawPipeline: raw,
          contentHash: createHash('sha256')
            .update(typeof raw === 'string' ? raw : '')
            .digest('hex'),
          authorUsername: null,
          updatedAt: detail['updatedAt'],
        };
      },
    );
  }

  const PLUGIN_PINS = {
    [SHARED_PLUGIN_READER_VERSION_HEADER]: String(SHARED_PLUGIN_READER_VERSION),
  };

  async function scopedPlugin(
    id: string,
    enabled: boolean,
    signal: AbortSignal,
  ): Promise<Snapshot> {
    const detail = await scoped(
      () =>
        json(
          `${prefix}/plugins/${encodeURIComponent(id)}`,
          true,
          PLUGIN_PINS,
          signal,
        ),
      enabled,
      signal,
    );
    const shareScope = scopedShare(detail);
    return {
      entity: 'plugin',
      externalId: detail['externalId'],
      name: detail['name'],
      description: detail['description'],
      ref: detail['ref'],
      refKey: detail['refKey'],
      marketplaceOrigin: detail['marketplaceOrigin'],
      authorUsername: null,
      ...sharedBy(detail, shareScope),
      updatedAt: detail['updatedAt'],
    };
  }

  function changed(): CloudStatus {
    return new CloudStatus(409, 'automation_share_changed');
  }

  async function automation(
    id: string,
    params: CoreShareResolveParams,
    scopedRead: boolean,
    enabled: boolean,
    signal: AbortSignal,
  ): Promise<Snapshot> {
    const hash = isSharedAutomationContentHash(
      params.expectedAutomationContentHash,
    )
      ? params.expectedAutomationContentHash
      : undefined;
    if (params.automationSource === 'curated') {
      const raw = await json(
        `/api/v1/curated-automations/${encodeURIComponent(id)}`,
        true,
        {},
        signal,
      );
      if (!isCuratedAutomationDetail(raw) || raw.key !== id)
        throw new Error('Invalid curated automation content.');
      const digest = createHash('sha256')
        .update(JSON.stringify(raw.automation))
        .digest('hex');
      if (
        serializedByteLength(raw.automation) !== raw.contentSizeBytes ||
        digest !== raw.contentHash
      )
        throw new Error('Curated automation content failed verification.');
      if (hash !== undefined && raw.contentHash !== hash) throw changed();
      return {
        entity: 'automation',
        externalId: raw.key,
        sourceKind: 'curated',
        automation: raw.automation,
        contentHash: raw.contentHash,
        distributionMode:
          raw.package === undefined ? 'definition_only' : 'package',
        ...(raw.package === undefined ? {} : { package: raw.package }),
        authorUsername: null,
        updatedAt: raw.updatedAt,
      };
    }
    if (!scopedRead)
      return negotiated(
        `${publicPath('automation', id)}${query({ expectedAutomationContentHash: hash })}`,
        false,
        {},
        signal,
      );
    const detail = await scoped(
      () =>
        json(
          `${prefix}/automations/${encodeURIComponent(id)}`,
          true,
          {},
          signal,
        ),
      enabled,
      signal,
    );
    if (hash !== undefined && detail['contentHash'] !== hash) throw changed();
    const document = record(detail['automation']);
    return {
      entity: 'automation',
      externalId: detail['id'],
      automation: detail['automation'],
      contentHash: detail['contentHash'],
      distributionMode:
        document?.['capabilityPackage'] === undefined
          ? 'definition_only'
          : 'package',
      authorUsername: null,
      updatedAt: detail['updatedAt'],
    };
  }

  async function workspace(
    id: string,
    params: CoreShareResolveParams,
    signal: AbortSignal,
  ): Promise<Snapshot> {
    const pin = query({
      expectedWorkspaceTemplateContentHash: isWorkspaceTemplateContentHash(
        params.expectedWorkspaceTemplateContentHash,
      )
        ? params.expectedWorkspaceTemplateContentHash
        : undefined,
    });
    return publicFirst(
      () =>
        negotiated(`${publicPath('workspace', id)}${pin}`, false, {}, signal),
      () =>
        negotiated(
          `${prefix}/workspace-template-shares/${encodeURIComponent(id)}${pin}`,
          true,
          {},
          signal,
        ),
    );
  }

  async function scopedCollection(
    id: string,
    enabled: boolean,
    signal: AbortSignal,
  ): Promise<Snapshot> {
    const detail = await scoped(
      () =>
        negotiated(
          `${prefix}/collections/${encodeURIComponent(id)}`,
          true,
          {},
          signal,
        ),
      enabled,
      signal,
    );
    scopedShare(detail);
    const skills = Array.isArray(detail['customSkills'])
      ? detail['customSkills']
      : [];
    return {
      entity: 'collection',
      externalId: detail['id'],
      collection: detail['collection'],
      contentHash: detail['contentHash'],
      itemCounts: detail['itemCounts'],
      customSkills: skills.map((value: unknown) => {
        const skill = record(value) ?? {};
        return {
          id: skill['id'],
          name: skill['name'],
          rawSkill: skill['rawSkill'],
          contentHash: skill['contentHash'],
        };
      }),
      distributionMode: detail['distributionMode'],
      ...(detail['package'] ? { package: detail['package'] } : {}),
      authorUsername: null,
      updatedAt: detail['updatedAt'],
    };
  }

  async function read(
    params: CoreShareResolveParams,
    enabled: boolean,
    signal: AbortSignal,
  ): Promise<Snapshot> {
    const id = params.externalId;
    const scopedRead = params.audience !== undefined;
    switch (params.entity) {
      case 'skill':
        return scopedRead
          ? scopedSkill(id, enabled, signal)
          : publicFirst(
              () => negotiated(publicPath('skill', id), false, {}, signal),
              () => scopedSkill(id, enabled, signal),
            );
      case 'pipeline':
        return pipeline(id, params, enabled, signal);
      case 'plugin':
        return scopedRead
          ? scopedPlugin(id, enabled, signal)
          : json(publicPath('plugin', id), false, PLUGIN_PINS, signal);
      case 'automation':
        return automation(id, params, scopedRead, enabled, signal);
      case 'workspace':
        return workspace(id, params, signal);
      case 'collection':
        // The landing installs members through the pin-honouring install
        // (CAN-10044 rule C7), so it reads plugin pins.
        return scopedRead
          ? scopedCollection(id, enabled, signal)
          : negotiated(
              publicPath('collection', id),
              false,
              PLUGIN_PINS,
              signal,
            );
      case 'agent':
        // Public only: main reads the scoped arm on core.agentSharing.get.
        return negotiated(publicPath('agent', id), false, {}, signal);
    }
  }

  /** Collection pins the landing reviewed; any other answer changed. */
  function collectionChanged(
    params: CoreShareResolveParams,
    snapshot: Snapshot,
  ): boolean {
    const pkg = record(snapshot['package']);
    return (
      (params.expectedCollectionContentHash !== undefined &&
        params.expectedCollectionContentHash !== snapshot['contentHash']) ||
      (params.expectedPackageDigest !== undefined &&
        params.expectedPackageDigest !== pkg?.['digest']) ||
      (params.expectedDistributionMode !== undefined &&
        params.expectedDistributionMode !==
          (pkg ? 'package' : 'definition_only'))
    );
  }

  async function refusal(
    error: unknown,
    params: CoreShareResolveParams,
  ): Promise<Refusal> {
    if (error instanceof ScopedRefusal) {
      const organization =
        error.reason === 'context-mismatch' &&
        params.audience !== undefined &&
        params.automationSource === undefined
          ? await host.organizationSwitch(error.owner).catch(() => null)
          : null;
      return organization === null
        ? { ok: false, reason: 'not-found' }
        : { ok: false, reason: 'context-mismatch', organization };
    }
    if (error instanceof ShareResolveSignedOut)
      return { ok: false, reason: 'sign-in-required' };
    if (!(error instanceof CloudStatus))
      return { ok: false, reason: 'cloud-unreachable' };
    if (error.status === 401) return { ok: false, reason: 'sign-in-required' };
    if (error.status === 403) return { ok: false, reason: 'not-a-member' };
    if (error.status === 404) return { ok: false, reason: 'not-found' };
    if (error.status === 426)
      return { ok: false, reason: 'client-upgrade-required' };
    if (
      error.status === 409 &&
      error.serverCode !== undefined &&
      CHANGED_CODES.has(error.serverCode)
    )
      return { ok: false, reason: 'share-changed' };
    return { ok: false, reason: 'cloud-unreachable' };
  }

  return {
    async resolve(params, signal) {
      const id = params.externalId;
      const curated =
        params.entity === 'automation' && params.automationSource === 'curated';
      if (
        (params.automationSource !== undefined && !curated) ||
        (curated ? !isCuratedCatalogKey(id) : !UUID_PATTERN.test(id))
      )
        return { ok: false, reason: 'not-found' };
      try {
        // The context gate is read once, so one resolve never mixes modes.
        const snapshot = wireJson(
          await read(params, host.contextEnabled(), signal),
        );
        if (snapshot === undefined)
          return { ok: false, reason: 'cloud-unreachable' };
        if (
          snapshot['entity'] !== params.entity ||
          typeof snapshot['externalId'] !== 'string'
        )
          return { ok: false, reason: 'cloud-unreachable' };
        if (
          params.entity === 'collection' &&
          collectionChanged(params, snapshot)
        )
          return { ok: false, reason: 'share-changed' };
        return {
          ok: true,
          snapshot: snapshot as Extract<
            CoreShareResolveResult,
            { ok: true }
          >['snapshot'],
        };
      } catch (error) {
        return refusal(error, params);
      }
    },
  };
}

export const CORE_SHARE_OPERATIONS: readonly string[] = Object.keys(
  CORE_SHARE_RESOLVE_QUERY_DEFINITIONS,
);

export function createCoreShareModule(host: ShareResolveHost): RuntimeModule {
  const resolver = createShareResolver(host);
  return defineRuntimeModule({
    name: 'core.share',
    plane: 'core',
    definitions: {
      queries: CORE_SHARE_RESOLVE_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.share.resolve': (params, context) =>
          resolver.resolve(params, context.signal),
      },
      instructions: {},
      streams: {},
    },
  });
}
