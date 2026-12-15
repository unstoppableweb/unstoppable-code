import { WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS } from '@/lib/web-core/catalogs/recommended-connectors';
import { WEB_CORE_CHAT_HISTORY_OPERATIONS } from './chat-history';
import { WEB_CORE_MEMORY_WRITE_OPERATIONS } from './memory-writes';
import { WEB_CORE_MEMORY_READ_OPERATIONS } from './memory-reads';
import { CORE_WORKSPACE_PLUGINS_UPDATE_ADD_MCP_ACCOUNT_REVISION } from '@canopy/protocol/canopy-core';
import {
  MEMORY_READ_SCHEMA_REVISION,
  MEMORY_CHAT_READ_SCHEMA_REVISION,
} from '@canopy/protocol/canopy-core';
import { WEB_CORE_CLOUD_MEMORY_CONSENT_OPERATIONS } from '@/lib/web-core/cloud-memory-consent';
import { WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS } from '@/lib/web-core/integration-credentials';
import { WEB_CORE_PROVIDER_KEY_OPERATIONS } from '@/lib/web-core/provider-keys';
// ---------------------------------------------------------------------------
// What the web core serves, and to whom (CAN-4155).
//
// `webCoreGrants` is the one source of a principal's grants; CAN-4156 and
// CAN-4157 extend it rather than add another. An operation is listed when the
// web core serves it, the grants reach it and its availability predicate (if
// any) holds for the session, or with `includeUnavailable` when not,
// mirroring the daemon's `effectiveRuntimeOperations`.
// ---------------------------------------------------------------------------

