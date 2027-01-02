import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git/repository-reads';
import type { RecordedReviewHost } from '@canopy/core-runtime/node/git/recorded-worker-git-hosts';
import { sharedRunIdempotencyKey } from '@canopy/core-runtime/node/publication/run-comment-keys';
import {
  runShareError,
  type PreparedRunShare,
  type RunSharePorts,
} from '@canopy/core-runtime/node/publication/run-share';
import type { TranscriptMaskingRunner } from '@canopy/core-runtime/node/transcript-masking/runner';
import { readWorktreeSummaryFileFromDataRoot } from '@canopy/core-runtime/node/worktree/summary-read';
import type { PublicationRunShareParams } from '@canopy/protocol/canopy-core';
import { lapsedOrgNames } from '@canopy/protocol/canopy-server/org-billing-state-parsing';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { AgentAuditEntry } from '@canopy/protocol/observability';
import {
  MAX_SHARED_RUN_TITLE_LENGTH,
  type SharedRunRollup,
} from '@canopy/protocol/runs';
import type { ViewSecrets } from './agent-secret-guard';
import {
  readSharedRunPatch,
  type SharedRunCheckout,
} from './publication-run-diff';
import {
  listTrackedPlansFromDataRoot,
  loadFinishedChatEntriesFromDataRoot,
  readAuditRetentionDaysFromDataRoot,
} from './telemetry-sync/data-root-readers';
import type { DaemonTelemetrySyncModuleHandle } from './telemetry-sync/module';
import {
  createShareMaskingRunner,
  ShareMasking,
  ShareMaskingError,
} from './telemetry-sync/share-masking';

type Chat = Pick<
  PublicationRunShareParams,
  'projectId' | 'worktreeId' | 'chatId'
>;

export interface DaemonRunShareSources {
  readonly dataRoot: string;
  readonly cloudAccount: Pick<DaemonCloudAccountServices, 'authority'>;
  readonly telemetry: DaemonTelemetrySyncModuleHandle['forShare'];
  readonly checkout: (
    chat: Chat,
    signal: AbortSignal,
  ) => Promise<SharedRunCheckout | null>;
  readonly git: Pick<GitRepositoryReader, 'read'>;
  readonly viewSecrets: () => Promise<ViewSecrets | undefined>;
  readonly createMaskingRunner?: () => TranscriptMaskingRunner;
}

function rollupOf(
  entries: readonly AgentAuditEntry[],
  latest: AgentAuditEntry,
): SharedRunRollup {
  const total = (of: (entry: AgentAuditEntry) => number | undefined): number =>
    entries.reduce((sum, entry) => sum + (of(entry) ?? 0), 0);
  return {
    inputTokens: total(({ tokens }) => tokens.input),
    outputTokens: total(({ tokens }) => tokens.output),
    cacheReadInputTokens: total(({ tokens }) => tokens.cacheReadInputTokens),
    cacheCreationInputTokens: total(
      ({ tokens }) => tokens.cacheCreationInputTokens,
    ),
    totalCostUsd: total(({ totalCostUsd }) => totalCostUsd),
    toolUseCount: total(({ toolUseCount }) => toolUseCount),
    turnCount: entries.length,
    ...(entries.some(({ durationMs }) => durationMs !== undefined)
      ? { durationMs: total(({ durationMs }) => durationMs) }
      : {}),
    provider: latest.provider,
    ...(latest.model ? { model: latest.model } : {}),
    status: latest.status,
  };
}

function notShared(message: string): Error {
  return runShareError('failed_precondition', message, { writeSent: false });
}

