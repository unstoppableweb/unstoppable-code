import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, parse, relative } from 'node:path';
import {
  isSharedArtifactSiteRefusalReason,
  MAX_SHARED_ARTIFACT_BYTES,
  type SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';
import {
  AgentPortError,
  type LiveArtifactPublishOutcome,
  type LiveArtifactPublishRefusal,
  type AgentSharedArtifactSource,
  type AgentSharedArtifactsPort,
  type SharedArtifactAudienceOption,
  type SharedArtifactRepublishOutcome,
  type SharedArtifactRepublishRefusal,
} from '@canopy/agent-actions';
import {
  SHARED_ARTIFACT_ERROR_CODES,
  type LiveArtifactShareOutcome,
  type LiveArtifactShareRefusal,
  type SharedArtifact,
} from '@canopy/protocol/canopy-core';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import {
  sharedArtifactSharePath,
  type LiveArtifactWorkspace,
} from '@canopy/protocol/shared-artifacts';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import type { ArtifactSourceScope } from '../canopy-tools/sharing-runtime';
import type { WorktreeActionRuntime } from '../canopy-tools/worktree-actions';
import { isArtifactRepublishEligible } from '../automations/artifact-republish-grants';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  agentPublishedAccess,
  publishArtifactForAgent,
  type AgentPublishDeps,
} from '../shared-artifacts/agent-publish';
import type { LiveArtifactDaemonShareInput } from '../lib/daemon-live-artifacts-route';
import {
  SharedArtifactHostedError,
  type SharedArtifactHostedClient,
} from '../shared-artifacts/hosted-client';
import type { SharedArtifactPublisher } from '../shared-artifacts/publish';

export interface PipelineRunIdentity {
  readonly pipelineId: string;
  readonly parentExecutionId?: string;
  readonly automationId?: string;
}

export interface DesktopSharedArtifactsPortDeps {
  readonly findActivity: (id: string) => Promise<ScheduledActivity | undefined>;
  readonly pipelineRun: (
    executionId: string,
  ) => Promise<PipelineRunIdentity | undefined>;
  readonly signedInAccount: () => Promise<string | null>;
  readonly drivenRemotely: (chatId: string) => boolean;
  readonly resolveSource: (
    source: AgentSharedArtifactSource,
    scope: ArtifactSourceScope,
  ) => Promise<
    | {
        readonly ok: true;
        readonly source: SharedArtifactSource;
        readonly title: string;
      }
    | { readonly ok: false; readonly message: string }
  >;
  readonly publisher: () => Pick<SharedArtifactPublisher, 'republish'>;
  readonly markRefused: (
    automationId: string,
    grantId: string,
  ) => Promise<void>;
  readonly recordPublished: (
    automationId: string,
    grantId: string,
    artifactTitle: string,
  ) => Promise<void>;
  readonly recordRunRepublish: (
    automationId: string,
    executionId: string | undefined,
    notPublished: string | null,
  ) => Promise<void>;
  readonly publishDeps: () => AgentPublishDeps;
  readonly liveArtifacts?: () => {
    readonly share: (
      input: LiveArtifactDaemonShareInput,
    ) => Promise<LiveArtifactShareOutcome>;
    readonly workspaceRoots: (
      scope: Pick<WorktreeActionRuntime, 'projectId' | 'worktreeId' | 'cwd'>,
    ) => Promise<readonly string[]>;
    readonly origin: () => Promise<string | null>;
  };
  readonly audiences: () => Promise<{
    readonly options: readonly SharedArtifactAudienceOption[];
    readonly truncated: boolean;
  }>;
}

const refused = (
  reason: SharedArtifactRepublishRefusal,
  page?: string,
): SharedArtifactRepublishOutcome =>
  page === undefined
    ? { status: 'refused', reason }
    : { status: 'refused', reason, page };

export type ArtifactNotPublishedCause =
  | 'otherAccount'
  | 'otherArtifact'
  | 'drivenRemotely'
  | 'sourceUnreadable'
  | 'serviceFailed';

