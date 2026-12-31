import { isValidSharedAgentModelId } from '@canopy/protocol/agents';
import type {
  CoreAgentCheckedContext,
  CoreAgentDefinitionsAccessDenial,
  CoreAgentDefinitionsAccessGetParams,
  CoreAgentDefinitionsAccessGetResult,
  CoreAgentDefinitionsAccessListResult,
  CoreAgentSharingDetail,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  ResourceContextRefusal,
  type DaemonResourceContextGuard,
  type ResourceContextBasis,
  type StoredAgentReference,
} from '../../workspace/resource-context-guard';
import { untilAborted } from '../../mcp-oauth/abort';
import type { AgentDefinitionsStore } from '../definitions/store';
import {
  AgentSharingHostError,
  toAgentSharingOperationError,
} from './share-errors';

export interface StoredAgentAccessOptions {
  readonly store: Pick<AgentDefinitionsStore, 'list' | 'get'>;
  readonly guard: Pick<
    DaemonResourceContextGuard,
    'begin' | 'assertUnmoved' | 'assertStoredAgent'
  >;
  readonly readShared: (
    remoteId: string,
    signal?: AbortSignal,
  ) => Promise<CoreAgentSharingDetail>;
  readonly recordInstall: (
    input: {
      readonly detail: CoreAgentSharingDetail;
      readonly localId: string;
      readonly checkedFor: CoreAgentCheckedContext;
    },
    signal?: AbortSignal,
  ) => Promise<void>;
}

export interface StoredAgentAccess {
  list(
    signal?: AbortSignal,
    checkLimit?: AbortSignal,
  ): Promise<CoreAgentDefinitionsAccessListResult>;
  get(
    params: CoreAgentDefinitionsAccessGetParams,
    signal?: AbortSignal,
  ): Promise<CoreAgentDefinitionsAccessGetResult>;
  assert(agent: StoredAgentReference, signal?: AbortSignal): Promise<void>;
}

type StoredAgentCheck =
  | { readonly access: 'allowed'; readonly remoteId: string | null }
  | {
      readonly access: 'denied';
      readonly denial: CoreAgentDefinitionsAccessDenial;
      readonly error: unknown;
    }
  | { readonly access: 'unchecked'; readonly error: unknown };

function checkedFor(basis: ResourceContextBasis): CoreAgentCheckedContext {
  return {
    accountId: basis.accountId,
    context: basis.snapshot.context,
    revision: basis.snapshot.revision,
  };
}

function isCloudDenial(error: unknown, signedOut: boolean): boolean {
  const { kind, code } = toAgentSharingOperationError(error).payload;
  if (kind === 'not_found') return code === 'core.agentSharing.notFound';
  if (code !== 'core.agentSharing.unauthorized') return false;
  return (
    kind === 'permission_denied' || (kind === 'unauthenticated' && signedOut)
  );
}

function guardError(error: unknown): Error {
  if (error instanceof ResourceContextRefusal)
    return new CanopyOperationError(
      {
        kind: error.verdict ? 'failed_precondition' : 'unavailable',
        code: 'core.agentSharing.unavailable',
        message:
          error.reason === 'receipt-unreadable'
            ? 'The Agent install receipts could not be read.'
            : `Agent unavailable (${error.reason})`,
        retry: { kind: error.verdict ? 'never' : 'same_request' },
      },
      error,
    );
  if (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'capability_unavailable' &&
    error.payload.code === undefined
  )
    return new CanopyOperationError(
      {
        kind: 'unavailable',
        code: 'core.agentSharing.unavailable',
        message: error.payload.message,
        retry: { kind: 'same_request' },
      },
      error,
    );
  return error instanceof Error ? error : new Error(String(error));
}