export function createDaemonRunSharePreparation(
  sources: DaemonRunShareSources,
): RunSharePorts['prepare'] {
  const { dataRoot, telemetry } = sources;

  const lapsedTarget = async (
    params: PublicationRunShareParams,
  ): Promise<string[]> => {
    const read = await sources.cloudAccount.authority
      .read()
      .catch(() => undefined);
    if (read?.kind !== 'ok' || !read.record) return [];
    const { entry, orgBillingStates } = read.record;
    if (params.shareScope === 'organization')
      return lapsedOrgNames(orgBillingStates, [params.organizationId ?? '']);
    if (params.shareScope !== 'team') return [];
    const teams: readonly unknown[] = Array.isArray(entry['teams'])
      ? entry['teams']
      : [];
    const team = teams.find(
      (one) => Reflect.get(Object(one), 'id') === params.teamId,
    );
    const owner: unknown = Reflect.get(
      Object(Reflect.get(Object(team), 'organization')),
      'id',
    );
    return typeof owner === 'string'
      ? lapsedOrgNames(orgBillingStates, [owner])
      : [];
  };

  const titleOf = async (
    { projectId, worktreeId }: Chat,
    latest: AgentAuditEntry,
  ): Promise<string> => {
    const summary = await readWorktreeSummaryFileFromDataRoot(
      dataRoot,
      projectId,
      worktreeId,
      {
        workspacesDir: isBotProjectId(projectId)
          ? 'app-workspaces'
          : 'workspaces',
      },
    ).catch(() => null);
    const summaryTitle = summary?.summary.title.trim();
    if (summaryTitle) return summaryTitle;
    const plans = await listTrackedPlansFromDataRoot(
      dataRoot,
      projectId,
      worktreeId,
    ).catch(() => []);
    const planTitle = plans
      .find(({ leftOutOfTitles }) => leftOutOfTitles !== true)
      ?.title.trim();
    return planTitle || latest.label || 'Shared run';
  };

  const patchOf = async (
    chat: Chat,
    secrets: ViewSecrets,
    signal: AbortSignal,
  ): Promise<string> => {
    try {
      const checkout = await sources.checkout(chat, signal);
      return checkout
        ? await readSharedRunPatch(checkout, secrets, {
            dataRoot,
            git: sources.git,
            signal,
          })
        : '';
    } catch {
      signal.throwIfAborted();
      return '';
    }
  };

  const maskedText = async (
    params: PublicationRunShareParams,
    latest: AgentAuditEntry,
    signal: AbortSignal,
  ): Promise<{ readonly title: string; readonly diff: string }> => {
    const masking = new ShareMasking(
      sources.createMaskingRunner ?? createShareMaskingRunner,
      signal,
    );
    try {
      const title = await masking.text({
        title: await titleOf(params, latest),
      });
      const secrets = await sources.viewSecrets().catch(() => undefined);
      const patch = secrets ? await patchOf(params, secrets, signal) : '';
      const diff =
        secrets && patch
          ? await masking.text({ patch, groups: secrets.groups })
          : '';
      return { title: title.slice(0, MAX_SHARED_RUN_TITLE_LENGTH), diff };
    } catch (error) {
      if (error instanceof ShareMaskingError) throw notShared(error.message);
      throw error;
    } finally {
      masking.close();
    }
  };

  return async (params, attempt): Promise<PreparedRunShare> => {
    const { projectId, worktreeId, chatId } = params;
    const chat = { projectId, worktreeId, chatId };
    const { signal } = attempt;
    const scope = {
      ...chat,
      useSelectedContext: true,
      selectedOrganizationId: params.selectedOrganizationId,
    };
    const eligibility = await telemetry.getShareEligibility(scope, signal);
    const { auditRetentionDays } = eligibility;
    const blocked = (
      status: 'blocked-by-org-policy' | 'blocked-by-org-billing',
      organizationNames: readonly string[],
    ): PreparedRunShare => ({
      kind: 'refused',
      result: {
        status,
        auditRetentionDays,
        organizationNames: [...organizationNames],
      },
    });
    if (
      !eligibility.shareable &&
      eligibility.reason === 'blocked-by-org-policy'
    )
      return blocked(
        'blocked-by-org-policy',
        eligibility.blockedByOrganizationNames,
      );
    const lapsed = await lapsedTarget(params);
    if (lapsed.length > 0) return blocked('blocked-by-org-billing', lapsed);

    const { entries, truncated, reason } =
      await loadFinishedChatEntriesFromDataRoot(
        dataRoot,
        projectId,
        worktreeId,
        chatId,
        { signal },
      );
    if (truncated)
      throw notShared(
        `Failed to sync the full session for sharing: ${reason ?? 'The history of this session is too long.'}`,
      );
    const latest = entries[entries.length - 1];
    if (!latest)
      return {
        kind: 'refused',
        result: { status: 'no-activity', auditRetentionDays },
      };
    const { title, diff } = await maskedText(params, latest, signal);

    await attempt.beforeUpload();
    const ingested = await telemetry.ingestSessionForShare(
      {
        ...scope,
        skipUploadedTurns: params.preserveExistingOwner === true,
        expectedAccountId: attempt.accountId,
      },
      signal,
    );
    if (ingested.status === 'blocked-by-org-policy')
      return {
        kind: 'refused',
        result: {
          status: 'blocked-by-org-policy',
          auditRetentionDays:
            await readAuditRetentionDaysFromDataRoot(dataRoot),
          organizationNames: ingested.organizationNames,
        },
      };
    if (ingested.status === 'incomplete')
      throw notShared(
        `Failed to sync the full session for sharing: ${ingested.reason}`,
      );
    if (ingested.status !== 'ok')
      throw notShared(
        'Failed to sync the session for sharing; no shareable turns were ingested.',
      );
    const { shareScope, teamId, organizationId } = params;
    return {
      kind: 'ready',
      payload: {
        clientLocalRunId: sharedRunIdempotencyKey(
          projectId,
          worktreeId,
          chatId,
        ),
        workspaceLocalId: ingested.workspaceLocalId,
        worktreeLocalId: ingested.worktreeLocalId,
        clientChatId: chatId,
        shareScope,
        ...(shareScope === 'team' && teamId ? { teamId } : {}),
        ...(shareScope === 'organization' && organizationId
          ? { organizationId }
          : {}),
        ...(params.preserveExistingOwner
          ? { preserveExistingOwner: true }
          : {}),
        title,
        summary: '',
        rollup: rollupOf(entries, latest),
        diff,
      },
    };
  };
}

export function sharedRunCheckouts(sources: {
  readonly review: () => Pick<RecordedReviewHost, 'resolve'> | undefined;
  readonly homeFolder: (chat: Chat) => Promise<string | null>;
}): DaemonRunShareSources['checkout'] {
  return async (chat, signal) => {
    const context: CanopyHandlerContext = {
      requestId: `run-share:${chat.chatId}`,
      caller: {
        principalId: 'daemon:run-share',
        clientInstanceId: 'daemon:run-share',
        authorityId: 'daemon:local',
        interfaceKind: 'daemon',
        grants: [],
      },
      metadata: {},
      signal,
    };
    const recorded = await sources
      .review()
      ?.resolve(
        { workspaceId: chat.projectId, worktreeId: chat.worktreeId },
        context,
      )
      .catch(() => undefined);
    if (recorded) {
      const root = recorded.repos.find(
        ({ repoId }) =>
          repoId === WORKSPACE_ROOT_REPO_ID || repoId === 'default',
      );
      return root
        ? { path: root.repoPath, baseBranch: root.trackedBaseBranch }
        : null;
    }
    const path = await sources.homeFolder(chat);
    return path === null ? null : { path, baseBranch: null };
  };
}