import {
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  type CanopyOperationDefinition,
  type CanopyStreamDefinition,
  type CoreRuntimeManifestOperation,
  CORE_APPROVAL_REQUEST_LIST_DEFERRED_REVISION,
  CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
  CORE_ARTIFACT_LIST_ORIGIN_REVISION,
  CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
  CORE_CHAT_CREATE_SCHEMA_REVISION,
  CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION,
  CORE_CHAT_LIVE_EVENTS_SCHEMA_REVISION,
  CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION,
  CORE_CHAT_QUEUE_ENTRY_FORCE_SEND_NOW_REVISION,
  CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
  CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
  CORE_CHAT_DELETE_TAB_SCOPE_REVISION,
  CORE_CHAT_FORK_SCHEMA_REVISION,
  CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION,
  CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION,
  CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION,
  CORE_WORKSPACE_GET_SCHEMA_REVISION,
  CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION,
  CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
  CORE_INTEGRATION_HOST_GRANT,
  CORE_INTEGRATION_PROVIDER_KEY_GRANT,
  FEEDBACK_GRANTS,
  LIVE_SHARE_OWNER_GRANT,
  LIVE_SHARE_VIEWER_GRANT,
  ORG_TRANSCRIPTS_GRANT,
  PIPELINE_SCHEDULE_FIRED_THROUGH_REVISION,
  SHARED_ARTIFACT_GRANTS,
  SHARED_WITH_ME_TASK_REVISION,
  SHARING_READ_GRANT,
  VOICE_SPEECH_GRANT,
  VOICE_TURN_GRANT,
  SLACK_INTEREST_PROFILE_GRANT,
  WORKER_GIT_COMMIT_SCHEMA_REVISION,
  WORKER_GIT_DIFF_SCHEMA_REVISION,
} from '@canopy/protocol/canopy-core';
import { WEB_CORE_ARCHIVE_OPERATIONS } from '@/lib/web-core/archive';
import { WEB_CORE_ARTIFACT_OPERATIONS } from '@/lib/web-core/artifacts';
import { WEB_CORE_ARTIFACT_UPLOAD_OPERATIONS } from '@/lib/web-core/artifact-uploads';
import { WEB_CORE_CHAT_EVENT_OPERATIONS } from '@/lib/web-core/chat-events';
import { WEB_CORE_CHAT_LIVE_OPERATIONS } from '@/lib/web-core/chat-live';
import { WEB_CORE_CHAT_TASK_EVENT_OPERATIONS } from '@/lib/web-core/chat-task-events';
import { WEB_CORE_CHAT_TASK_OPERATIONS } from '@/lib/web-core/chat-tasks';
import { WEB_CORE_CHAT_ATTACHMENT_OPERATIONS } from '@/lib/web-core/chat-attachments';
import { WEB_CORE_CHAT_AGENT_TASK_OPERATIONS } from '@/lib/web-core/chat-agent-tasks';
import { WEB_CORE_CHAT_HANDLERS } from '@/lib/web-core/chat';
import { WEB_CORE_CONVERSATION_PAGE_OPERATIONS } from '@/lib/web-core/conversation-page';
import { WEB_CORE_CLOUD_PIPELINE_RUN_OPERATIONS } from '@/lib/web-core/cloud-pipeline-runs';
import { WEB_CORE_CLOUD_MODEL_OPERATIONS } from '@/lib/web-core/cloud-model-operations';
import { WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS } from '@/lib/web-core/cloud-environment-operations';
import { WEB_CORE_MANAGED_DELEGATION_OPERATIONS } from '@/lib/web-core/managed-delegation-operations';
import { WEB_CORE_PIPELINE_SCHEDULE_OPERATIONS } from '@/lib/web-core/pipeline-schedules';
import { WEB_CORE_MCP_HOST_OPERATIONS } from '@/lib/web-core/mcp-host-requests';
import { WEB_CORE_MCP_SCOPE_ACCOUNT_OPERATIONS } from '@/lib/web-core/mcp-scope-accounts';
import type { WebCoreAuth, WebCoreSession } from '@/lib/web-core/connections';
import { WEB_CORE_PIPELINE_DEFINITION_OPERATIONS } from '@/lib/web-core/pipeline-definitions';
import { WEB_CORE_PUBLICATION_OPERATIONS } from '@/lib/web-core/publication-operations';
import { WEB_CORE_WORKSPACE_TEMPLATE_SHARE_OPERATIONS } from '@/lib/web-core/workspace-template-share';
import { WEB_CORE_EVENT_OPERATIONS } from '@/lib/web-core/events';
import { WEB_CORE_FEATURE_FLAG_OPERATIONS } from '@/lib/web-core/feature-flags';
import { WEB_CORE_FILE_WRITE_OPERATIONS } from '@/lib/web-core/file-writes';
import { WEB_CORE_FILE_OPERATIONS } from '@/lib/web-core/files';
import { WEB_CORE_GIT_OPERATIONS } from '@/lib/web-core/git';
import { WEB_CORE_GIT_SYNC_OPERATIONS } from '@/lib/web-core/git-sync';
import { WEB_CORE_INTERACTION_OPERATIONS } from '@/lib/web-core/interactions';
import { WEB_CORE_CHAT_SECRET_OPERATIONS } from '@/lib/web-core/chat-secrets';
import { WEB_CORE_CHAT_TURN_AUTHOR_OPERATIONS } from '@/lib/web-core/chat-turn-authors';
import {
  WEB_CORE_COST_CHAT_DETAILS,
  WEB_CORE_COST_OPERATIONS,
} from '@/lib/web-core/cost';
import { WEB_CORE_BOT_OPERATIONS } from '@/lib/web-core/bots';
import { WEB_CORE_CLOUD_RUN_COST_OPERATIONS } from '@/lib/web-core/cloud-run-cost';
import { WEB_CORE_PULL_REQUEST_REVIEW_OPERATIONS } from '@/lib/web-core/pull-request-reviews';
import { WEB_CORE_ORGANIZATION_TRANSCRIPT_OPERATIONS } from '@/lib/web-core/organization-transcripts';
import { WEB_CORE_SHARING_OPERATIONS } from '@/lib/web-core/sharing';
import { WEB_CORE_LIVE_SHARE_OPERATIONS } from '@/lib/web-core/live-share';
import { WEB_CORE_SHARED_ARTIFACT_OPERATIONS } from '@/lib/web-core/shared-artifacts';
import { WEB_CORE_VOICE_TURN_OPERATIONS } from '@/lib/web-core/voice-turn-credentials';
import { WEB_CORE_VOICE_SPEECH_OPERATIONS } from '@/lib/web-core/voice-speech';
import { WEB_CORE_SLACK_INTEREST_PROFILE_OPERATIONS } from '@/lib/web-core/slack-interest-profile';
import { WEB_CORE_FEEDBACK_OPERATIONS } from '@/lib/web-core/feedback';
import { WEB_CORE_OPERATION_OPERATIONS } from '@/lib/web-core/operation-get';
import { WEB_CORE_PULL_REQUEST_OPERATIONS } from '@/lib/web-core/pull-requests';
import type { WebCoreDomainOperation } from '@/lib/web-core/operations';
import { WEB_CORE_SCRIPT_OPERATIONS } from '@/lib/web-core/scripts';
import { WEB_CORE_TERMINAL_ATTACH_OPERATIONS } from '@/lib/web-core/terminal-attach';
import { WEB_CORE_TERMINAL_OPERATIONS } from '@/lib/web-core/terminals';
import {
  WEB_CORE_TRANSCRIPT_OPERATIONS,
  WEB_CORE_TRANSCRIPT_PAGE_DETAILS,
} from '@/lib/web-core/transcript';
import { WEB_CORE_CATALOG_HANDLERS } from '@/lib/web-core/catalogs/operations';
import { WEB_CORE_WORKSPACE_COMMAND_OPERATIONS } from '@/lib/web-core/workspace-commands';
import { WEB_CORE_WORKSPACE_COMBINE_OPERATIONS } from '@/lib/web-core/workspace-combine';
import { WEB_CORE_WORKSPACE_LIFECYCLE_OPERATIONS } from '@/lib/web-core/workspace-lifecycle';
import { WEB_CORE_WORKSPACE_REORDER_OPERATIONS } from '@/lib/web-core/workspace-reorder';
import { WEB_CORE_WORKSPACE_OPERATIONS } from '@/lib/web-core/workspaces';
import { WEB_CORE_WORKTREE_RECOVERY_OPERATIONS } from '@/lib/web-core/worktree-recovery';
import { WEB_CORE_CATALOG_WRITE_HANDLERS } from '@/lib/web-core/catalogs/selection-update';
import { WEB_CORE_CATALOG_MARKETPLACE_HANDLERS } from '@/lib/web-core/catalogs/marketplaces';
import { WEB_CORE_CAPABILITY_SETUP_HANDLERS } from '@/lib/web-core/catalogs/capability-setup';
import {
  WEB_CORE_ORGANIZATION_CONNECTION_HANDLERS,
  WEB_CORE_SHARED_CONNECTION_HANDLERS,
} from '@/lib/web-core/shared-connections';