export function artifactNotPublishedRunError(
  reason: SharedArtifactRepublishRefusal,
  options: {
    readonly cause?: ArtifactNotPublishedCause;
    readonly page?: string;
  } = {},
): string {
  const lead = "The shared artifact wasn't updated";
  switch (options.cause) {
    case 'otherAccount':
      return `${lead}: another account is signed in. Sign in with the account that set up this schedule.`;
    case 'otherArtifact':
      return `${lead}: the run asked to update a different artifact than the one this schedule keeps updated.`;
    case 'drivenRemotely':
      return `${lead}: the run's chat was driven from another computer, which can't update it.`;
    case 'sourceUnreadable':
      return `${lead}: the file or folder couldn't be read.`;
    case 'serviceFailed':
      return `${lead}: the sharing service couldn't be reached or failed. The next run tries again.`;
    case undefined:
      break;
  }
  if (isSharedArtifactSiteRefusalReason(reason))
    return options.page === undefined
      ? `${lead}: the site folder can't be published as it is.`
      : `${lead}: the site folder can't be published as it is (${options.page}).`;
  switch (reason) {
    case 'notFound':
      return `${lead}: the file or folder wasn't found in the run's workspace.`;
    case 'grantRequired':
      return `${lead}: this schedule can no longer update it. Choose the artifact again in the schedule.`;
    case 'surface_unavailable':
      return `${lead}: sharing wasn't available. Check that you're signed in and shared artifacts are on.`;
    case 'tooLarge':
      return `${lead}: the content is larger than ${String(MAX_SHARED_ARTIFACT_BYTES / (1024 * 1024))} MiB.`;
    case 'unsupportedContent':
      return `${lead}: the content isn't a kind this artifact can show.`;
    case 'quotaExceeded':
      return `${lead}: the artifact storage quota is full.`;
    case 'publicationDisabled':
      return `${lead}: publishing is turned off on the server right now.`;
    case 'takenDown':
      return `${lead}: the artifact was taken down.`;
    case 'uploadNotReady':
      return `${lead}: the upload didn't finish.`;
    default: {
      const unhandled: never = reason;
      return unhandled;
    }
  }
}

function publisherKey(
  idempotencyKey: string,
  prefix: 'sa-republish' | 'sa-publish' | 'sa-live' = 'sa-republish',
): string {
  return `${prefix}:${createHash('sha256').update(idempotencyKey).digest('hex')}`;
}

const REFUSAL_BY_CODE: Readonly<
  Record<string, SharedArtifactRepublishRefusal>
> = {
  [SHARED_ARTIFACT_ERROR_CODES.grantRequired]: 'grantRequired',
  [SHARED_ARTIFACT_ERROR_CODES.tooLarge]: 'tooLarge',
  [SHARED_ARTIFACT_ERROR_CODES.unsupportedContent]: 'unsupportedContent',
  [SHARED_ARTIFACT_ERROR_CODES.quotaExceeded]: 'quotaExceeded',
  [SHARED_ARTIFACT_ERROR_CODES.publicationDisabled]: 'publicationDisabled',
  [SHARED_ARTIFACT_ERROR_CODES.takenDown]: 'takenDown',
  [SHARED_ARTIFACT_ERROR_CODES.uploadNotReady]: 'uploadNotReady',
};

function refusalOf(error: unknown): {
  readonly reason: SharedArtifactRepublishRefusal;
  readonly grantRefused: boolean;
  readonly page?: string;
  readonly unexpected?: true;
} {
  if (!(error instanceof SharedArtifactHostedError))
    return {
      reason: 'surface_unavailable',
      grantRefused: false,
      unexpected: true,
    };
  if (error.detail !== undefined)
    return {
      reason: error.detail,
      grantRefused: false,
      ...(error.page === undefined ? {} : { page: error.page }),
    };
  const byCode =
    error.code === undefined ? undefined : REFUSAL_BY_CODE[error.code];
  if (byCode !== undefined)
    return { reason: byCode, grantRefused: byCode === 'grantRequired' };
  if (error.kind === 'not_found')
    return { reason: 'grantRequired', grantRefused: true };
  if (error.kind === 'invalid_argument')
    return { reason: 'unsupportedContent', grantRefused: false };
  return {
    reason: 'surface_unavailable',
    grantRefused: false,
    unexpected: true,
  };
}

async function trustedAutomation(
  runtime: WorktreeActionRuntime,
  deps: Pick<DesktopSharedArtifactsPortDeps, 'findActivity' | 'pipelineRun'>,
): Promise<
  | { readonly automationId: string; readonly activity?: ScheduledActivity }
  | undefined
