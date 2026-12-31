import { randomUUID } from 'node:crypto';
import type {
  CoreAgentShareOwner,
  CoreAgentSharingDetail,
  CoreAgentSharingHostRequestPayload,
  CoreAgentSharingHostRequestRespondResult,
  CoreAgentSharingHostRequestsItem,
  CoreAgentSharingHostResponsePayload,
  CoreAgentSharingInvocationDismissal,
  CoreAgentSharingListParams,
  CoreAgentSharingListResult,
  CoreAgentSharingPackageAnalysisSummary,
  CoreAgentSharingPackageCommitValue,
  CoreAgentSharingPackageRef,
  CoreAgentSharingPackageSummary,
  CoreAgentSharingPinnedPluginRef,
  CoreAgentSharingPluginRef,
  CoreAgentSharingPluginSelections,
} from '@canopy/protocol/canopy-core';
import {
  CoreAgentSharingHostContextStateSchema,
  CoreAgentSharingHostMapPortableResultSchema,
  CoreAgentSharingHostNullableOwnerSchema,
  CoreAgentSharingHostPackageInstallResultSchema,
  CoreAgentSharingHostPackageMcpRefsResultSchema,
  CoreAgentSharingHostResolveRefsResultSchema,
  CoreAgentSharingListResultSchema,
  CoreAgentSharingPackageAnalysisSummarySchema,
  CoreAgentSharingPackageCommitValueSchema,
  SHARED_AGENT_READER_VERSION_HEADER,
} from '@canopy/protocol/canopy-core';
import type { AgentShareScope } from '@canopy/protocol/agents';
import { CanopyOperationError } from '../../../runtime/errors';
import { AgentSharingHostError } from './share-errors';

export const DEFAULT_AGENT_SHARING_HOST_REQUEST_TIMEOUT_MS = 120_000;
/**
 * Package transfers (`package.commit` uploads, `package.install` downloads)
 * may legitimately run as long as the desktop package uploader allows
 * (`PACKAGE_DEADLINE_MAX_MS`, 10 minutes), plus a margin so the host's own
 * deadline fires first and reports its specific error.
 */
export const AGENT_SHARING_PACKAGE_TRANSFER_TIMEOUT_MS = 10 * 60_000 + 30_000;

/** Receipt authorization runs inside the canonical Agent mutation lock. A dead
 * desktop must fail closed promptly instead of blocking every Agent writer for
 * the general Cloud timeout. This local account/receipt step does no transfer.
 */
const RECORD_INSTALL_TIMEOUT_MS = 5_000;

const PACKAGE_TRANSFER_ACTIONS: ReadonlySet<string> = new Set([
  'package.commit',
  'package.install',
]);

export interface AgentSharingContextState {
  readonly enabled: boolean;
  readonly snapshot?: string;
  readonly accountId?: string;
  readonly cloudDisplayName?: string;
}

export interface AgentSharingResolveRefsResult {
  readonly selections: CoreAgentSharingPluginSelections;
  readonly matchedRefs: string[];
  readonly unmatchedRefs: string[];
  /** Each matched plugin's reviewed commit, by ref key (CAN-10044). */
  readonly revisions?: Readonly<Record<string, string>>;
}

export interface AgentSharingMapPortableResult {
  readonly refs: CoreAgentSharingPluginRef[];
  readonly unresolved: string[];
}

export interface AgentSharingPackageInstallResult {
  readonly installedSkillNames: string[];
}

