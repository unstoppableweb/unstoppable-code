import {
  MAX_SHARED_ARTIFACT_AUTOMATION_LABEL_LENGTH,
  SHARED_ARTIFACT_AUTO_UPDATE_FAILURE_CODES,
  SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
  type SharedArtifactAutoUpdateFailureCode,
} from '@canopy/protocol/shared-artifacts';
import type { SharedArtifactRepublishGrant } from '@canopy/protocol/canopy-core';
import type {
  AutomationArtifactRepublishBinding,
  AutomationArtifactRepublishFailure,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  requireSharedArtifactAccount,
  type SharedArtifactAccount,
} from '../shared-artifacts/gate';
import {
  createSharedArtifactHostedClient,
  SharedArtifactHostedError,
  toSharedArtifactFailure,
  type SharedArtifactHostedClient,
} from '../shared-artifacts/hosted-client';

/**
 * A local automation's standing republish grant (CAN-8019,
 * docs/shared-artifacts.md#scheduled-republish-can-8019). The automations
 * service owns the binding on the activity and the pending revocations in
 * its file; this module holds the rules and the hosted calls, which run only
 * while the shared artifacts gate passes. Main is a client of the web core
 * here and holds no artifact authority.
 */

/** A revocation main still owes the server, kept in the automations file. */
export interface PendingGrantRevocation {
  readonly accountId: string;
  readonly artifactId: string;
  readonly grantId: string;
}

export interface ArtifactRepublishGrantDeps {
  /** The gate: rejects `capability_unavailable` when closed. */
  readonly requireAccount: () => Promise<SharedArtifactAccount>;
  readonly client: (
    account: SharedArtifactAccount,
  ) => SharedArtifactHostedClient;
  /**
   * Why the workflow a bound automation runs can't hold a grant from the
   * editor: an agent last wrote it, or its authorship can't be read. Null
   * when the person's save stands.
   */
  readonly workflowAuthorshipRefusal: (
    activity: Pick<ScheduledActivity, 'action'>,
  ) => Promise<WorkflowAuthorshipRefusal | null>;
  /**
   * The digest of the stored content of the user workflow `activity` runs,
   * recorded on the binding it gets (CAN-8220); undefined for an action
   * that runs no workflow, or content that can't be read.
   */
  readonly workflowContentHash: (
    activity: Pick<ScheduledActivity, 'action'>,
  ) => Promise<string | undefined>;
}

export const DEFAULT_ARTIFACT_REPUBLISH_GRANT_DEPS: ArtifactRepublishGrantDeps =
  {
    requireAccount: requireSharedArtifactAccount,
    client: (account) => createSharedArtifactHostedClient(account.credentials),
    workflowAuthorshipRefusal: async (activity) => {
      const { isPipelineLocalMetadataReadable, readPipelineLocalMetadata } =
        await import('../pipelines/pipeline-local-metadata-store');
      return workflowAuthorshipRefusal(
        activity,
        isPipelineLocalMetadataReadable(),
        readPipelineLocalMetadata,
      );
    },
    workflowContentHash: async ({ action }) => {
      if (action.type !== 'worktree_pipeline') return undefined;
      const { userPipelineContentHash } =
        await import('../pipelines/pipeline-person-approval');
      return userPipelineContentHash(action.pipelineId) ?? undefined;
    },
  };

/** The CAN-7228 authorship markers a workflow's local metadata holds. */
export interface WorkflowAuthorshipMarkers {
  readonly agentAuthor?: unknown;
  readonly personAuthoredAt?: string;
  /** The digest of the content the person saved at `personAuthoredAt`. */
  readonly personAuthoredContentHash?: string;
}

/** Why a workflow's authorship refuses a grant: the editor's failure codes. */
type WorkflowAuthorshipRefusal = SharedArtifactAutoUpdateFailureCode;

type ReadWorkflowAuthorship = (locator: {
  type: 'stored';
  source: 'user';
  value: string;
}) => WorkflowAuthorshipMarkers;

