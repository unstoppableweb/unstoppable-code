import { randomUUID } from 'node:crypto';
import { recentUserMessageTexts } from '@canopy/core-runtime/node/chat/recent-user-messages';
import {
  hasCloudAccountCredential,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type {
  LocalMemoryPolicy,
  LocalMemoryScopeRequest,
} from '@canopy/core-runtime/node/memory';
import {
  buildMemoryQuery,
  getMemoryQueryBranchName,
  isTrivialMemoryInput,
  joinHiddenBlocks,
  MEMORY_QUERY_MAX_CHARS,
  shouldFetchMemory,
} from '@canopy/core-runtime/node/memory/org-recall-query';
import {
  createOrgMemorySearchClient,
  noteOrgMemoryAnswerTime,
  remainingMemoryBudgetMs,
  type OrgMemoryDeliveryAckDetails,
  type OrgMemoryFetchAttempt,
  type OrgMemoryFetchResult,
} from '@canopy/core-runtime/node/memory/org-recall-search';
import { runWithMemoryDataDir } from '@canopy/memory-store/bot-memory-paths';
import {
  isAllowedMemoryFileKey,
  readMemoryIndex,
  readRecentInboxNoteEntries,
} from '@canopy/memory-store/store';
import {
  prepareTurnMemoryRecall,
  type TurnRecallStore,
} from '@canopy/memory-store/turn-recall';
import { recordUsageSoon } from '@canopy/memory-store/usage';
import type { UsageInitiationSource } from '@canopy/protocol/observability';
import {
  MEMORY_DELIVERY_CLIENT_CHAT_ID_MAX_CHARS,
  type MemoryDeliveredResponse,
  type MemorySearchResponse,
  READ_MEMORY_FILE_KEY_PATTERN,
} from '@canopy/protocol/memory';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import { normalizeOrganizationExternalId } from '@canopy/protocol/canopy-server/account-snapshot';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  resolveShareRunWorkOwnerFromDataRoot,
  type PersonalOrgLinkResolver,
} from './telemetry-sync/data-root-readers';
import { scopeDirFor } from './memory';
import type { DaemonMemoryToolsReplicas } from './memory-sync';
import { isOrgMemoryAllowedForRecord } from './org-memory-feedback';

const CLOUD_OPERATION = 'core.chat.turn.launch';

type MemoryPreferences = Pick<
  PreferencesData,
  'localMemoryEnabled' | 'orgMemoryInjectionEnabled'
>;

type RecentMessages = Parameters<typeof recentUserMessageTexts>[0];

export interface DaemonTurnMemoryPorts {
  readonly dataRoot: string;
  readonly personalOrgLink?: PersonalOrgLinkResolver;
  readonly readPreferences: () => Promise<MemoryPreferences>;
  readonly memoryPolicy: (location: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<LocalMemoryPolicy>;
  readonly replicas?: Pick<DaemonMemoryToolsReplicas, 'resolveScope'>;
  readonly cloud?: {
    readonly account: DaemonCloudAccountServices;
    readonly endpoint: Pick<DaemonCloudEndpoint, 'apiNamespace'>;
  };
  readonly readQueryContext: (
    scope: WorkerAgentTurnScope,
    selectedRepoId?: string,
  ) => Promise<{
    readonly messages: RecentMessages;
    readonly description: string | null;
    readonly worktreeName?: string;
    readonly branchName?: string;
    readonly repoLabel?: string;
  }>;
  readonly onError: (error: unknown, context: string) => void;
  readonly now?: () => number;
}

export interface DaemonTurnMemoryRequest {
  readonly scope: WorkerAgentTurnScope;
  readonly executionContext?: string;
  readonly messageId: string;
  readonly userText: string;
  readonly initiationSource: UsageInitiationSource;
  readonly hiddenContextKind?: string;
  readonly startedAtMs: number;
  readonly selectedRepoId?: string;
}

export interface DaemonTurnMemory {
  readonly block: string | undefined;
  readonly used:
    | Pick<
        OrgMemoryFetchResult,
        'organizationExternalId' | 'searchId' | 'facts'
      >
    | undefined;
  settle(outcome: 'delivered' | 'send_failed' | 'turn_aborted'): void;
}

const NO_ORGANIZATION: OrgMemoryFetchAttempt = {
  result: null,
  factCount: 0,
  responseReceived: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function searchResponse(body: object): MemorySearchResponse {
  const read = (key: string): unknown => Reflect.get(body, key);
  const [searchId, renderedBlock, facts] = [
    read('searchId'),
    read('renderedBlock'),
    read('facts'),
  ];
  return {
    ...(typeof searchId === 'string' && { searchId }),
    renderedBlock: typeof renderedBlock === 'string' ? renderedBlock : null,
    facts: (Array.isArray(facts) ? facts : []).flatMap((fact: unknown) => {
      if (!isRecord(fact) || typeof fact.factText !== 'string') return [];
      const { factId, factText, validAt, sourceTurnIds } = fact;
      return [
        {
          ...(typeof factId === 'string' && { factId }),
          factText,
          validAt: typeof validAt === 'string' ? validAt : null,
          sourceTurnIds: (Array.isArray(sourceTurnIds)
            ? sourceTurnIds
            : []
          ).filter((id: unknown): id is string => typeof id === 'string'),
        },
      ];
    }),
  };
}

function within<T>(work: Promise<T | null>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    void work
      .catch((): null => null)
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      });
  });
}