export interface AgentSharingHostPort {
  assertCapability(
    capability: 'agents-crud-v1',
    signal?: AbortSignal,
  ): Promise<void>;
  cloudHttpJson(
    input: {
      readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
      readonly path: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly bodyJson?: string;
    },
    signal?: AbortSignal,
  ): Promise<unknown>;
  cloudHttpNoContent(
    input: {
      readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
      readonly path: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly bodyJson?: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  listLanes(
    params: Pick<
      CoreAgentSharingListParams,
      'limit' | 'cursor' | 'query' | 'createdBy'
    >,
    signal?: AbortSignal,
  ): Promise<CoreAgentSharingListResult>;
  getContextState(signal?: AbortSignal): Promise<AgentSharingContextState>;
  assertContextSnapshot(snapshot: string, signal?: AbortSignal): Promise<void>;
  assertContextOwner(
    owner: CoreAgentShareOwner,
    signal?: AbortSignal,
  ): Promise<void>;
  assertStoredAgentContext(
    input: {
      readonly localId: string;
      readonly remoteId?: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  /** Rejects a base model this desktop cannot select (or another Agent). */
  assertBaseModel(baseModel: string, signal?: AbortSignal): Promise<void>;
  assertShareDestination(
    input: {
      readonly shareScope?: AgentShareScope;
      readonly teamId?: string;
      readonly organizationId?: string;
    },
    signal?: AbortSignal,
  ): Promise<CoreAgentShareOwner | null>;
  assertShareOrigin(
    input: {
      readonly localId: string;
      readonly destinationOwner: CoreAgentShareOwner | null;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  assertOwnerDestination(
    input: {
      readonly sourceOwner: CoreAgentShareOwner;
      readonly destinationOwner: CoreAgentShareOwner | null;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  recordInstall(
    input: {
      readonly detail: CoreAgentSharingDetail;
      readonly localId: string;
    },
    signal?: AbortSignal,
    options?: { readonly lockHeld?: boolean },
  ): Promise<void>;
  resolvePluginRefs(
    input: {
      readonly refs: CoreAgentSharingPinnedPluginRef[];
      readonly baseModel: string;
      readonly installMissing: boolean;
      readonly forImport?: boolean;
      /** Ask for each matched plugin's reviewed commit (CAN-10044). */
      readonly pinRevisions?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<AgentSharingResolveRefsResult>;
  mapPortablePlugins(
    pluginSelections: CoreAgentSharingPluginSelections,
    signal?: AbortSignal,
  ): Promise<AgentSharingMapPortableResult>;
  resolvePackageMcpRefs(
    packageSummary: CoreAgentSharingPackageSummary,
    signal?: AbortSignal,
  ): Promise<Array<{ serverId: string; configId: string }>>;
  analyzePackage(
    input: {
      readonly rawContent: string;
      readonly scopeKey: string;
      readonly selections: CoreAgentSharingPluginSelections;
      readonly promptTexts: string[];
      readonly dismissedInvocations?: CoreAgentSharingInvocationDismissal[];
    },
    signal?: AbortSignal,
  ): Promise<CoreAgentSharingPackageAnalysisSummary>;
  cancelPackageAnalysis(
    analysisId: string,
    signal?: AbortSignal,
  ): Promise<void>;
  commitPackage(
    input: {
      readonly analysisId: string;
      readonly selectedOptionalResourceIds?: string[];
    },
    signal?: AbortSignal,
  ): Promise<CoreAgentSharingPackageCommitValue>;
  installPackage(
    input: {
      readonly importToken: string;
      readonly ownerLocalId: string;
      readonly originExternalId: string;
      readonly packageRef: CoreAgentSharingPackageRef;
      readonly downloadJson: string;
    },
    signal?: AbortSignal,
  ): Promise<AgentSharingPackageInstallResult>;
  recordSharedInstallSubscription(
    input: {
      readonly remoteId: string;
      readonly contentHash: string;
      readonly localId: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
}

interface SafeParseable<T> {
  safeParse(
    value: unknown,
  ): { readonly success: true; readonly data: T } | { readonly success: false };
}

interface PendingHostRequest {
  readonly requestId: string;
  readonly subscriberId: string;
  readonly subscriberClientInstanceId: string;
  readonly resolve: (value: CoreAgentSharingHostResponsePayload) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

interface HostSubscriber {
  readonly id: string;
  readonly clientInstanceId: string;
  readonly emit: (item: CoreAgentSharingHostRequestsItem) => unknown;
  /** Subscribed with `pinnedPluginRefs` (revision 2, CAN-10044). */
  readonly readsPluginPins: boolean;
}

/**
 * CAN-10044 rule G1: `payload` as `subscriber` may read it. A host that did
 * not say it reads plugin pins never receives one, is never asked for
 * revisions and never asks the Cloud for pins, whatever the caller built.
 */
function payloadForSubscriber(
  payload: CoreAgentSharingHostRequestPayload,
  subscriber: HostSubscriber,
): CoreAgentSharingHostRequestPayload {
  if (subscriber.readsPluginPins) return payload;
  if (payload.action === 'plugins.resolveRefs') {
    return {
      action: payload.action,
      refs: payload.refs.map(unpinnedPluginRef),
      baseModel: payload.baseModel,
      installMissing: payload.installMissing,
      ...(payload.forImport !== undefined
        ? { forImport: payload.forImport }
        : {}),
    };
  }
  if (payload.action === 'cloud.http' && payload.headers !== undefined) {
    const headers = Object.fromEntries(
      Object.entries(payload.headers).filter(
        ([name]) =>
          name.toLowerCase() !==
          SHARED_AGENT_READER_VERSION_HEADER.toLowerCase(),
      ),
    );
    return {
      action: payload.action,
      method: payload.method,
      path: payload.path,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(payload.bodyJson !== undefined ? { bodyJson: payload.bodyJson } : {}),
      expect: payload.expect,
    };
  }
  return payload;
}

/** `ref` without its commit (CAN-10044). */
export function unpinnedPluginRef(
  ref: CoreAgentSharingPinnedPluginRef,
): CoreAgentSharingPluginRef {
  if (ref.type === 'plugin')
    return {
      type: 'plugin',
      marketplace: ref.marketplace,
      plugin_name: ref.plugin_name,
    };
  if (ref.type === 'claude_plugin')
    return {
      type: 'claude_plugin',
      marketplace: ref.marketplace,
      plugin_name: ref.plugin_name,
    };
  return ref;
}

export interface AgentSharingHostBridge {
  readonly port: AgentSharingHostPort;
  subscribe(
    clientInstanceId: string,
    emit: (item: CoreAgentSharingHostRequestsItem) => unknown,
    options?: { readonly readsPluginPins?: boolean },
  ): () => void;
  respond(
    callerClientInstanceId: string,
    requestId: string,
    response: CoreAgentSharingHostResponsePayload,
  ): CoreAgentSharingHostRequestRespondResult;
  hasSubscriber(): boolean;
  subscriberClientInstanceId(): string | null;
  dispose(): void;
}

export function createAgentSharingHostBridge(options?: {
  readonly fallbackHostPort?: AgentSharingHostPort;
  readonly timeoutMs?: number;
}): AgentSharingHostBridge {
  const timeoutMs =
    options?.timeoutMs ?? DEFAULT_AGENT_SHARING_HOST_REQUEST_TIMEOUT_MS;
  let activeSubscriber: HostSubscriber | null = null;
  const pending = new Map<string, PendingHostRequest>();

  function hostUnavailableError(message: string): CanopyOperationError {
    return new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.agentSharing.hostUnavailable',
      message,
      retry: { kind: 'same_request' },
    });
  }

  function rejectPendingForSubscriber(
    subscriberId: string,
    reason: string,
  ): void {
    for (const [requestId, entry] of Array.from(pending.entries())) {
      if (entry.subscriberId === subscriberId) {
        pending.delete(requestId);
        entry.cleanup();
        entry.reject(hostUnavailableError(reason));
      }
    }
  }

  function raise(
    payload: CoreAgentSharingHostRequestPayload,
    signal?: AbortSignal,
    deadlineMs?: number,
  ): Promise<CoreAgentSharingHostResponsePayload> {
    const subscriber = activeSubscriber;
    if (!subscriber) {
      return Promise.reject(
        hostUnavailableError(
          'No desktop host bridge is connected for Agent sharing.',
        ),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new CanopyOperationError({
          kind: 'cancelled',
          message: 'Agent sharing host request was cancelled.',
          retry: { kind: 'never' },
        }),
      );
    }
    const requestId = randomUUID();
    return new Promise<CoreAgentSharingHostResponsePayload>(
      (resolve, reject) => {
        const withdraw = (
          reason: 'cancelled' | 'timeout',
          error: Error,
        ): void => {
          const entry = pending.get(requestId);
          if (!entry) return;
          pending.delete(requestId);
          entry.cleanup();
          if (activeSubscriber?.id === subscriber.id) {
            try {
              subscriber.emit({
                requestId,
                withdrawn: true,
                reason,
              });
            } catch {
              // Ignore emit errors during withdrawal.
            }
          }
          reject(error);
        };

        const onAbort = (): void => {
          withdraw(
            'cancelled',
            new CanopyOperationError({
              kind: 'cancelled',
              message: 'Agent sharing host request was cancelled.',
              retry: { kind: 'never' },
            }),
          );
        };

        const timer = setTimeout(
          () => {
            withdraw(
              'timeout',
              new CanopyOperationError({
                kind: 'deadline_exceeded',
                message:
                  'Timed out waiting for desktop host Agent sharing step.',
                retry: { kind: 'same_request' },
              }),
            );
          },
          deadlineMs !== undefined
            ? Math.min(timeoutMs, deadlineMs)
            : PACKAGE_TRANSFER_ACTIONS.has(payload.action)
              ? Math.max(timeoutMs, AGENT_SHARING_PACKAGE_TRANSFER_TIMEOUT_MS)
              : timeoutMs,
        );
        timer.unref?.();

        signal?.addEventListener('abort', onAbort, { once: true });

        pending.set(requestId, {
          requestId,
          subscriberId: subscriber.id,
          subscriberClientInstanceId: subscriber.clientInstanceId,
          resolve,
          reject,
          cleanup: (): void => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
          },
        });

        const emitted = subscriber.emit({
          requestId,
          payload: payloadForSubscriber(payload, subscriber),
        });
        if (emitted === null) {
          const entry = pending.get(requestId);
          if (entry) {
            pending.delete(requestId);
            entry.cleanup();
            reject(
              hostUnavailableError(
                'Desktop host Agent sharing bridge closed before delivering the request.',
              ),
            );
          }
        }
      },
    );
  }

  async function callRaw(
    payload: CoreAgentSharingHostRequestPayload,
    signal?: AbortSignal,
    deadlineMs?: number,
  ): Promise<string | undefined> {
    const response = await raise(payload, signal, deadlineMs);
    if (!response.ok) {
      throw new AgentSharingHostError(response.error);
    }
    return response.valueJson;
  }

  function parseJsonValue<T>(
    raw: string | undefined,
    schema: SafeParseable<T>,
    label: string,
  ): T {
    if (raw === undefined) {
      throw new CanopyOperationError({
        kind: 'internal',
        message: `Agent sharing host omitted response for ${label}.`,
        retry: { kind: 'never' },
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new CanopyOperationError({
        kind: 'internal',
        message: `Agent sharing host returned malformed JSON for ${label}.`,
        retry: { kind: 'never' },
      });
    }
    const validated = schema.safeParse(parsed);
    if (!validated.success) {
      throw new CanopyOperationError({
        kind: 'internal',
        message: `Agent sharing host returned invalid shape for ${label}.`,
        retry: { kind: 'never' },
      });
    }
    return validated.data;
  }

  const streamPort: AgentSharingHostPort = {
    async assertCapability(capability, signal) {
      await callRaw({ action: 'cloud.assertCapability', capability }, signal);
    },
    async cloudHttpJson(input, signal) {
      const raw = await callRaw(
        {
          action: 'cloud.http',
          method: input.method,
          path: input.path,
          ...(input.headers ? { headers: { ...input.headers } } : {}),
          ...(input.bodyJson !== undefined ? { bodyJson: input.bodyJson } : {}),
          expect: 'json',
        },
        signal,
      );
      if (raw === undefined) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        return parsed;
      } catch {
        throw new CanopyOperationError({
          kind: 'internal',
          message: 'Agent sharing host returned malformed cloud JSON response.',
          retry: { kind: 'never' },
        });
      }
    },
    async cloudHttpNoContent(input, signal) {
      await callRaw(
        {
          action: 'cloud.http',
          method: input.method,
          path: input.path,
          ...(input.headers ? { headers: { ...input.headers } } : {}),
          ...(input.bodyJson !== undefined ? { bodyJson: input.bodyJson } : {}),
          expect: 'no-content',
        },
        signal,
      );
    },
    async listLanes(params, signal) {
      const raw = await callRaw(
        {
          action: 'context.listLanes',
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
          ...(params.query !== undefined ? { query: params.query } : {}),
          ...(params.createdBy !== undefined
            ? { createdBy: params.createdBy }
            : {}),
        },
        signal,
      );
      return parseJsonValue(
        raw,
        CoreAgentSharingListResultSchema,
        'context.listLanes',
      );
    },
    async getContextState(signal) {
      const raw = await callRaw({ action: 'context.getState' }, signal);
      return parseJsonValue(
        raw,
        CoreAgentSharingHostContextStateSchema,
        'context.getState',
      );
    },
    async assertContextSnapshot(snapshot, signal) {
      await callRaw({ action: 'context.assertSnapshot', snapshot }, signal);
    },
    async assertContextOwner(owner, signal) {
      await callRaw({ action: 'context.assertOwner', owner }, signal);
    },
    async assertStoredAgentContext(input, signal) {
      await callRaw(
        {
          action: 'context.assertStoredAgent',
          localId: input.localId,
          ...(input.remoteId !== undefined ? { remoteId: input.remoteId } : {}),
        },
        signal,
      );
    },
    async assertBaseModel(baseModel, signal) {
      await callRaw({ action: 'context.assertBaseModel', baseModel }, signal);
    },
    async assertShareDestination(input, signal) {
      const raw = await callRaw(
        {
          action: 'context.assertShareDestination',
          ...(input.shareScope !== undefined
            ? { shareScope: input.shareScope }
            : {}),
          ...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
          ...(input.organizationId !== undefined
            ? { organizationId: input.organizationId }
            : {}),
        },
        signal,
      );
      return parseJsonValue(
        raw,
        CoreAgentSharingHostNullableOwnerSchema,
        'context.assertShareDestination',
      ).owner;
    },
    async assertShareOrigin(input, signal) {
      await callRaw(
        {
          action: 'context.assertShareOrigin',
          localId: input.localId,
          destinationOwner: input.destinationOwner,
        },
        signal,
      );
    },
    async assertOwnerDestination(input, signal) {
      await callRaw(
        {
          action: 'context.assertOwnerDestination',
          sourceOwner: input.sourceOwner,
          destinationOwner: input.destinationOwner,
        },
        signal,
      );
    },
    async recordInstall(input, signal, options) {
      await callRaw(
        {
          action: 'context.recordInstall',
          detail: input.detail,
          localId: input.localId,
        },
        signal,
        options?.lockHeld ? RECORD_INSTALL_TIMEOUT_MS : undefined,
      );
    },
    async resolvePluginRefs(input, signal) {
      const raw = await callRaw(
        {
          action: 'plugins.resolveRefs',
          refs: input.refs,
          baseModel: input.baseModel,
          installMissing: input.installMissing,
          ...(input.forImport !== undefined
            ? { forImport: input.forImport }
            : {}),
          ...(input.pinRevisions === true ? { pinRevisions: true } : {}),
        },
        signal,
      );
      return parseJsonValue(
        raw,
        CoreAgentSharingHostResolveRefsResultSchema,
        'plugins.resolveRefs',
      );
    },
    async mapPortablePlugins(pluginSelections, signal) {
      const raw = await callRaw(
        {
          action: 'plugins.mapPortable',
          pluginSelections,
        },
        signal,
      );
      return parseJsonValue(
        raw,
        CoreAgentSharingHostMapPortableResultSchema,
        'plugins.mapPortable',
      );
    },
    async resolvePackageMcpRefs(packageSummary, signal) {
      const raw = await callRaw(
        {
          action: 'plugins.resolvePackageMcpRefs',
          packageSummary,
        },
        signal,
      );
      return parseJsonValue(
        raw,
        CoreAgentSharingHostPackageMcpRefsResultSchema,
        'plugins.resolvePackageMcpRefs',
      ).mcpServerRefs.map(({ serverId, configId }) => ({
        serverId,
        configId,
      }));
    },
    async analyzePackage(input, signal) {
      const raw = await callRaw(
        {
          action: 'package.analyze',
          rawContent: input.rawContent,
          scopeKey: input.scopeKey,
          selections: input.selections,
          promptTexts: input.promptTexts,
          ...(input.dismissedInvocations !== undefined
            ? { dismissedInvocations: input.dismissedInvocations }
            : {}),
        },
        signal,
      );
      return parseJsonValue(
        raw,
        CoreAgentSharingPackageAnalysisSummarySchema,
        'package.analyze',
      );
    },
    async cancelPackageAnalysis(analysisId, signal) {
      await callRaw({ action: 'package.cancel', analysisId }, signal);
    },
    async commitPackage(input, signal) {
      const raw = await callRaw(
        {
          action: 'package.commit',
          analysisId: input.analysisId,
          ...(input.selectedOptionalResourceIds !== undefined
            ? {
                selectedOptionalResourceIds: input.selectedOptionalResourceIds,
              }
            : {}),
        },
        signal,
      );
      return parseJsonValue(
        raw,
        CoreAgentSharingPackageCommitValueSchema,
        'package.commit',
      );
    },
    async installPackage(input, signal) {
      const raw = await callRaw(
        {
          action: 'package.install',
          importToken: input.importToken,
          ownerLocalId: input.ownerLocalId,
          originExternalId: input.originExternalId,
          packageRef: input.packageRef,
          downloadJson: input.downloadJson,
        },
        signal,
      );
      return parseJsonValue(
        raw,
        CoreAgentSharingHostPackageInstallResultSchema,
        'package.install',
      );
    },
    async recordSharedInstallSubscription(input, signal) {
      await callRaw(
        {
          action: 'subscriptions.recordSharedInstall',
          remoteId: input.remoteId,
          contentHash: input.contentHash,
          localId: input.localId,
        },
        signal,
      );
    },
  };

  const resolvePort = (): AgentSharingHostPort =>
    activeSubscriber ? streamPort : (options?.fallbackHostPort ?? streamPort);

  const port: AgentSharingHostPort = {
    assertCapability: (capability, signal) =>
      resolvePort().assertCapability(capability, signal),
    cloudHttpJson: (input, signal) =>
      resolvePort().cloudHttpJson(input, signal),
    cloudHttpNoContent: (input, signal) =>
      resolvePort().cloudHttpNoContent(input, signal),
    listLanes: (params, signal) => resolvePort().listLanes(params, signal),
    getContextState: (signal) => resolvePort().getContextState(signal),
    assertContextSnapshot: (snapshot, signal) =>
      resolvePort().assertContextSnapshot(snapshot, signal),
    assertContextOwner: (owner, signal) =>
      resolvePort().assertContextOwner(owner, signal),
    assertStoredAgentContext: (input, signal) =>
      resolvePort().assertStoredAgentContext(input, signal),
    assertBaseModel: (baseModel, signal) =>
      resolvePort().assertBaseModel(baseModel, signal),
    assertShareDestination: (input, signal) =>
      resolvePort().assertShareDestination(input, signal),
    assertShareOrigin: (input, signal) =>
      resolvePort().assertShareOrigin(input, signal),
    assertOwnerDestination: (input, signal) =>
      resolvePort().assertOwnerDestination(input, signal),
    recordInstall: (input, signal, options) =>
      resolvePort().recordInstall(input, signal, options),
    resolvePluginRefs: (input, signal) =>
      resolvePort().resolvePluginRefs(input, signal),
    mapPortablePlugins: (selections, signal) =>
      resolvePort().mapPortablePlugins(selections, signal),
    resolvePackageMcpRefs: (summary, signal) =>
      resolvePort().resolvePackageMcpRefs(summary, signal),
    analyzePackage: (input, signal) =>
      resolvePort().analyzePackage(input, signal),
    cancelPackageAnalysis: (analysisId, signal) =>
      resolvePort().cancelPackageAnalysis(analysisId, signal),
    commitPackage: (input, signal) =>
      resolvePort().commitPackage(input, signal),
    installPackage: (input, signal) =>
      resolvePort().installPackage(input, signal),
    recordSharedInstallSubscription: (input, signal) =>
      resolvePort().recordSharedInstallSubscription(input, signal),
  };

  return {
    port,
    subscribe(clientInstanceId, emit, options) {
      const previous = activeSubscriber;
      const subscriber: HostSubscriber = {
        id: randomUUID(),
        clientInstanceId,
        emit,
        readsPluginPins: options?.readsPluginPins === true,
      };
      activeSubscriber = subscriber;
      if (previous) {
        rejectPendingForSubscriber(
          previous.id,
          'Desktop host Agent sharing bridge was replaced by a newer subscriber.',
        );
      }
      return (): void => {
        if (activeSubscriber?.id === subscriber.id) {
          activeSubscriber = null;
        }
        rejectPendingForSubscriber(
          subscriber.id,
          'Desktop host Agent sharing bridge disconnected.',
        );
      };
    },
    respond(callerClientInstanceId, requestId, response) {
      const entry = pending.get(requestId);
      if (!entry) {
        return { requestId, outcome: 'already_settled' };
      }
      if (entry.subscriberClientInstanceId !== callerClientInstanceId) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          code: 'core.agentSharing.unauthorized',
          message:
            'Only the host subscriber that received this request may settle it.',
          retry: { kind: 'never' },
        });
      }
      pending.delete(requestId);
      entry.cleanup();
      entry.resolve(response);
      return { requestId, outcome: 'applied' };
    },
    hasSubscriber() {
      return activeSubscriber !== null;
    },
    subscriberClientInstanceId() {
      return activeSubscriber?.clientInstanceId ?? null;
    },
    dispose() {
      activeSubscriber = null;
      for (const [requestId, entry] of Array.from(pending.entries())) {
        pending.delete(requestId);
        entry.cleanup();
        entry.reject(
          hostUnavailableError('Agent sharing daemon service is stopping.'),
        );
      }
    },
  };
}