/** The digest of a user workflow's stored content, or null when unreadable. */
type ReadWorkflowContentHash = (pipelineId: string) => string | null;

/**
 * Why the user workflow a bound automation runs can't be trusted as the
 * person's setup, or null when it can: an agent's write records its marker
 * and clears the person's, and a person's later save records theirs again.
 * Any agent marker refuses, even beside a person's stamp, as
 * `personTakeoverHolds` reads them (CAN-8220). An unreadable metadata store
 * is no proof either way, so it refuses too (fail closed), under its own
 * code so the editor can say so. Actions that run no user workflow answer
 * null; eligibility already refuses every other workflow source.
 */
export function workflowAuthorshipRefusal(
  activity: Pick<ScheduledActivity, 'action'>,
  metadataReadable: boolean,
  readMetadata: ReadWorkflowAuthorship,
): WorkflowAuthorshipRefusal | null {
  const { action } = activity;
  if (action.type !== 'worktree_pipeline') return null;
  return markerRefusal(metadataReadable, () =>
    readMetadata(userWorkflowLocator(action.pipelineId)),
  ).refusal;
}

/**
 * Whether the republish port refuses a bound automation's run for the
 * workflow it runs (CAN-8220): its markers refuse it, or its stored content
 * is neither what the person bound (`workflowContentHash`) nor what they
 * last saved in the editor (`personAuthoredContentHash`). A write that left
 * no marker, such as an edit of the file on disk, therefore ends the grant
 * until the person saves the workflow or the automation's choice again.
 * Content that can't be read refuses (fail closed); a binding made before
 * the snapshot holds only for the person's last save.
 */
export function isWorkflowRefusedForRun(
  activity: Pick<ScheduledActivity, 'action' | 'artifactRepublish'>,
  metadataReadable: boolean,
  readMetadata: ReadWorkflowAuthorship,
  readContentHash: ReadWorkflowContentHash,
): boolean {
  const { action } = activity;
  if (action.type !== 'worktree_pipeline') return false;
  const { refusal, markers } = markerRefusal(metadataReadable, () =>
    readMetadata(userWorkflowLocator(action.pipelineId)),
  );
  if (refusal !== null) return true;
  const current = readContentHash(action.pipelineId);
  if (current === null) return true;
  return (
    activity.artifactRepublish?.workflowContentHash !== current &&
    markers.personAuthoredContentHash !== current
  );
}

function userWorkflowLocator(pipelineId: string): {
  type: 'stored';
  source: 'user';
  value: string;
} {
  return { type: 'stored', source: 'user', value: pipelineId };
}

/**
 * The refusal a user workflow's markers give, read once, with the markers.
 * An unreadable store refuses without reading; any agent marker refuses,
 * even beside a person's stamp.
 */
function markerRefusal(
  metadataReadable: boolean,
  read: () => WorkflowAuthorshipMarkers,
): {
  readonly refusal: WorkflowAuthorshipRefusal | null;
  readonly markers: WorkflowAuthorshipMarkers;
} {
  if (!metadataReadable)
    return {
      refusal:
        SHARED_ARTIFACT_AUTO_UPDATE_FAILURE_CODES.workflowAuthorshipUnreadable,
      markers: {},
    };
  const markers = read();
  return {
    refusal:
      markers.agentAuthor !== undefined
        ? SHARED_ARTIFACT_AUTO_UPDATE_FAILURE_CODES.workflowAgentWritten
        : null,
    markers,
  };
}

/**
 * Actions whose runs can republish: the native chat automations and the
 * pipeline action a chat automation converts to. Orchestrator automations
 * (`app_advisor_prompt`) have no project chat to resolve a source in (A7).
 */
const ELIGIBLE_ACTION_TYPES: ReadonlySet<string> = new Set([
  'worktree_prompt',
  'standalone_prompt',
  'worktree_session_prompt',
  'worktree_pipeline',
]);