export function createDaemonTurnMemory(ports: DaemonTurnMemoryPorts): {
  prepare(request: DaemonTurnMemoryRequest): Promise<DaemonTurnMemory>;
} {
  const now = ports.now ?? Date.now;
  const { cloud } = ports;

  const allowedAccount = async (
    organizationExternalId: string,
  ): Promise<
    { readonly accountId: string; readonly generation: number } | undefined
  > => {
    const read = await cloud?.account.authority.read();
    if (
      !read ||
      read.kind !== 'ok' ||
      read.sessionExpired ||
      read.credentialRefused ||
      !hasCloudAccountCredential(read.record) ||
      !read.record.accountId ||
      !isOrgMemoryAllowedForRecord(read.record, organizationExternalId)
    )
      return undefined;
    return {
      accountId: read.record.accountId,
      generation: read.credentialGeneration,
    };
  };

  const post = async (
    endpoint: 'search' | 'delivered',
    body: { readonly organizationExternalId: string },
    timeoutMs: number,
  ): Promise<object> => {
    const account = await allowedAccount(body.organizationExternalId);
    if (!cloud || !account)
      throw new Error('Organization memory is not available.');
    const reply = await cloud.account.requests.request({
      audience: { operation: CLOUD_OPERATION, key: randomUUID() },
      method: 'POST',
      path: `/api/v1/${cloud.endpoint.apiNamespace}/memory/${endpoint}`,
      body,
      timeoutMs,
      expectedAccountId: account.accountId,
      expectedCredentialGeneration: account.generation,
    });
    if (
      reply.kind !== 'response' ||
      reply.status < 200 ||
      reply.status > 299 ||
      typeof reply.body !== 'object' ||
      reply.body === null
    )
      throw new Error("The organization's memory could not be reached.");
    return reply.body;
  };

  const client = createOrgMemorySearchClient({
    isAllowed: async (organization) =>
      (await allowedAccount(organization)) !== undefined,
    postSearch: async (body, timeoutMs): Promise<MemorySearchResponse> =>
      searchResponse(await post('search', body, timeoutMs)),
    postDelivered: async (
      body,
      timeoutMs,
    ): Promise<MemoryDeliveredResponse> => {
      const reply = await post('delivered', body, timeoutMs);
      return { recorded: Reflect.get(reply, 'recorded') === true };
    },
    later: (work, delayMs) => {
      setTimeout(work, delayMs).unref?.();
    },
    onFailure: (error) => ports.onError(error, 'chat-turn-memory:cloud'),
  });

  const searchOrganization = async (
    request: DaemonTurnMemoryRequest,
    policy: LocalMemoryPolicy,
  ): Promise<OrgMemoryFetchAttempt> => {
    if (policy.kind !== 'scoped' || policy.privateMemory)
      return NO_ORGANIZATION;
    let owner = policy.owner?.organizationId;
    if (owner === undefined) {
      const { executionContext, scope } = request;
      if (
        !executionContext ||
        !ports.personalOrgLink ||
        policy.workspaceId !== scope.workspaceId
      )
        return NO_ORGANIZATION;
      const saved = parseWorkspaceContext(executionContext);
      if (saved?.kind !== 'organization') return NO_ORGANIZATION;
      const verified = await resolveShareRunWorkOwnerFromDataRoot(
        ports.dataRoot,
        { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
        {
          selectedOrganizationId: saved.organizationId,
          resolvePersonalOrgLink: ports.personalOrgLink,
        },
      );
      if (
        verified.kind !== 'organization' ||
        verified.organizationId !== saved.organizationId
      )
        return NO_ORGANIZATION;
      owner = verified.organizationId;
    }
    const organization = normalizeOrganizationExternalId(owner);
    if (organization === null || !(await allowedAccount(organization)))
      return NO_ORGANIZATION;
    const context = await ports
      .readQueryContext(request.scope, request.selectedRepoId)
      .catch((error: unknown) => {
        ports.onError(error, 'chat-turn-memory:context');
        return undefined;
      });
    const query = buildMemoryQuery(
      request.userText,
      context?.worktreeName === undefined
        ? undefined
        : getMemoryQueryBranchName(context.worktreeName, context.branchName),
      context?.repoLabel,
      {
        recentUserMessages: recentUserMessageTexts(
          context?.messages ?? [],
          request.messageId,
        ),
        summaryDescription: context?.description ?? null,
      },
    );
    return client.search(
      organization,
      query,
      false,
      request.userText.trim().slice(0, MEMORY_QUERY_MAX_CHARS),
    );
  };

  const dir = (scope: LocalMemoryScopeRequest): string =>
    ports.replicas?.resolveScope(scope)?.dir ??
    scopeDirFor(ports.dataRoot, scope);
  const store: TurnRecallStore = {
    dir,
    readIndex: (scope) => readMemoryIndex(dir(scope)),
    readRecentNotes: (scope, budget) =>
      readRecentInboxNoteEntries(dir(scope), budget),
    recordUsageSoon: (scope, fileKeys, deferredKeys) =>
      recordUsageSoon(dir(scope), fileKeys, deferredKeys),
  };
  const recallLocal = async (
    policy: LocalMemoryPolicy,
  ): Promise<string | undefined> => {
    if (policy.kind === 'blocked' || policy.kind === 'bot') return undefined;
    const prepared = await runWithMemoryDataDir(ports.dataRoot, () =>
      prepareTurnMemoryRecall({
        store,
        workspace: policy.kind === 'scoped' ? policy : null,
        isReadableFileKey: (fileKey) =>
          READ_MEMORY_FILE_KEY_PATTERN.test(fileKey) &&
          isAllowedMemoryFileKey(fileKey),
      }),
    );
    return prepared?.renderedBlock;
  };

  return {
    async prepare(request) {
      const optional = <T>(
        read: () => Promise<T>,
        context: string,
      ): Promise<T | undefined> =>
        Promise.resolve()
          .then(read)
          .catch((error: unknown): undefined => {
            ports.onError(error, `chat-turn-memory:${context}`);
            return undefined;
          });
      const { scope, userText } = request;
      const preferences = isTrivialMemoryInput(userText)
        ? undefined
        : await optional(ports.readPreferences, 'preferences');
      const wantsLocal = preferences?.localMemoryEnabled === true;
      const wantsOrganization =
        cloud !== undefined &&
        shouldFetchMemory({
          userText,
          memoryInjectionEnabled:
            preferences?.orgMemoryInjectionEnabled === true,
          capabilityPresent: true,
          initiationSource: request.initiationSource,
          ...(request.hiddenContextKind !== undefined && {
            hiddenContextKind: request.hiddenContextKind,
          }),
        });
      const policy =
        wantsLocal || wantsOrganization
          ? await optional(
              () =>
                ports.memoryPolicy({
                  projectId: scope.workspaceId,
                  worktreeId: scope.worktreeId,
                }),
              'policy',
            )
          : undefined;
      if (!policy)
        return { block: undefined, used: undefined, settle: () => undefined };

      const searching = wantsOrganization
        ? searchOrganization(request, policy).then((attempt) => ({ attempt }))
        : Promise.resolve(null);
      noteOrgMemoryAnswerTime(searching, request.startedAtMs);
      const [found, local] = await Promise.all([
        within(searching, remainingMemoryBudgetMs(request.startedAtMs, now())),
        wantsLocal ? optional(() => recallLocal(policy), 'local') : undefined,
      ]);
      const organization = found?.attempt.result ?? null;

      let settled = false;
      const acknowledge = (
        result: OrgMemoryFetchResult,
        outcome: Pick<OrgMemoryDeliveryAckDetails, 'outcome' | 'dropReason'>,
      ): void => {
        if (settled || result.searchId === undefined) return;
        settled = true;
        void client.acknowledge(
          result.organizationExternalId,
          result.searchId,
          {
            ...outcome,
            clientElapsedMs: now() - request.startedAtMs,
            clientChatId: scope.chatId.slice(
              0,
              MEMORY_DELIVERY_CLIENT_CHAT_ID_MAX_CHARS,
            ),
          },
        );
      };
      if (wantsOrganization && !found)
        void searching.then(
          (late) => {
            const result = late?.attempt.result;
            if (result && result.facts.length > 0)
              acknowledge(result, {
                outcome: 'dropped',
                dropReason: 'race_timeout',
              });
          },
          () => undefined,
        );
      return {
        block: joinHiddenBlocks(organization?.renderedBlock, local),
        used: organization
          ? {
              organizationExternalId: organization.organizationExternalId,
              ...(organization.searchId !== undefined && {
                searchId: organization.searchId,
              }),
              facts: organization.facts,
            }
          : undefined,
        settle: (outcome) => {
          if (!organization) return;
          if (outcome === 'delivered')
            acknowledge(organization, { outcome: 'delivered' });
          else if (organization.facts.length > 0)
            acknowledge(organization, {
              outcome: 'dropped',
              dropReason: outcome,
            });
        },
      };
    },
  };
}