interface Served {
  readonly definition: CanopyOperationDefinition | CanopyStreamDefinition;
  /** Absent means available; it narrows what the grants reach. */
  readonly available?: WebCoreDomainOperation['available'];
  /** Unavailable to every session; no predicate runs. */
  readonly refusal?: WebCoreDomainOperation['refusal'];
}

/** The transport operations; the handshake itself is not a manifest entry. */
const SERVED: Readonly<Record<string, Served>> = {
  'core.client.lease.acquire': {
    definition:
      CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.acquire'],
  },
  'core.client.lease.release': {
    definition:
      CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.release'],
  },
  'core.client.lease.renew': {
    definition:
      CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.renew'],
  },
  'core.runtime.manifest.get': {
    definition: CORE_TRANSPORT_QUERY_DEFINITIONS['core.runtime.manifest.get'],
  },
};

/**
 * Domain operations by method, which `serve` dispatches once its gate
 * commits. Each domain's file exports its map and adds one line here.
 */
export const WEB_CORE_HANDLERS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  ...WEB_CORE_MEMORY_READ_OPERATIONS,
  ...WEB_CORE_CHAT_HISTORY_OPERATIONS,
  ...WEB_CORE_MEMORY_WRITE_OPERATIONS,
  ...WEB_CORE_CLOUD_MEMORY_CONSENT_OPERATIONS,
  ...WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS,
  // Behind the provider-keys flag through each operation's `available`.
  ...WEB_CORE_PROVIDER_KEY_OPERATIONS,
  ...WEB_CORE_CATALOG_HANDLERS,
  ...WEB_CORE_CHAT_HANDLERS,
  ...WEB_CORE_CONVERSATION_PAGE_OPERATIONS,
  ...WEB_CORE_CHAT_EVENT_OPERATIONS,
  ...WEB_CORE_CHAT_LIVE_OPERATIONS,
  ...WEB_CORE_CHAT_TASK_OPERATIONS,
  ...WEB_CORE_CHAT_TASK_EVENT_OPERATIONS,
  ...WEB_CORE_CHAT_ATTACHMENT_OPERATIONS,
  ...WEB_CORE_CHAT_AGENT_TASK_OPERATIONS,
  ...WEB_CORE_WORKSPACE_OPERATIONS,
  ...WEB_CORE_WORKSPACE_COMMAND_OPERATIONS,
  ...WEB_CORE_WORKSPACE_LIFECYCLE_OPERATIONS,
  ...WEB_CORE_WORKSPACE_REORDER_OPERATIONS,
  ...WEB_CORE_WORKSPACE_COMBINE_OPERATIONS,
  ...WEB_CORE_WORKTREE_RECOVERY_OPERATIONS,
  ...WEB_CORE_ARCHIVE_OPERATIONS,
  ...WEB_CORE_OPERATION_OPERATIONS,
  ...WEB_CORE_GIT_OPERATIONS,
  ...WEB_CORE_GIT_SYNC_OPERATIONS,
  ...WEB_CORE_PULL_REQUEST_OPERATIONS,
  ...WEB_CORE_TRANSCRIPT_OPERATIONS,
  ...WEB_CORE_EVENT_OPERATIONS,
  ...WEB_CORE_FEATURE_FLAG_OPERATIONS,
  ...WEB_CORE_FILE_OPERATIONS,
  ...WEB_CORE_FILE_WRITE_OPERATIONS,
  ...WEB_CORE_ARTIFACT_OPERATIONS,
  ...WEB_CORE_ARTIFACT_UPLOAD_OPERATIONS,
  ...WEB_CORE_CATALOG_WRITE_HANDLERS,
  ...WEB_CORE_CATALOG_MARKETPLACE_HANDLERS,
  // Organization defaults and project setups (CAN-6236); signed-in users,
  // each call rechecking membership and project access (capability-setup.ts).
  ...WEB_CORE_CAPABILITY_SETUP_HANDLERS,
  ...WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS,
  // Shared connection claims (CAN-6243); signed-in desktop keys only, each
  // call rechecking the person's project grant (shared-connections.ts).
  ...WEB_CORE_SHARED_CONNECTION_HANDLERS,
  // The organization's connections (CAN-6245); owners and admins only, each
  // call rechecking the role (organization-connections.ts).
  ...WEB_CORE_ORGANIZATION_CONNECTION_HANDLERS,
  ...WEB_CORE_INTERACTION_OPERATIONS,
  ...WEB_CORE_CHAT_SECRET_OPERATIONS,
  ...WEB_CORE_CHAT_TURN_AUTHOR_OPERATIONS,
  ...WEB_CORE_TERMINAL_OPERATIONS,
  ...WEB_CORE_TERMINAL_ATTACH_OPERATIONS,
  ...WEB_CORE_SCRIPT_OPERATIONS,
  ...WEB_CORE_CLOUD_PIPELINE_RUN_OPERATIONS,
  ...WEB_CORE_CLOUD_MODEL_OPERATIONS,
  ...WEB_CORE_PIPELINE_SCHEDULE_OPERATIONS,
  // Desktop-key connections only (CAN-6176).
  ...WEB_CORE_MCP_HOST_OPERATIONS,
  // The person's "All projects" accounts (CAN-7661); a signed-in browser or
  // desktop key only. No client calls it yet.
  ...WEB_CORE_MCP_SCOPE_ACCOUNT_OPERATIONS,
  ...WEB_CORE_PIPELINE_DEFINITION_OPERATIONS,
  ...WEB_CORE_PUBLICATION_OPERATIONS,
  ...WEB_CORE_WORKSPACE_TEMPLATE_SHARE_OPERATIONS,
  ...WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS,
  ...WEB_CORE_MANAGED_DELEGATION_OPERATIONS,
  ...WEB_CORE_COST_OPERATIONS,
  ...WEB_CORE_BOT_OPERATIONS,
  ...WEB_CORE_CLOUD_RUN_COST_OPERATIONS,
  // Packaged code reviews posted as the GitHub App, behind
  // `canopy-github-app-reviews` (pull-request-reviews.ts).
  ...WEB_CORE_PULL_REQUEST_REVIEW_OPERATIONS,
  // Organization owners only, behind `canopy-web-organization-transcript-browser-enabled`
  // through each operation's `available`; every call reauthorizes.
  ...WEB_CORE_ORGANIZATION_TRANSCRIPT_OPERATIONS,
  // Browser sessions only; no flag beyond the connection route's, since the
  // REST lists they mirror have none. Every call reauthorizes membership.
  ...WEB_CORE_SHARING_OPERATIONS,
  // Live share (CAN-10166): desktop keys only through `available`; the owner
  // operations also behind `canopy-live-share` for the owner. Every call
  // reauthorizes the share's owner or the grant's recipient.
  ...WEB_CORE_LIVE_SHARE_OPERATIONS,
  // Active, signed-in browser and desktop-key sessions through each
  // operation's `available`; every call reauthorizes (CAN-8016).
  ...WEB_CORE_SHARED_ARTIFACT_OPERATIONS,
  // Desktop keys only, behind `canopy-shared-phone-voice-calls` and the TURN
  // host and secret through `available` (voice-turn-credentials.ts).
  ...WEB_CORE_VOICE_TURN_OPERATIONS,
  // Desktop keys only, behind `canopy-billing-enabled` and the gateway key
  // through `available` (voice-speech.ts).
  ...WEB_CORE_VOICE_SPEECH_OPERATIONS,
  // Desktop keys only, while Slack is configured, through `available`
  // (slack-interest-profile.ts, CAN-9803).
  ...WEB_CORE_SLACK_INTEREST_PROFILE_OPERATIONS,
  // A person's own turn and memory feedback (CAN-4171 B3c); signed-in
  // browser sessions and desktop keys through `available` (feedback.ts).
  ...WEB_CORE_FEEDBACK_OPERATIONS,
};