/**
 * Whether `activity` may hold a binding: a local automation of an eligible
 * kind. A workflow automation qualifies only for a workflow saved in this
 * app (`pipelineSource: 'user'`), the one source whose authorship markers
 * say who last wrote it; a project pipeline is a file any agent in the
 * worktree can rewrite unmarked, and shared, curated and bundled workflows
 * are written elsewhere.
 */
export function isArtifactRepublishEligible(
  activity: Pick<ScheduledActivity, 'action' | 'executionLocation'>,
): boolean {
  const { action } = activity;
  return (
    ELIGIBLE_ACTION_TYPES.has(action.type) &&
    (action.type !== 'worktree_pipeline' || action.pipelineSource === 'user') &&
    (activity.executionLocation === undefined ||
      activity.executionLocation === 'local')
  );
}

/** The label a grant carries: the automation's name, trimmed to the bound. */
export function artifactRepublishGrantLabel(name: string): string {
  return name.trim().slice(0, MAX_SHARED_ARTIFACT_AUTOMATION_LABEL_LENGTH);
}

export function isArtifactRepublishBinding(
  value: unknown,
): value is AutomationArtifactRepublishBinding {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const record: Record<string, unknown> = { ...value };
  return (
    record.version === 1 &&
    typeof record.accountId === 'string' &&
    record.accountId.length > 0 &&
    typeof record.artifactId === 'string' &&
    record.artifactId.length > 0 &&
    typeof record.grantId === 'string' &&
    record.grantId.length > 0 &&
    typeof record.artifactTitle === 'string' &&
    (record.refusedAt === undefined || typeof record.refusedAt === 'string') &&
    (record.reselectionRequired === undefined ||
      (record.reselectionRequired === true &&
        typeof record.refusedAt === 'string')) &&
    (record.workflowContentHash === undefined ||
      typeof record.workflowContentHash === 'string')
  );
}

export function isPendingGrantRevocation(
  value: unknown,
): value is PendingGrantRevocation {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const record: Record<string, unknown> = { ...value };
  return (
    typeof record.accountId === 'string' &&
    typeof record.artifactId === 'string' &&
    typeof record.grantId === 'string'
  );
}

/** Each binding's grant, by grant id. */
export function grantsOf(
  activities: readonly ScheduledActivity[],
): Map<string, PendingGrantRevocation> {
  const grants = new Map<string, PendingGrantRevocation>();
  for (const activity of activities) {
    const binding = activity.artifactRepublish;
    if (binding)
      grants.set(binding.grantId, {
        accountId: binding.accountId,
        artifactId: binding.artifactId,
        grantId: binding.grantId,
      });
  }
  return grants;
}

/**
 * The pending list after a write (A6): every grant a previous write bound
 * that this one no longer binds is owed a revocation, deduplicated by grant
 * id, recorded in the same file write as the binding's removal.
 */
export function withDroppedGrants(
  pending: readonly PendingGrantRevocation[],
  before: ReadonlyMap<string, PendingGrantRevocation>,
  after: ReadonlyMap<string, PendingGrantRevocation>,
): PendingGrantRevocation[] {
  const next = new Map(pending.map((entry) => [entry.grantId, entry]));
  for (const [grantId, grant] of before)
    if (!after.has(grantId) && !next.has(grantId)) next.set(grantId, grant);
  // A grant bound again (D5 returned it) is no longer owed a revocation.
  for (const grantId of after.keys()) next.delete(grantId);
  return [...next.values()];
}

interface GrantRevocationAttempt {
  readonly id: string;
  readonly accountId: string;
}

export type GrantIssueOutcome =
  | {
      readonly ok: true;
      readonly binding: AutomationArtifactRepublishBinding;
      readonly revocation?: GrantRevocationAttempt;
    }
  | {
      readonly ok: false;
      readonly failure: AutomationArtifactRepublishFailure;
      readonly revocation?: GrantRevocationAttempt;
      readonly preparationFailed?: true;
    };

function failureOf(error: unknown): AutomationArtifactRepublishFailure {
  const failure = toSharedArtifactFailure(error);
  return failure.code === undefined
    ? { kind: failure.kind }
    : { kind: failure.kind, code: failure.code };
}

