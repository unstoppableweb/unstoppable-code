import { assertShareScopeTarget } from './share-scope-target';
import type {
  ShareRunRequest,
  ShareRunResponse,
} from '@canopy/desktop-shared/types';
import type { AgentAuditEntry } from '@canopy/execution-engine/types/observability';
import {
  MAX_SHARED_RUN_TITLE_LENGTH,
  type RunShareScope,
  type SharedRunCreateRequest,
} from '@canopy/protocol/runs';
import { redactSecrets } from '@canopy/execution-engine/lib/redaction';
import { getObservabilityService } from '../observability';
import { getTelemetrySyncService } from '../services/telemetry-sync-service';
import { readDiff } from '../services/diff-service';
import { createSharedRun } from '../runs/canopy-server-client';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { sharedRunIdempotencyKey } from '@canopy/core-runtime/node/publication/run-comment-keys';
import {
  commentAccountId,
  watchPublicationComments,
} from './daemon-publication-comment-route';
import { rollupFromEntries } from './shared-run-rollup';
import { readWorktreeSummary } from './worktree-summary-persistence';
import { listTrackedPlans } from './plan-persistence';
import {
  loadStoredTelemetryEnforcementByOrganization,
  recordTelemetryEnforcementReadFailure,
  type StoredTelemetryEnforcementByOrganization,
} from './telemetry-enforcement-state';
import { enforcementForOrganization } from '@canopy/desktop-shared/lib/telemetry-enforcement';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import { resolveWorkOwnerOrganization } from './work-owner';
import { getWorkspaceContextService } from './workspace-context-service';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { resolveLapsedOrganizationNames } from './org-billing-state';
import { getCanopyCloudCredentials } from './canopy-cloud-account-store';

const SHARE_BLOCKING_SCOPES = ['transcripts', 'metadata'] as const;

async function resolveShareOrgPolicyBlock(
  projectId: string,
  worktreeId: string,
  selectedContext: WorkspaceContext | null,
  targetOrganizationId: string | null,
): Promise<{
  blocked: boolean;
  organizationNames: string[];
  kind: 'policy' | 'billing' | null;
}> {
  try {
    const owner = await resolveWorkOwnerOrganization(
      { projectId, worktreeId },
      () => Promise.resolve(selectedContext),
    );
    if (owner.kind === 'unknown') {
      return { blocked: true, organizationNames: [], kind: 'policy' };
    }
    const governingOrg =
      owner.kind === 'organization' ? owner.organizationId : null;
    const byOrg: StoredTelemetryEnforcementByOrganization =
      governingOrg === null
        ? new Map<string, never>()
        : await loadStoredTelemetryEnforcementByOrganization();
    const enforcement = enforcementForOrganization(byOrg, governingOrg);
    const normalizedGoverningOrg = governingOrg
      ? normalizeUuid(governingOrg)
      : null;
    const organizationName = normalizedGoverningOrg
      ? byOrg.get(normalizedGoverningOrg)?.organizationName
      : undefined;
    for (const scope of SHARE_BLOCKING_SCOPES) {
      if (enforcement.prohibited[scope]) {
        return {
          blocked: true,
          organizationNames: organizationName ? [organizationName] : [],
          kind: 'policy',
        };
      }
    }
  } catch (error) {
    recordTelemetryEnforcementReadFailure('share-eligibility', error);
    return { blocked: true, organizationNames: [], kind: 'policy' };
  }
  if (targetOrganizationId) {
    const lapsed = await resolveLapsedOrganizationNames([targetOrganizationId]);
    if (lapsed.length > 0) {
      return { blocked: true, organizationNames: lapsed, kind: 'billing' };
    }
  }
  return { blocked: false, organizationNames: [], kind: null };
}