// Read per call, so a test can register fixture operations.
function served(): [string, Served][] {
  return [...Object.entries(SERVED), ...Object.entries(WEB_CORE_HANDLERS)];
}

/**
 * The retry a transient refusal of `method` offers: the same key for a keyed
 * operation, whose error schema takes no other; never for one that is not
 * idempotent (a terminal write), which must not run twice; the same request
 * otherwise.
 */
export function webCoreRetryAfterTransient(method: string): {
  readonly kind: 'same_idempotency_key' | 'same_request' | 'never';
} {
  const idempotency = served().find(([name]) => name === method)?.[1].definition
    .idempotency;
  if (idempotency === 'keyed') return { kind: 'same_idempotency_key' };
  return idempotency === 'none' ? { kind: 'never' } : { kind: 'same_request' };
}

/**
 * Signed-in users only; guests and service accounts never get a principal.
 * `core.integration.host` (reach-back, CAN-6176) is for a connection opened
 * with a desktop key alone, never a browser session: only the owning desktop
 * receives and answers its cloud chats' MCP requests.
 */
export function webCoreGrants(
  principalId: string,
  auth?: WebCoreAuth,
): ReadonlySet<string> {
  return new Set(
    principalId.startsWith('user:')
      ? [
          ...(auth?.kind === 'desktop-key'
            ? [CORE_INTEGRATION_HOST_GRANT]
            : []),
          'core.runtime.read',
          'core.integration.write',
          'core.client.manage',
          'core.catalog.read',
          'core.catalog.write',
          'core.config.read',
          // The caller's own core and both flags only (feature-flags.ts).
          'core.featureFlag.read',
          // Human browser consent only; never granted to agent sessions.
          'core.memory.consent',
          // A person's own provider keys: a browser session or desktop key,
          // never an agent session, so a secret never passes through an agent.
          ...(auth?.kind === 'browser' || auth?.kind === 'desktop-key'
            ? [CORE_INTEGRATION_PROVIDER_KEY_GRANT]
            : []),
          // Other people's transcripts: owners in a browser session or on a
          // desktop key, never an agent session (organization-transcripts.ts).
          ...(auth?.kind === 'browser' || auth?.kind === 'desktop-key'
            ? [ORG_TRANSCRIPTS_GRANT]
            : []),
          // The cloud chats shared with and by a person: a browser session
          // only, never a desktop key or an agent session (sharing.ts).
          ...(auth?.kind === 'browser' ? [SHARING_READ_GRANT] : []),
          // Live share: a desktop key only, the one host and viewer in v1,
          // never a browser or agent session (live-share.ts, CAN-10166).
          ...(auth?.kind === 'desktop-key'
            ? [LIVE_SHARE_OWNER_GRANT, LIVE_SHARE_VIEWER_GRANT]
            : []),
          // Shared artifacts: a browser session or desktop key, never an
          // agent session (shared-artifacts.ts). `moderate` protects nothing
          // alone: the takedown handler authorizes every call.
          ...(auth?.kind === 'browser' || auth?.kind === 'desktop-key'
            ? [
                SHARED_ARTIFACT_GRANTS.read,
                SHARED_ARTIFACT_GRANTS.write,
                SHARED_ARTIFACT_GRANTS.moderate,
              ]
            : []),
          // Phone call TURN credentials: a desktop key only, the one caller
          // (desktop main), never a browser or agent session
          // (voice-turn-credentials.ts).
          ...(auth?.kind === 'desktop-key' ? [VOICE_TURN_GRANT] : []),
          // Paid cloud speech: a desktop key only, the one caller (desktop
          // main), never a browser or agent session (voice-speech.ts).
          ...(auth?.kind === 'desktop-key' ? [VOICE_SPEECH_GRANT] : []),
          // A person's own turn and memory feedback: a browser session or
          // desktop key, never an agent session (feedback.ts, CAN-4171).
          ...(auth?.kind === 'browser' || auth?.kind === 'desktop-key'
            ? [FEEDBACK_GRANTS.read, FEEDBACK_GRANTS.write]
            : []),
          // A person's Slack interest profile: a desktop key only, the one
          // caller (desktop main), never a browser or agent session
          // (slack-interest-profile.ts, CAN-9803).
          ...(auth?.kind === 'desktop-key'
            ? [SLACK_INTEREST_PROFILE_GRANT]
            : []),
          ...(auth?.kind === 'agent-chat'
            ? ['core.memory.read', 'core.memory.write']
            : []),
          'core.chat.read',
          'core.chat.write',
          // Lookups are the caller's own records only (operation-get.ts).
          'core.operation.read',
          // Only the caller's own Add repository combines (CAN-5710) and
          // commits and pushes (CAN-5714).
          'core.operation.cancel',
          'core.workspace.read',
          'core.workspace.write',
          'core.worktree.read',
          'core.worktree.write',
          // The caller's own retained items only, each write rechecking the
          // owner under the item's lock (archive.ts).
          'core.archive.read',
          'core.archive.write',
          'worker.git.read',
          // The caller's own cloud worktrees only, each call rechecking the
          // owner (git-sync.ts).
          'worker.git.write',
          // Each call rechecks the worktree's owner (pull-requests.ts).
          'core.pullRequest.read',
          'core.pullRequest.write',
          'core.pullRequest.lifecycle.write',
          'core.events.read',
          'core.artifact.read',
          // The caller's own chats' attachments and workspaces' files only,
          // each call rechecking the owner (artifact-uploads.ts).
          'worker.artifact.read',
          'worker.artifact.write',
          // Each call rechecks the chat's own access (interactions.ts).
          'core.approval.read',
          'core.approval.respond',
          'worker.filesystem.read',
          'worker.filesystem.write',
          'worker.terminal.read',
          'worker.terminal.write',
          // Setup commands only, each call rechecking the worktree (scripts.ts).
          'worker.script.read',
          'worker.script.execute',
          // Cloud model preflight and saved choices only (CAN-6174), each
          // call rechecking the run owner and its definition read
          // (cloud-run-service.ts), and the curated and shared definitions
          // the caller may read (pipeline-definitions.ts, CAN-6341). Never
          // `core.pipeline.ownerRead`.
          'core.pipeline.read',
          'core.pipeline.write',
          // Cloud Environments (CAN-6215): each call rechecks the scope's
          // owner and the caller's role (cloud-environments.ts).
          'core.cloudEnvironment.read',
          'core.cloudEnvironment.write',
          // The caller's own cloud workflow schedules only, behind the cloud
          // pipelines flag (pipeline-schedules.ts).
          'core.pipeline.scheduleRead',
          'core.pipeline.scheduleWrite',
          // Only the caller's own plan shares; each call rechecks the creator
          // (publication-operations.ts).
          'core.publication.write',
          // The caller's own cloud runs only, behind the cloud pipelines
          // flag, each call rechecking the run owner (cloud-run-reads.ts).
          // Never `worker.pipeline.host`: only a run's owner settles its
          // host requests.
          'worker.pipeline.read',
          'worker.pipeline.write',
          // Managed delegation (CAN-6291), behind its rollout flag; each
          // call rechecks the chat's owner, and Core the delegation's tree
          // (managed-delegation-operations.ts, CAN-6301).
          'core.managedDelegation.read',
          'core.managedDelegation.control',
          // The caller's own cloud tasks' cost only, each call rechecking
          // the task's owner (cost.ts, CAN-6180), and the cost of the cloud
          // runs the caller may read, behind the cloud pipelines flag
          // (cloud-run-cost.ts, CAN-6881).
          'core.cost.read',
          // Reach the permanent availability refusal; Bots execute on desktop.
          'core.bots.read',
          'core.bots.write',
          'core.bots.placement.write',
          'core.bots.archive.write',
          'core.bots.monitors.write',
          'core.bots.sharedUpdates.read',
          'core.bots.sharedUpdates.write',
        ]
      : [],
  );
}

