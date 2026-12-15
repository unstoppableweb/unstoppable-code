import { createHash } from 'node:crypto';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import {
  AgentPortError,
  type AgentSharedArtifactSource,
  type AgentSharedArtifactsPort,
  type SharedArtifactAudienceOption,
  type SharedArtifactRepublishOutcome,
  type SharedArtifactRepublishRefusal,
} from '@canopy/agent-actions';
import {
  SHARED_ARTIFACT_ERROR_CODES,
  type SharedArtifact,
} from '@canopy/protocol/canopy-core';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import type { ArtifactSourceScope } from '../canopy-tools/sharing-runtime';
import type { WorktreeActionRuntime } from '../canopy-tools/worktree-actions';
import { isArtifactRepublishEligible } from '../automations/artifact-republish-grants';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  publishArtifactForAgent,
  type AgentPublishDeps,
} from '../shared-artifacts/agent-publish';
import {
  SharedArtifactHostedError,
  type SharedArtifactHostedClient,
} from '../shared-artifacts/hosted-client';
import type { SharedArtifactPublisher } from '../shared-artifacts/publish';

/**
 * `shared_artifact.republish` on desktop (CAN-8019,
 * docs/shared-artifacts.md#scheduled-republish-can-8019). The automation id
 * comes only from host state: a chat turn's host-set `automationRun`, or, for
 * a pipeline agent step, its execution's own stored record (a root run the
 * automation started of the pipeline it runs). The grant comes only from that
 * automation's binding, read at call time. Checks 1 to 4 run before any
 * source is read or any network call, and each answers the same
 * `grantRequired`, so a caller can't tell them apart:
 *
 * 1. the call has a trusted automation run;
 * 2. that local automation exists, can hold a binding, and has one;
 * 3. the binding's account is the signed-in one (signed out or the flag off
 *    answers `surface_unavailable` instead);
 * 4. a payload `artifactId`, when present, is the binding's.
 *
 * Then the source resolves in the calling chat's own scope (a chat driven
 * from another computer is refused) and the publisher runs the scheduled
 * republish flow. A server `grantRequired` or `not_found` marks the binding
 * refused, only while it still names the grant this call used; a
 * publication clears the mark and refreshes the title.
 */
/** A pipeline execution's stored identity, as the store holds it now. */
export interface PipelineRunIdentity {
  readonly pipelineId: string;
  /** Set for a child run, which never holds its parent's grant. */
  readonly parentExecutionId?: string;
  readonly automationId?: string;
}

export interface DesktopSharedArtifactsPortDeps {
  readonly findActivity: (id: string) => Promise<ScheduledActivity | undefined>;
  /** A pipeline agent step's execution, read from the store by its id. */
  readonly pipelineRun: (
    executionId: string,
  ) => Promise<PipelineRunIdentity | undefined>;
  /** The signed-in account while the shared artifacts gate passes, else null. */
  readonly signedInAccount: () => Promise<string | null>;
  /** Whether the calling chat is driven from another computer. */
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
  /** `shared_artifact.publish`'s publisher and hosted calls, as the signed-in account. */
  readonly publishDeps: () => AgentPublishDeps;
  /**
   * The teams and organizations the signed-in account can share with, and
   * whether either list was cut off at the endpoint's page limit.
   */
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

/** The publisher's key: bounded, printable, derived from the action's key. */
function publisherKey(
  idempotencyKey: string,
  prefix: 'sa-republish' | 'sa-publish' = 'sa-republish',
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

/** A publisher failure as a refusal, and whether the server refused the grant. */
function refusalOf(error: unknown): {
  readonly reason: SharedArtifactRepublishRefusal;
  readonly grantRefused: boolean;
  readonly page?: string;
} {
  if (!(error instanceof SharedArtifactHostedError))
    return { reason: 'surface_unavailable', grantRefused: false };
  // A site folder refusal (CAN-8079): its local detail and failing page.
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
  // The artifact is gone or no longer this account's to read.
  if (error.kind === 'not_found')
    return { reason: 'grantRequired', grantRefused: true };
  if (error.kind === 'invalid_argument')
    return { reason: 'unsupportedContent', grantRefused: false };
  return { reason: 'surface_unavailable', grantRefused: false };
}

/**
 * The automation a call runs for, from host state only: a chat turn's
 * `automationRun`, or a pipeline agent step's root run that an automation
 * started of the pipeline that automation runs. Undefined otherwise.
 */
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
      // 1. Host state only: a tool argument can never set this.
      const trusted = runtime
        ? await trustedAutomation(runtime, deps)
        : undefined;
      if (!runtime || trusted === undefined) return refused('grantRequired');
      const { automationId } = trusted;
      // 2. Read now, not cached from the turn's start.
      const activity =
        trusted.activity ?? (await deps.findActivity(automationId));
      const binding = activity?.artifactRepublish;
      if (
        activity === undefined ||
        binding === undefined ||
        !isArtifactRepublishEligible(activity)
      )
        return refused('grantRequired');
      // 3. The grant is the binding account's only (D8).
      const accountId = await deps.signedInAccount();
      if (accountId === null) return refused('surface_unavailable');
      if (accountId !== binding.accountId) return refused('grantRequired');
      // 4. Only the bound artifact.
      if (
        request.artifactId !== undefined &&
        request.artifactId !== binding.artifactId
      )
        return refused('grantRequired');
      // 5. The calling chat's own scope; nobody here drives a remote chat's run.
      if (deps.drivenRemotely(runtime.chatId))
        return refused('surface_unavailable');
      const resolved = await deps.resolveSource(request.source, runtime);
      if (!resolved.ok) return refused('notFound');
      // 6. The scheduled republish flow.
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
        return refused(refusal.reason, refusal.page);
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
      // Headless (2026-12-11): no dialog and no person at this computer's
      // window, so a chat driven from Slack or another computer publishes
      // too. The source still resolves only in the calling chat's own scope.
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

/** Organizations first, then teams, each by name. */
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
    ...[...organizations].sort(byName).map(
      (organization): SharedArtifactAudienceOption => ({
        scope: 'organization',
        id: organization.id,
        name: organization.name,
      }),
    ),
    ...[...teams].sort(byName).map(
      (team): SharedArtifactAudienceOption => ({
        scope: 'team',
        id: team.id,
        name: team.name,
        organizationId: team.organization.id,
        organizationName: team.organization.name,
      }),
    ),
  ];
}

/** The organizations and teams endpoints' page limit. */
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
    audiences: async () => {
      // The endpoints take no cursor and return at most 100 each.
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

/** The production port, with its dependencies loaded on first use. */
export const desktopSharedArtifactsPort: AgentSharedArtifactsPort<CanopyInjectedToolRuntime> =
  {
    republish: async (request, idempotencyKey, call) =>
      (await productionPort()).republish(request, idempotencyKey, call),
    publish: async (request, idempotencyKey, call) =>
      (await productionPort()).publish(request, idempotencyKey, call),
    listAudiences: async (call) => (await productionPort()).listAudiences(call),
  };