export function createStoredAgentAccess(
  options: StoredAgentAccessOptions,
): StoredAgentAccess {
  const { store, guard } = options;

  async function begin(): Promise<ResourceContextBasis> {
    try {
      return await guard.begin();
    } catch (error) {
      throw guardError(error);
    }
  }

  async function assertUnmoved(basis: ResourceContextBasis): Promise<void> {
    try {
      await guard.assertUnmoved(basis);
    } catch (error) {
      throw guardError(error);
    }
  }

  async function check(
    agent: StoredAgentReference,
    basis: ResourceContextBasis,
    recordMissingReceipt: boolean,
    signal?: AbortSignal,
  ): Promise<StoredAgentCheck> {
    const asked: { remoteId: string | null } = { remoteId: null };
    try {
      const remoteId = await guard.assertStoredAgent(
        agent,
        {
          readRemote: (id) => {
            asked.remoteId = id;
            return options.readShared(id, signal);
          },
          ...(recordMissingReceipt
            ? {
                recordMissingReceipt: (
                  detail: CoreAgentSharingDetail,
                  localId: string,
                  context: CoreAgentCheckedContext,
                ): Promise<void> =>
                  options.recordInstall(
                    { detail, localId, checkedFor: context },
                    signal,
                  ),
              }
            : {}),
        },
        basis,
        signal,
      );
      return { access: 'allowed', remoteId };
    } catch (error) {
      const policy = error instanceof ResourceContextRefusal;
      const denied = policy
        ? error.verdict
        : isCloudDenial(error, basis.accountId === null);
      if (!denied) return { access: 'unchecked', error };
      return {
        access: 'denied',
        denial: {
          access: 'denied',
          remoteId:
            policy && agent.projectId !== undefined ? null : asked.remoteId,
          reason: policy ? error.reason : null,
        },
        error,
      };
    }
  }

  return {
    async list(signal, checkLimit) {
      const basis = await begin();
      const checkSignal =
        signal && checkLimit
          ? AbortSignal.any([signal, checkLimit])
          : (checkLimit ?? signal);
      const rows = await store.list({
        resourceContextEnabled: basis.enforced,
      });
      const checked = await Promise.all(
        rows.map(async (agent) => {
          const remoteId = agent.importedFromRemoteId ?? agent.remoteId;
          const checking = check(
            { localId: agent.id, ...(remoteId ? { remoteId } : {}) },
            basis,
            true,
            checkSignal,
          );
          return {
            agent,
            check: await (checkLimit
              ? untilAborted(checking, checkLimit).catch(
                  (error: unknown): StoredAgentCheck => ({
                    access: 'unchecked',
                    error,
                  }),
                )
              : checking),
          };
        }),
      );
      signal?.throwIfAborted();
      await assertUnmoved(basis);
      const result: CoreAgentDefinitionsAccessListResult = {
        checkedFor: checkedFor(basis),
        allowed: [],
        denied: [],
        unchecked: [],
      };
      for (const { agent, check: outcome } of checked) {
        if (outcome.access === 'allowed')
          result.allowed.push({ agent, remoteId: outcome.remoteId });
        else if (outcome.access === 'denied')
          result.denied.push({
            agentId: agent.id,
            remoteId: outcome.denial.remoteId,
            reason: outcome.denial.reason,
          });
        else result.unchecked.push(agent.id);
      }
      return result;
    },

    async get({ id, projectId, recordMissingReceipt }, signal) {
      const basis = await begin();
      const agent = isValidSharedAgentModelId(id)
        ? await store.get(id, { resourceContextEnabled: basis.enforced })
        : null;
      const remoteId = agent?.importedFromRemoteId ?? agent?.remoteId;
      const outcome = await check(
        {
          localId: id,
          ...(remoteId ? { remoteId } : {}),
          ...(projectId !== undefined ? { projectId } : {}),
        },
        basis,
        recordMissingReceipt !== false,
        signal,
      );
      signal?.throwIfAborted();
      await assertUnmoved(basis);
      if (outcome.access === 'allowed')
        return { checkedFor: checkedFor(basis), agent };
      const refused = toAgentSharingOperationError(guardError(outcome.error));
      if (outcome.access === 'unchecked') throw refused;
      throw new CanopyOperationError(
        { ...refused.payload, details: { ...outcome.denial } },
        outcome.error,
      );
    },

    async assert(agent, signal) {
      const basis = await begin();
      const outcome = await check(agent, basis, true, signal);
      signal?.throwIfAborted();
      await assertUnmoved(basis);
      if (outcome.access === 'allowed') return;
      throw outcome.error instanceof AgentSharingHostError
        ? outcome.error
        : guardError(outcome.error);
    },
  };
}