async function resolveShareTargetOrganizationId(
  request: ShareRunRequest,
  shareScope: RunShareScope,
): Promise<string | null> {
  if (shareScope === 'organization') {
    return request.organizationId ?? null;
  }
  if (shareScope !== 'team' || !request.teamId) {
    return null;
  }
  try {
    const credentials = await getCanopyCloudCredentials();
    const team = (credentials.teams ?? []).find(
      (candidate) => candidate.id === request.teamId,
    );
    return team?.organization.id ?? null;
  } catch {
    return null;
  }
}

const WATCH_RETRY_MS = 60_000;
const WATCH_ATTEMPTS = 10;

const SHARE_STOPPED = 'Sharing was stopped.';

interface ShareStop {
  readonly accountId: string | undefined;
  readonly finish: () => Promise<unknown>;
}

interface RunningShare {
  readonly makesPage: boolean;
  readonly stops: Set<Promise<ShareStop | undefined>>;
  uploadedBy?: string;
}

interface ChatWork {
  readonly shares: Set<RunningShare>;
  pending: number;
  last: Promise<unknown>;
}

const chatWork = new Map<string, ChatWork>();
const latestPublished = new Map<string, object>();

type SharedChat = Pick<ShareRunRequest, 'projectId' | 'worktreeId' | 'chatId'>;

function sharedChatKey(chat: SharedChat): string {
  return `${chat.projectId}\n${chat.worktreeId}\n${chat.chatId}`;
}

function accountChatKey(chat: SharedChat, accountId: string): string {
  return `${sharedChatKey(chat)}\n${accountId}`;
}

function workOf(chat: SharedChat): ChatWork {
  const key = sharedChatKey(chat);
  const work = chatWork.get(key) ?? {
    shares: new Set(),
    pending: 0,
    last: Promise.resolve(),
  };
  chatWork.set(key, work);
  return work;
}

function afterEarlierWork<T, R>(
  chat: SharedChat,
  ready: Promise<T>,
  run: (value: T) => Promise<R>,
): Promise<R> {
  const work = workOf(chat);
  const earlier = work.last;
  const result = Promise.all([ready, earlier]).then(([value]) => run(value));
  work.pending += 1;
  work.last = Promise.allSettled([result, earlier]).then(() => {
    work.pending -= 1;
    if (work.pending === 0) chatWork.delete(sharedChatKey(chat));
  });
  return result;
}

async function signedInAccountId(): Promise<string> {
  const accountId = await commentAccountId();
  if (accountId !== undefined) return accountId;
  throw new CanopyCloudClientError(
    'missing-api-key',
    'Sign in to your cloud account to share this run.',
  );
}

async function stopsBy(
  accountId: string,
  { stops }: RunningShare,
): Promise<ShareStop[]> {
  const sent = await Promise.all(stops);
  return sent.flatMap((stop) => (stop?.accountId === accountId ? [stop] : []));
}

async function rejectIfStopped(
  share: RunningShare,
  sharerAccountId: string,
): Promise<void> {
  if ((await stopsBy(sharerAccountId, share)).length > 0)
    throw new Error(SHARE_STOPPED);
}

async function finishStops(
  share: RunningShare,
  sharerAccountId: string,
): Promise<boolean> {
  const stops = await stopsBy(sharerAccountId, share);
  if (stops.length === 0) return false;
  if (!share.makesPage) return true;
  const finished = await Promise.allSettled(
    stops.map(({ finish }) => finish()),
  );
  return finished.some(({ status }) => status === 'fulfilled');
}

export function shareRun(request: ShareRunRequest): Promise<ShareRunResponse> {
  const share: RunningShare = {
    makesPage: request.preserveExistingOwner !== true,
    stops: new Set(),
  };
  const { shares } = workOf(request);
  shares.add(share);
  return afterEarlierWork(request, signedInAccountId(), async (accountId) => {
    await rejectIfStopped(share, accountId);
    const response = await publishRun(request, share, accountId);
    if (await finishStops(share, accountId)) throw new Error(SHARE_STOPPED);
    return response;
  }).finally(() => shares.delete(share));
}