/** The operations whose availability predicate is false for `session`. */
export async function webCoreUnavailableOperations(
  session: WebCoreSession,
): Promise<ReadonlySet<string>> {
  const unavailable = await Promise.all(
    served().map(async ([name, { available, refusal }]) =>
      refusal !== undefined || (available && !(await available(session)))
        ? [name]
        : [],
    ),
  );
  return new Set(unavailable.flat());
}

/**
 * The minor schema revisions served above an operation's version 1 schemas
 * (protocol rule 5). A client asks for one only when it is advertised.
 */
export const WEB_CORE_SCHEMA_REVISIONS: Readonly<Record<string, number>> = {
  // The guarded account add for cloud workspaces (CAN-8460 Use here).
  'core.workspace.plugins.update':
    CORE_WORKSPACE_PLUGINS_UPDATE_ADD_MCP_ACCOUNT_REVISION,
  'core.memory.search': MEMORY_READ_SCHEMA_REVISION,
  'core.memory.chats.search': MEMORY_CHAT_READ_SCHEMA_REVISION,
  'core.memory.chats.excerpt': MEMORY_CHAT_READ_SCHEMA_REVISION,
  'core.memory.entry.get': MEMORY_READ_SCHEMA_REVISION,
  // Each pending request's deferral (REG-3134).
  'core.approval.request.list': CORE_APPROVAL_REQUEST_LIST_DEFERRED_REVISION,
  // An untitled task's empty name (CAN-6792).
  'core.archive.container.list': CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
  // Each workspace file's current version id (CAN-7008), and its origin
  // and the files' adoption state (CAN-6924).
  'core.artifact.list': CORE_ARTIFACT_LIST_ORIGIN_REVISION,
  // The hosted model catalog (CAN-6093); revision 3 adds each desktop
  // server's servedBy (CAN-6659), revision 4 the plugins the calling
  // desktop uploaded (CAN-6725), revision 5 harness compatibility
  // (CAN-6807), revision 6 own-key models, and revision 7 the hosted
  // capability catalog (CAN-6924).
  'core.catalog.snapshot.get':
    CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
  // Each synced plugin's security audit (CAN-6924).
  'core.catalog.marketplace.sync':
    CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION,
  // The created chat and its sidebar groups, as the REST create answers
  // them, from the REST create's fields (CAN-6924).
  'core.chat.create': CORE_CHAT_CREATE_SCHEMA_REVISION,
  // Each assistant message's meter (CAN-6509); revision 3 adds
  // sandbox.changed (CAN-6766), revision 5 agent_work.changed (CAN-6746),
  // revision 6 a shared chat's recipient stream (CAN-6924).
  'core.chat.events': CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION,
  // The forked or continued chat, as the REST fork answers it (CAN-6924).
  // A tab-scoped close, which keeps the task (CAN-6924).
  'core.chat.delete': CORE_CHAT_DELETE_TAB_SCOPE_REVISION,
  'core.chat.fork': CORE_CHAT_FORK_SCHEMA_REVISION,
  'core.chat.live.events': CORE_CHAT_LIVE_EVENTS_SCHEMA_REVISION,
  // Revision 3 binds a send to the account it was pressed under (CAN-6828);
  // revision 4 adds the thinking reset and the uncertain retry (CAN-6924).
  'core.chat.message.send': CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION,
  // Send now's interrupt and kept settings (CAN-6924).
  'core.chat.queue.entry.force': CORE_CHAT_QUEUE_ENTRY_FORCE_SEND_NOW_REVISION,
  // The opened chat's Core session (CAN-6509); revision 3 adds its
  // conversation when asked for (CAN-6863).
  'core.chat.snapshot.get': CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
  // Meters, and the chat's latest compaction (CAN-6509).
  'core.chat.transcript.page': CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
  // A chat's model cleared by a null set_model (CAN-6924).
  'core.chat.update': CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION,
  // The single-fire guard of a moved schedule (CAN-6917).
  'core.pipeline.schedule.create': PIPELINE_SCHEDULE_FIRED_THROUGH_REVISION,
  'core.pipeline.schedule.delete': PIPELINE_SCHEDULE_FIRED_THROUGH_REVISION,
  'core.pipeline.schedule.get': PIPELINE_SCHEDULE_FIRED_THROUGH_REVISION,
  'core.pullRequest.refresh': CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION,
  // Each row's task, a recipient's chat scope (CAN-6924).
  'core.sharing.chats.sharedWithMe.list': SHARED_WITH_ME_TASK_REVISION,
  // The project id claim (CAN-6093).
  'core.workspace.create': CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
  // The cloud Trash retention (CAN-6093).
  'core.workspace.cowork.update': CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION,
  // The cloud project settings (CAN-6093).
  'core.workspace.get': CORE_WORKSPACE_GET_SCHEMA_REVISION,
  'core.workspace.instructions.update':
    CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION,
  'worker.git.commit': WORKER_GIT_COMMIT_SCHEMA_REVISION,
  // The cloud Changed files panel's sample identity and bounds (CAN-6093).
  'worker.git.diff.get': WORKER_GIT_DIFF_SCHEMA_REVISION,
};