> {
  if (runtime.automationRun) return runtime.automationRun;
  const executionId = runtime.pipelineExecutionId;
  if (executionId === undefined) return undefined;
  const run = await deps.pipelineRun(executionId);
  if (
    run === undefined ||
    run.parentExecutionId !== undefined ||
    run.automationId === undefined
  )
    return undefined;
  const activity = await deps.findActivity(run.automationId);
  if (
    activity?.action.type !== 'worktree_pipeline' ||
    activity.action.pipelineId !== run.pipelineId
  )
    return undefined;
  return { automationId: run.automationId, activity };
}

export function createDesktopSharedArtifactsPort(
  deps: DesktopSharedArtifactsPortDeps,
): AgentSharedArtifactsPort<CanopyInjectedToolRuntime> {
  return {
    republish: async (request, idempotencyKey, call) => {
      const runtime = call.host.worktreeActionRuntime;
      const trusted = runtime
        ? await trustedAutomation(runtime, deps)
        : undefined;
      if (!runtime || trusted === undefined) return refused('grantRequired');
      const { automationId } = trusted;
      const activity =
        trusted.activity ?? (await deps.findActivity(automationId));
      const binding = activity?.artifactRepublish;
      if (
        activity === undefined ||
        binding === undefined ||
        !isArtifactRepublishEligible(activity)
      )
        return refused('grantRequired');
      const report = async (notPublished: string | null): Promise<void> => {
        try {
          await deps.recordRunRepublish(
            automationId,
            runtime.pipelineExecutionId,
            notPublished,
          );
        } catch (error) {
          logMainProcessWarn(
            `[shared-artifacts] Recording a run's republish outcome failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      };
      const notPublished = async (
        reason: SharedArtifactRepublishRefusal,
        options: {
          readonly page?: string;
          readonly cause?: ArtifactNotPublishedCause;
        } = {},
      ): Promise<SharedArtifactRepublishOutcome> => {
        await report(artifactNotPublishedRunError(reason, options));
        return refused(reason, options.page);
      };
      const accountId = await deps.signedInAccount();
      if (accountId === null) return notPublished('surface_unavailable');
      if (accountId !== binding.accountId)
        return notPublished('grantRequired', { cause: 'otherAccount' });
      if (
        request.artifactId !== undefined &&
        request.artifactId !== binding.artifactId
      )
        return notPublished('grantRequired', { cause: 'otherArtifact' });
      if (deps.drivenRemotely(runtime.chatId))
        return notPublished('surface_unavailable', { cause: 'drivenRemotely' });
      let resolved: Awaited<ReturnType<typeof deps.resolveSource>>;
      try {
        resolved = await deps.resolveSource(request.source, runtime);
      } catch (error) {
        await report(
          artifactNotPublishedRunError('notFound', {
            cause: 'sourceUnreadable',
          }),
        );
        throw error;
      }
      if (!resolved.ok) return notPublished('notFound');
      try {
        const outcome = await deps.publisher().republish({
          source: resolved.source,
          artifactId: binding.artifactId,
          grantId: binding.grantId,
          automationId,
          expectedAccountId: binding.accountId,
          idempotencyKey: publisherKey(idempotencyKey),
        });
        if (outcome.status === 'published')
          await deps
            .recordPublished(
              automationId,
              binding.grantId,
              outcome.artifact.title,
            )
            .catch(() => undefined);
        await report(null);
        return {
          status: outcome.status,
          artifactId: outcome.artifact.id,
          revisionNumber: outcome.artifact.latestRevision.revisionNumber,
        };
      } catch (error) {
        const refusal = refusalOf(error);
        if (refusal.grantRefused)
          await deps
            .markRefused(automationId, binding.grantId)
            .catch(() => undefined);
        return notPublished(refusal.reason, {
          ...(refusal.page === undefined ? {} : { page: refusal.page }),
          ...(refusal.unexpected ? { cause: 'serviceFailed' as const } : {}),
        });
      }
    },
    publish: async (request, idempotencyKey, call) => {
      const runtime =
        call.host.worktreeActionRuntime ?? call.host.sharedArtifactSourceScope;
      if (!runtime)
        throw new AgentPortError(
          'surface_unavailable',
          'Publishing an artifact needs a chat with a workspace or visuals to publish.',
        );
      if ((await deps.signedInAccount()) === null)
        return { status: 'refused', reason: 'surface_unavailable' };
      const resolved = await deps.resolveSource(request.source, runtime);
      if (!resolved.ok)
        throw new AgentPortError('invalid_target', resolved.message);
      return publishArtifactForAgent(
        {
          source: resolved.source,
          defaultTitle: resolved.title,
          ...(request.title === undefined ? {} : { title: request.title }),
          ...(request.audience === undefined
            ? {}
            : { audience: request.audience }),
          ...(request.public === undefined ? {} : { public: request.public }),
          idempotencyKey: publisherKey(idempotencyKey, 'sa-publish'),
        },
        deps.publishDeps(),
      );
    },
    publishLive: async (request, idempotencyKey, call) => {
      const runtime = agentOwnWorkspace(call.host);
      if (runtime === 'other')
        return { status: 'refused', reason: 'portNotInWorkspace' };
      if (runtime === null)
        throw new AgentPortError(
          'surface_unavailable',
          'Sharing a live app needs a chat with a workspace.',
        );
      const live = deps.liveArtifacts?.();
      if (live === undefined)
        return { status: 'refused', reason: 'surface_unavailable' };
      if ((await deps.signedInAccount()) === null)
        return { status: 'refused', reason: 'liveArtifactsDisabled' };
      const origin = await live.origin();
      if (origin === null)
        return { status: 'refused', reason: 'surface_unavailable' };
      const roots = await live.workspaceRoots(runtime);
      const outcome = await live.share({
        mode: 'agent',
        workspace: liveArtifactWorkspace(runtime),
        roots,
        port: request.port,
        title: request.title ?? `App on port ${String(request.port)}`,
        ...(request.audience === undefined
          ? {}
          : { audience: request.audience }),
        ...(request.public === undefined ? {} : { public: request.public }),
        ...(request.artifactId === undefined
          ? {}
          : { artifactId: request.artifactId }),
        idempotencyKey: publisherKey(idempotencyKey, 'sa-live'),
      });
      return liveArtifactPublishOutcome(outcome, request.port, origin);
    },
    listAudiences: async () => {
      if ((await deps.signedInAccount()) === null)
        return { status: 'refused', reason: 'surface_unavailable' };
      let listed: Awaited<ReturnType<typeof deps.audiences>>;
      try {
        listed = await deps.audiences();
      } catch (error) {
        logMainProcessWarn(
          `[shared-artifacts] Listing share audiences failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { status: 'refused', reason: 'surface_unavailable' };
      }
      return {
        status: 'listed',
        audiences: listed.options,
        ...(listed.truncated ? { truncated: true as const } : {}),
      };
    },
  };
}

function agentOwnWorkspace(
  host: CanopyInjectedToolRuntime,
):
  | Pick<WorktreeActionRuntime, 'projectId' | 'worktreeId' | 'cwd'>
  | 'other'
  | null {
  const runtime = host.worktreeActionRuntime;
  if (runtime) {
    const caller = runtime.approvalChat;
    if (
      caller !== undefined &&
      (caller.projectId !== runtime.projectId ||
        caller.worktreeId !== runtime.worktreeId)
    )
      return 'other';
    return runtime;
  }
  const scope = host.sharedArtifactSourceScope;
  if (!scope) return null;
  return botIdForProjectId(scope.projectId) === null ? 'other' : scope;
}

export function liveArtifactWorkspace(
  runtime: Pick<WorktreeActionRuntime, 'projectId' | 'worktreeId'>,
): LiveArtifactWorkspace {
  const botId = botIdForProjectId(runtime.projectId);
  return botId === null
    ? {
        kind: 'project',
        projectId: runtime.projectId,
        taskId: runtime.worktreeId,
      }
    : { kind: 'bot', botId, taskId: runtime.worktreeId };
}

const LIVE_REFUSALS: Readonly<
  Record<LiveArtifactShareRefusal, LiveArtifactPublishRefusal>
> = {
  disabled: 'liveArtifactsDisabled',
  tooMany: 'tooManyLiveArtifacts',
  notListening: 'notListening',
  appListener: 'portNotInWorkspace',
  notInWorkspace: 'portNotInWorkspace',
  ownershipUnavailable: 'portOwnershipUnavailable',
  portInUse: 'portInUse',
  sharedByPerson: 'portSharedByPerson',
  audienceRequired: 'audienceRequired',
  audienceUnavailable: 'audienceUnavailable',
  publicSharingDisabled: 'publicSharingDisabled',
  publicationDisabled: 'publicationDisabled',
  takenDown: 'takenDown',
  notFound: 'notFound',
  unavailable: 'surface_unavailable',
};

export function liveArtifactPublishOutcome(
  outcome: LiveArtifactShareOutcome,
  port: number,
  origin: string,
): LiveArtifactPublishOutcome {
  const urlOf = (artifactId: string): string =>
    new URL(sharedArtifactSharePath(artifactId), origin).href;
  if (outcome.status === 'refused')
    return {
      status: 'refused',
      reason: LIVE_REFUSALS[outcome.reason],
      ...(outcome.artifact
        ? { artifactId: outcome.artifact.id, url: urlOf(outcome.artifact.id) }
        : {}),
    };
  const url = urlOf(outcome.artifact.id);
  return {
    status: outcome.status,
    artifactId: outcome.artifact.id,
    title: outcome.artifact.title,
    url,
    access: agentPublishedAccess(outcome.artifact),
    live: { port, connected: outcome.serving.connected },
  };
}

export function sharedArtifactAudienceOptions(
  organizations: readonly { readonly id: string; readonly name: string }[],
  teams: readonly {
    readonly id: string;
    readonly name: string;
    readonly organization: { readonly id: string; readonly name: string };
  }[],
): SharedArtifactAudienceOption[] {
  const byName = (a: { name: string }, b: { name: string }): number =>
    a.name.localeCompare(b.name);
  return [
    ...[...organizations]
      .sort(byName)
      .map((organization): SharedArtifactAudienceOption => ({
        scope: 'organization',
        id: organization.id,
        name: organization.name,
      })),
    ...[...teams].sort(byName).map((team): SharedArtifactAudienceOption => ({
      scope: 'team',
      id: team.id,
      name: team.name,
      organizationId: team.organization.id,
      organizationName: team.organization.name,
    })),
  ];
}

export function isBroadRoot(root: string, home: string): boolean {
  if (root === parse(root).root) return true;
  const fromRoot = relative(root, home);
  return (
    fromRoot === '' || (!fromRoot.startsWith('..') && !isAbsolute(fromRoot))
  );
}

async function liveArtifactWorkspaceRoots(
  scope: Pick<WorktreeActionRuntime, 'projectId' | 'worktreeId' | 'cwd'>,
): Promise<readonly string[]> {
  const { resolveWorktreeRepoPath } = await import('../lib/worktree-repo-path');
  const candidates = [scope.cwd];
  if (botIdForProjectId(scope.projectId) === null) {
    try {
      candidates.push(
        resolveWorktreeRepoPath({
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
        }),
      );
    } catch {}
  }
  const roots = await Promise.all(
    candidates.map((path) => realpath(path).catch(() => null)),
  );
  const home = await realpath(homedir()).catch(() => homedir());
  return Array.from(
    new Set(
      roots.filter(
        (root): root is string => root !== null && !isBroadRoot(root, home),
      ),
    ),
  );
}

const AUDIENCE_PAGE_LIMIT = 100;

let defaultPort: AgentSharedArtifactsPort<CanopyInjectedToolRuntime> | null =
  null;

async function productionPort(): Promise<
  AgentSharedArtifactsPort<CanopyInjectedToolRuntime>
> {
  if (defaultPort) return defaultPort;
  const [
    { getAutomationsService },
    { signedInAccountId },
    { interfaceToolAudience },
    { resolveArtifactAgentSource },
    { getSharedArtifactPublisher },
    { readStoredPipelineExecution },
    { requireSharedArtifactAccount },
    { createSharedArtifactHostedClient },
    { marketplaceShareOrigin },
    { listSharedOrganizations, listSharedTeams },
  ] = await Promise.all([
    import('../automations/service'),
    import('../ipc/cloud-chats'),
    import('@canopy/desktop-shared/node/agent/interface-tool-binding'),
    import('../canopy-tools/sharing-runtime'),
    import('../shared-artifacts/publish'),
    import('../pipelines/pipeline-worker-host'),
    import('../shared-artifacts/gate'),
    import('../shared-artifacts/hosted-client'),
    import('@canopy/protocol/marketplace'),
    import('../pipelines/canopy-server-client'),
  ]);
  const publisher = getSharedArtifactPublisher();
  const hosted = async (): Promise<SharedArtifactHostedClient> =>
    createSharedArtifactHostedClient(
      (await requireSharedArtifactAccount()).credentials,
    );
  defaultPort = createDesktopSharedArtifactsPort({
    findActivity: (id) =>
      getAutomationsService().findActivityForBackgroundAuthorization(id),
    pipelineRun: async (executionId) => {
      const state = await readStoredPipelineExecution(executionId);
      if (state === null || state.id !== executionId) return undefined;
      return {
        pipelineId: state.pipeline_id,
        ...(state.parent_execution_id === undefined
          ? {}
          : { parentExecutionId: state.parent_execution_id }),
        ...(state.initiator?.kind === 'automation'
          ? { automationId: state.initiator.automationId }
          : {}),
      };
    },
    signedInAccount: async () => {
      try {
        return await signedInAccountId();
      } catch {
        return null;
      }
    },
    drivenRemotely: (chatId) => interfaceToolAudience(chatId) !== undefined,
    resolveSource: (source, runtime) =>
      resolveArtifactAgentSource(source, runtime),
    publisher: () => publisher,
    markRefused: (id, grantId) =>
      getAutomationsService().markArtifactRepublishRefused(id, grantId),
    recordPublished: (id, grantId, title) =>
      getAutomationsService().recordArtifactRepublishPublished(
        id,
        grantId,
        title,
      ),
    recordRunRepublish: (id, executionId, notPublished) => {
      getAutomationsService().recordRunArtifactRepublish(
        id,
        executionId,
        notPublished,
      );
      return Promise.resolve();
    },
    publishDeps: () => ({
      publisher,
      updateAudience: async (
        artifactId,
        audience,
        idempotencyKey,
      ): Promise<SharedArtifact> =>
        (await hosted()).updateAudience({
          artifactId,
          audience,
          _meta: { idempotencyKey },
        }),
      setPublic: async (
        artifactId,
        isPublic,
        idempotencyKey,
      ): Promise<SharedArtifact> =>
        (await hosted()).setPublic({
          artifactId,
          public: isPublic,
          _meta: { idempotencyKey },
        }),
      origin: async (): Promise<string | null> => {
        try {
          return marketplaceShareOrigin(
            (await requireSharedArtifactAccount()).credentials.baseUrl,
          );
        } catch {
          return null;
        }
      },
    }),
    liveArtifacts: () => ({
      share: async (input): Promise<LiveArtifactShareOutcome> =>
        (await import('../lib/daemon-live-artifacts-route')).shareLiveArtifact(
          input,
        ),
      workspaceRoots: liveArtifactWorkspaceRoots,
      origin: async (): Promise<string | null> => {
        try {
          return marketplaceShareOrigin(
            (await requireSharedArtifactAccount()).credentials.baseUrl,
          );
        } catch {
          return null;
        }
      },
    }),
    audiences: async () => {
      const [organizations, teams] = await Promise.all([
        listSharedOrganizations({ limit: AUDIENCE_PAGE_LIMIT }),
        listSharedTeams({ limit: AUDIENCE_PAGE_LIMIT }),
      ]);
      return {
        options: sharedArtifactAudienceOptions(organizations.data, teams.data),
        truncated:
          organizations.data.length >= AUDIENCE_PAGE_LIMIT ||
          teams.data.length >= AUDIENCE_PAGE_LIMIT,
      };
    },
  });
  return defaultPort;
}

export const desktopSharedArtifactsPort: AgentSharedArtifactsPort<CanopyInjectedToolRuntime> =
  {
    republish: async (request, idempotencyKey, call) =>
      (await productionPort()).republish(request, idempotencyKey, call),
    publish: async (request, idempotencyKey, call) =>
      (await productionPort()).publish(request, idempotencyKey, call),
    listAudiences: async (call) => (await productionPort()).listAudiences(call),
    publishLive: async (request, idempotencyKey, call) => {
      const port = await productionPort();
      if (port.publishLive === undefined)
        return { status: 'refused', reason: 'surface_unavailable' };
      return port.publishLive(request, idempotencyKey, call);
    },
  };