export function stopSharing(
  chat: SharedChat,
  unshare: (accountId: string | undefined) => Promise<{ unshared: boolean }>,
): Promise<{ unshared: boolean }> {
  const running = [...workOf(chat).shares];
  const take = async (accountId: string | undefined): Promise<boolean> => {
    const { unshared } = await unshare(accountId);
    if (accountId) latestPublished.delete(accountChatKey(chat, accountId));
    return unshared;
  };
  const first = commentAccountId().then(async (accountId) => ({
    accountId,
    unshared: await take(accountId),
  }));
  let startRepeat: () => void = () => undefined;
  const repeated = new Promise<void>((resolve) => {
    startRepeat = resolve;
  }).then(async () => {
    const { accountId, unshared } = await first;
    return { unshared: (await take(accountId)) || unshared };
  });
  const afterShares = afterEarlierWork(
    chat,
    first,
    async ({ accountId, unshared }) => {
      const pageMayExist = running.some(
        ({ makesPage, uploadedBy }) => makesPage && uploadedBy === accountId,
      );
      if (!pageMayExist) return { unshared };
      startRepeat();
      return repeated;
    },
  );
  const stopped = running.some(({ makesPage }) => makesPage)
    ? Promise.race([repeated, afterShares])
    : first.then(({ unshared }) => ({ unshared }));
  void Promise.allSettled([afterShares]);
  const finish = (): Promise<unknown> => {
    startRepeat();
    return stopped;
  };
  const stop = first.then(
    ({ accountId }) => ({ accountId, finish }),
    () => undefined,
  );
  for (const { stops } of running) stops.add(stop);
  return stopped;
}

async function publishRun(
  request: ShareRunRequest,
  share: RunningShare,
  sharerAccountId: string,
): Promise<ShareRunResponse> {
  const { projectId, worktreeId, chatId } = request;
  const selectedContext =
    getWorkspaceContextService().getState()?.context ?? null;

  if (request.shareScope === undefined) {
    throw new Error('Choose a team or organization to share this run with.');
  }
  const shareScope: RunShareScope = request.shareScope;
  assertShareScopeTarget(request, 'a run');

  const policyBlock = await resolveShareOrgPolicyBlock(
    projectId,
    worktreeId,
    selectedContext,
    await resolveShareTargetOrganizationId(request, shareScope),
  );
  if (policyBlock.blocked) {
    return {
      externalId: null,
      reason:
        policyBlock.kind === 'billing'
          ? 'blocked-by-org-billing'
          : 'blocked-by-org-policy',
      auditRetentionDays: getObservabilityService().getRetentionDays(),
      blockedByOrganizationNames: policyBlock.organizationNames,
    };
  }

  const { getAdmittedChatStateService } =
    await import('../services/chat-state-service');
  await getAdmittedChatStateService()?.flushScope(projectId, worktreeId);

  const entries = await loadFinishedChatEntries(projectId, worktreeId, chatId);
  if (entries.length === 0) {
    return {
      externalId: null,
      reason: 'no-activity',
      auditRetentionDays: getObservabilityService().getRetentionDays(),
    };
  }

  const rollup = rollupFromEntries(entries);
  const latest = entries[entries.length - 1];
  const title = clampTitle(
    redactSecrets(await resolveShareTitle(projectId, worktreeId, latest)),
  );

  const diff = await computeRunDiff(projectId, worktreeId);

  if ((await signedInAccountId()) !== sharerAccountId)
    throw new Error('The signed-in account changed while sharing.');
  await rejectIfStopped(share, sharerAccountId);
  share.uploadedBy = sharerAccountId;
  const ingested = await getTelemetrySyncService().ingestSessionForShare(
    projectId,
    worktreeId,
    chatId,
    selectedContext,
    {
      skipUploadedTurns: request.preserveExistingOwner === true,
      expectedAccountId: sharerAccountId,
    },
  );
  if (ingested.status === 'blocked-by-org-policy') {
    return {
      externalId: null,
      reason: 'blocked-by-org-policy',
      auditRetentionDays: getObservabilityService().getRetentionDays(),
      blockedByOrganizationNames: ingested.organizationNames,
    };
  }
  if (ingested.status === 'incomplete') {
    throw new Error(
      `Failed to sync the full session for sharing: ${ingested.reason}`,
    );
  }
  if (ingested.status !== 'ok') {
    throw new Error(
      'Failed to sync the session for sharing; no shareable turns were ingested.',
    );
  }

  const payload: SharedRunCreateRequest = {
    clientLocalRunId: sharedRunIdempotencyKey(projectId, worktreeId, chatId),
    workspaceLocalId: ingested.workspaceLocalId,
    worktreeLocalId: ingested.worktreeLocalId,
    clientChatId: chatId,
    shareScope,
    ...(shareScope === 'team' && request.teamId
      ? { teamId: request.teamId }
      : {}),
    ...(shareScope === 'organization' && request.organizationId
      ? { organizationId: request.organizationId }
      : {}),
    ...(request.preserveExistingOwner ? { preserveExistingOwner: true } : {}),
    title,
    summary: '',
    rollup,
    diff,
  };

  const ref = await createSharedRun(payload, sharerAccountId);
  const published = {};
  latestPublished.set(accountChatKey(request, sharerAccountId), published);
  await watchSharedRun(
    {
      projectId,
      worktreeId,
      chatId,
      externalId: ref.externalId,
      accountId: sharerAccountId,
    },
    published,
  );
  return { externalId: ref.externalId };
}