/** The `detail` values an operation serves, for operations that take one (CAN-6941). */
const WEB_CORE_SERVED_DETAILS: Readonly<Record<string, readonly string[]>> = {
  'core.cost.chat.get': WEB_CORE_COST_CHAT_DETAILS,
  // The delegation target, which a desktop checks before reading a cloud
  // chat's delegate pages (CAN-7027).
  'core.chat.transcript.page': WEB_CORE_TRANSCRIPT_PAGE_DETAILS,
};

export function webCoreManifestOperations(
  grants: ReadonlySet<string>,
  unavailable: ReadonlySet<string>,
  includeUnavailable: boolean,
): CoreRuntimeManifestOperation[] {
  return served()
    .map(([name, { definition }]) => ({
      name,
      kind: definition.kind,
      version: definition.version,
      placement: definition.placement,
      requiredGrants: [...definition.requiredGrants],
      available:
        definition.requiredGrants.every((grant) => grants.has(grant)) &&
        !unavailable.has(name),
      ...(Object.hasOwn(WEB_CORE_SCHEMA_REVISIONS, name)
        ? { schemaRevision: WEB_CORE_SCHEMA_REVISIONS[name] }
        : {}),
      ...(Object.hasOwn(WEB_CORE_SERVED_DETAILS, name)
        ? { details: [...(WEB_CORE_SERVED_DETAILS[name] ?? [])] }
        : {}),
    }))
    .filter((operation) => operation.available || includeUnavailable)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function isWebCoreOperation(name: string): boolean {
  return Object.hasOwn(SERVED, name) || Object.hasOwn(WEB_CORE_HANDLERS, name);
}