/**
 * Creates (or, under D5, returns) the signed-in account's grant for this
 * automation and artifact. The keys derive from the activity, the artifact
 * and a nonce minted once per save, so a save's own retry replays.
 */
export async function issueArtifactRepublishGrant(
  deps: ArtifactRepublishGrantDeps,
  input: {
    readonly activityId: string;
    readonly name: string;
    readonly artifactId: string;
    readonly nonce: string;
    readonly accountId: string;
    /** The workflow content the binding is for (CAN-8220). */
    readonly workflowContentHash: string | undefined;
    readonly prepareGrantReplacement: (
      grant: GrantRevocationAttempt,
    ) => Promise<boolean>;
  },
): Promise<GrantIssueOutcome> {
  let revocation: GrantRevocationAttempt | undefined;
  try {
    const account = await deps.requireAccount();
    if (account.accountId !== input.accountId)
      return { ok: false, failure: { kind: 'capability_unavailable' } };
    const client = deps.client(account);
    const { artifact } = await client.get({ artifactId: input.artifactId });
    const label = artifactRepublishGrantLabel(input.name);
    const key = `automation-grant:${input.activityId}:${input.artifactId}:${input.nonce}`;
    const create = (suffix: string): Promise<SharedArtifactRepublishGrant> =>
      client.grantCreate({
        artifactId: input.artifactId,
        automation: { id: input.activityId, label },
        _meta: { idempotencyKey: `${key}${suffix}` },
      });
    let grant = await create(':create');
    // A5: D5 returned this automation's active grant with its old label (a
    // rename). The label is fixed at creation, so revoke it, then create.
    if (grant.automation.label !== label) {
      const previous = { id: grant.id, accountId: account.accountId };
      let prepared: boolean;
      try {
        prepared = await input.prepareGrantReplacement(previous);
      } catch (error) {
        return {
          ok: false,
          failure: failureOf(error),
          preparationFailed: true,
        };
      }
      if (!prepared)
        return {
          ok: false,
          failure: {
            kind: 'failed_precondition',
            code: SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
          },
        };
      revocation = previous;
      await client.grantRevoke({
        artifactId: input.artifactId,
        grantId: grant.id,
        _meta: { idempotencyKey: `${key}:revoke` },
      });
      grant = await create(':reissue');
    }
    return {
      ok: true,
      ...(revocation ? { revocation } : {}),
      binding: {
        version: 1,
        accountId: account.accountId,
        artifactId: input.artifactId,
        grantId: grant.id,
        artifactTitle: artifact.title,
        ...(input.workflowContentHash === undefined
          ? {}
          : { workflowContentHash: input.workflowContentHash }),
      },
    };
  } catch (error) {
    return {
      ok: false,
      failure: failureOf(error),
      ...(revocation ? { revocation } : {}),
    };
  }
}

/** What a revocation attempt means for its pending entry. */
export type GrantRevokeOutcome = 'done' | 'keep';

/**
 * Revokes one pending grant when its account is the signed-in one. Success,
 * `not_found` and `grantRequired` are final ('done'); a closed gate, another
 * account or any other failure keeps the entry for a later retry.
 */
export async function revokeArtifactRepublishGrant(
  deps: ArtifactRepublishGrantDeps,
  entry: PendingGrantRevocation,
): Promise<GrantRevokeOutcome> {
  let account: SharedArtifactAccount;
  try {
    account = await deps.requireAccount();
  } catch {
    return 'keep';
  }
  if (account.accountId !== entry.accountId) return 'keep';
  try {
    await deps.client(account).grantRevoke({
      artifactId: entry.artifactId,
      grantId: entry.grantId,
      _meta: { idempotencyKey: `automation-grant-revoke:${entry.grantId}` },
    });
    return 'done';
  } catch (error) {
    if (
      error instanceof SharedArtifactHostedError &&
      (error.kind === 'not_found' ||
        error.code === 'core.sharedArtifact.grantRequired')
    )
      return 'done';
    return 'keep';
  }
}