async function watchSharedRun(
  run: Parameters<typeof watchPublicationComments>[0] & {
    readonly accountId: string;
  },
  published: object,
  attempt = 1,
): Promise<void> {
  const key = accountChatKey(run, run.accountId);
  const watched = await watchPublicationComments(run);
  if (latestPublished.get(key) !== published) return;
  if (watched || attempt === WATCH_ATTEMPTS) {
    latestPublished.delete(key);
    return;
  }
  setTimeout(() => {
    if (latestPublished.get(key) === published)
      void watchSharedRun(run, published, attempt + 1);
  }, WATCH_RETRY_MS).unref();
}

function clampTitle(title: string): string {
  return title.length > MAX_SHARED_RUN_TITLE_LENGTH
    ? title.slice(0, MAX_SHARED_RUN_TITLE_LENGTH)
    : title;
}

async function resolveShareTitle(
  projectId: string,
  worktreeId: string,
  latest: AgentAuditEntry,
): Promise<string> {
  try {
    const summary = await readWorktreeSummary(projectId, worktreeId);
    const summaryTitle = summary?.title.trim();
    if (summaryTitle) {
      return summaryTitle;
    }
  } catch {}

  try {
    const plans = await listTrackedPlans(projectId, worktreeId);
    const planTitle = plans
      .find((plan) => plan.hidden !== true && plan.dismissedAt === undefined)
      ?.title.trim();
    if (planTitle) {
      return planTitle;
    }
  } catch {}

  return latest.label || 'Shared run';
}

async function loadFinishedChatEntries(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<AgentAuditEntry[]> {
  const observability = getObservabilityService();
  const collected: AgentAuditEntry[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const response = await observability.loadHistory(
      {
        projectId,
        worktreeId,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      },
      { probeTranscriptAvailability: false },
    );
    for (const entry of response.entries) {
      if (entry.chatId === chatId && entry.status !== 'running') {
        collected.push(entry);
      }
    }
    if (!response.nextCursor) {
      break;
    }
    cursor = response.nextCursor;
  }
  return collected.reverse();
}

async function computeRunDiff(
  projectId: string,
  worktreeId: string,
): Promise<string> {
  try {
    const diff = await readDiff({
      workspaceId: projectId,
      worktreeId,
      source: 'combined',
    });
    return redactSecrets(diff.patch ?? '');
  } catch {
    return '';
  }
}
