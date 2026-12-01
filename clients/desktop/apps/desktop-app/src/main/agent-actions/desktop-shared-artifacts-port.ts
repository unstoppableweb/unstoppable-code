import { createHash } from 'node:crypto';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import type {
  AgentSharedArtifactRepublishRequest,
  AgentSharedArtifactsPort,
  SharedArtifactRepublishOutcome,
  SharedArtifactRepublishRefusal,
} from '@canopy/agent-actions';
import { SHARED_ARTIFACT_ERROR_CODES } from '@canopy/protocol/canopy-core';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import type { WorktreeActionRuntime } from '../canopy-tools/worktree-actions';
import {
  isArtifactRepublishEligible,
  isWorkflowRefusedForRun,
} from '../automations/artifact-republish-grants';
import { SharedArtifactHostedError } from '../shared-artifacts/hosted-client';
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
 * 2. that local automation exists, can hold a binding, and has one, and the
 *    workflow it runs wasn't last written by an agent;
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
  /**
   * Whether the workflow a bound `worktree_pipeline` automation runs isn't
   * the person's setup: an agent wrote it (CAN-7228's markers), or its
   * content is neither what the person bound nor what they last saved
   * (CAN-8220). The person's grant never covers steps they didn't set up.
   */
  readonly workflowRefused: (activity: ScheduledActivity) => boolean;
  /** A pipeline agent step's execution, read from the store by its id. */
  readonly pipelineRun: (
    executionId: string,
  ) => Promise<PipelineRunIdentity | undefined>;
  /** The signed-in account while the shared artifacts gate passes, else null. */
  readonly signedInAccount: () => Promise<string | null>;
  /** Whether the calling chat is driven from another computer. */
  readonly drivenRemotely: (chatId: string) => boolean;
  readonly resolveSource: (
    source: AgentSharedArtifactRepublishRequest['source'],
    runtime: WorktreeActionRuntime,
  ) => Promise<
    | { readonly ok: true; readonly source: SharedArtifactSource }
    | { readonly ok: false }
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
}

const refused = (
  reason: SharedArtifactRepublishRefusal,
  page?: string,
): SharedArtifactRepublishOutcome =>
  page === undefined
    ? { status: 'refused', reason }
    : { status: 'refused', reason, page };

/** The publisher's key: bounded, printable, derived from the action's key. */
function publisherKey(idempotencyKey: string): string {
  return `sa-republish:${createHash('sha256').update(idempotencyKey).digest('hex')}`;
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
      // The person's grant never covers a workflow they didn't set up. Only
      // after the account match (CAN-8220), so another account's run never
      // marks the binding: then the editor shows updates stopped.
      if (deps.workflowRefused(activity)) {
        await deps
          .markRefused(automationId, binding.grantId)
          .catch(() => undefined);
        return refused('grantRequired');
      }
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
  };
}

let defaultPort: AgentSharedArtifactsPort<CanopyInjectedToolRuntime> | null =
  null;

/** The production port, with its dependencies loaded on first use. */
export const desktopSharedArtifactsPort: AgentSharedArtifactsPort<CanopyInjectedToolRuntime> =
  {
    republish: async (request, idempotencyKey, call) => {
      if (!defaultPort) {
        const [
          { getAutomationsService },
          { sharedArtifactsFlagEnabled },
          { signedInAccountId },
          { interfaceToolAudience },
          { resolveArtifactAgentSource },
          { createSharedArtifactPublisher },
          { readStoredPipelineExecution },
          { isPipelineLocalMetadataReadable, readPipelineLocalMetadata },
          { userPipelineContentHash },
        ] = await Promise.all([
          import('../automations/service'),
          import('../shared-artifacts/gate'),
          import('../ipc/cloud-chats'),
          import('../agents/interface-tool-binding'),
          import('../canopy-tools/sharing-runtime'),
          import('../shared-artifacts/publish'),
          import('../pipelines/pipeline-worker-host'),
          import('../pipelines/pipeline-local-metadata-store'),
          import('../pipelines/pipeline-person-approval'),
        ]);
        const publisher = createSharedArtifactPublisher();
        defaultPort = createDesktopSharedArtifactsPort({
          findActivity: (id) =>
            getAutomationsService().findActivityForBackgroundAuthorization(id),
          workflowRefused: (activity) =>
            isWorkflowRefusedForRun(
              activity,
              isPipelineLocalMetadataReadable(),
              readPipelineLocalMetadata,
              userPipelineContentHash,
            ),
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
            if (!sharedArtifactsFlagEnabled()) return null;
            try {
              return await signedInAccountId();
            } catch {
              return null;
            }
          },
          drivenRemotely: (chatId) =>
            interfaceToolAudience(chatId) !== undefined,
          resolveSource: async (source, runtime) => {
            const resolved = await resolveArtifactAgentSource(source, runtime);
            return resolved.ok
              ? { ok: true, source: resolved.source }
              : { ok: false };
          },
          publisher: () => publisher,
          markRefused: (id, grantId) =>
            getAutomationsService().markArtifactRepublishRefused(id, grantId),
          recordPublished: (id, grantId, title) =>
            getAutomationsService().recordArtifactRepublishPublished(
              id,
              grantId,
              title,
            ),
        });
      }
      return defaultPort.republish(request, idempotencyKey, call);
    },
  };
