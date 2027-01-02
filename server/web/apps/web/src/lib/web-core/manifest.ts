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
  CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_WRITE_GRANT,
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
  SLACK_MESSAGE_SEND_GRANT,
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
import { WEB_CORE_SLACK_MESSAGE_SEND_OPERATIONS } from '@/lib/web-core/slack-message-send';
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
  readonly available?: WebCoreDomainOperation['available'];
  readonly refusal?: WebCoreDomainOperation['refusal'];
}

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

export const WEB_CORE_HANDLERS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  ...WEB_CORE_MEMORY_READ_OPERATIONS,
  ...WEB_CORE_CHAT_HISTORY_OPERATIONS,
  ...WEB_CORE_MEMORY_WRITE_OPERATIONS,
  ...WEB_CORE_CLOUD_MEMORY_CONSENT_OPERATIONS,
  ...WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS,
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
  ...WEB_CORE_CAPABILITY_SETUP_HANDLERS,
  ...WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS,
  ...WEB_CORE_SHARED_CONNECTION_HANDLERS,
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
  ...WEB_CORE_MCP_HOST_OPERATIONS,
  ...WEB_CORE_MCP_SCOPE_ACCOUNT_OPERATIONS,
  ...WEB_CORE_PIPELINE_DEFINITION_OPERATIONS,
  ...WEB_CORE_PUBLICATION_OPERATIONS,
  ...WEB_CORE_WORKSPACE_TEMPLATE_SHARE_OPERATIONS,
  ...WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS,
  ...WEB_CORE_MANAGED_DELEGATION_OPERATIONS,
  ...WEB_CORE_COST_OPERATIONS,
  ...WEB_CORE_BOT_OPERATIONS,
  ...WEB_CORE_CLOUD_RUN_COST_OPERATIONS,
  ...WEB_CORE_PULL_REQUEST_REVIEW_OPERATIONS,
  ...WEB_CORE_ORGANIZATION_TRANSCRIPT_OPERATIONS,
  ...WEB_CORE_SHARING_OPERATIONS,
  ...WEB_CORE_LIVE_SHARE_OPERATIONS,
  ...WEB_CORE_SHARED_ARTIFACT_OPERATIONS,
  ...WEB_CORE_VOICE_TURN_OPERATIONS,
  ...WEB_CORE_VOICE_SPEECH_OPERATIONS,
  ...WEB_CORE_SLACK_INTEREST_PROFILE_OPERATIONS,
  ...WEB_CORE_SLACK_MESSAGE_SEND_OPERATIONS,
  ...WEB_CORE_FEEDBACK_OPERATIONS,
};

function served(): [string, Served][] {
  return [...Object.entries(SERVED), ...Object.entries(WEB_CORE_HANDLERS)];
}

export function webCoreRetryAfterTransient(method: string): {
  readonly kind: 'same_idempotency_key' | 'same_request' | 'never';
} {
  const idempotency = served().find(([name]) => name === method)?.[1].definition
    .idempotency;
  if (idempotency === 'keyed') return { kind: 'same_idempotency_key' };
  return idempotency === 'none' ? { kind: 'never' } : { kind: 'same_request' };
}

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
          'core.featureFlag.read',
          'core.memory.consent',
          ...(auth?.kind === 'browser' || auth?.kind === 'desktop-key'
            ? [
                CORE_INTEGRATION_PROVIDER_KEY_GRANT,
                CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_WRITE_GRANT,
              ]
            : []),
          ...(auth?.kind === 'browser' || auth?.kind === 'desktop-key'
            ? [ORG_TRANSCRIPTS_GRANT]
            : []),
          ...(auth?.kind === 'browser' ? [SHARING_READ_GRANT] : []),
          ...(auth?.kind === 'desktop-key'
            ? [LIVE_SHARE_OWNER_GRANT, LIVE_SHARE_VIEWER_GRANT]
            : []),
          ...(auth?.kind === 'browser' || auth?.kind === 'desktop-key'
            ? [
                SHARED_ARTIFACT_GRANTS.read,
                SHARED_ARTIFACT_GRANTS.write,
                SHARED_ARTIFACT_GRANTS.moderate,
              ]
            : []),
          ...(auth?.kind === 'desktop-key' ? [VOICE_TURN_GRANT] : []),
          ...(auth?.kind === 'desktop-key' ? [VOICE_SPEECH_GRANT] : []),
          ...(auth?.kind === 'browser' || auth?.kind === 'desktop-key'
            ? [FEEDBACK_GRANTS.read, FEEDBACK_GRANTS.write]
            : []),
          ...(auth?.kind === 'desktop-key'
            ? [SLACK_INTEREST_PROFILE_GRANT, SLACK_MESSAGE_SEND_GRANT]
            : []),
          ...(auth?.kind === 'agent-chat'
            ? ['core.memory.read', 'core.memory.write']
            : []),
          'core.chat.read',
          'core.chat.write',
          'core.operation.read',
          'core.operation.cancel',
          'core.workspace.read',
          'core.workspace.write',
          'core.worktree.read',
          'core.worktree.write',
          'core.archive.read',
          'core.archive.write',
          'worker.git.read',
          'worker.git.write',
          'core.pullRequest.read',
          'core.pullRequest.write',
          'core.pullRequest.lifecycle.write',
          'core.events.read',
          'core.artifact.read',
          'worker.artifact.read',
          'worker.artifact.write',
          'core.approval.read',
          'core.approval.respond',
          'worker.filesystem.read',
          'worker.filesystem.write',
          'worker.terminal.read',
          'worker.terminal.write',
          'worker.script.read',
          'worker.script.execute',
          'core.pipeline.read',
          'core.pipeline.write',
          'core.cloudEnvironment.read',
          'core.cloudEnvironment.write',
          'core.pipeline.scheduleRead',
          'core.pipeline.scheduleWrite',
          'core.publication.write',
          'worker.pipeline.read',
          'worker.pipeline.write',
          'core.managedDelegation.read',
          'core.managedDelegation.control',
          'core.cost.read',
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

export async function webCoreUnavailableOperations(
  session: WebCoreSession,
  only?: string,
): Promise<ReadonlySet<string>> {
  const evaluated =
    only === undefined ? served() : served().filter(([name]) => name === only);
  const unavailable = await Promise.all(
    evaluated.map(async ([name, { available, refusal }]) =>
      refusal !== undefined || (available && !(await available(session)))
        ? [name]
        : [],
    ),
  );
  return new Set(unavailable.flat());
}

export const WEB_CORE_SCHEMA_REVISIONS: Readonly<Record<string, number>> = {
  'core.workspace.plugins.update':
    CORE_WORKSPACE_PLUGINS_UPDATE_ADD_MCP_ACCOUNT_REVISION,
  'core.memory.search': MEMORY_READ_SCHEMA_REVISION,
  'core.memory.chats.search': MEMORY_CHAT_READ_SCHEMA_REVISION,
  'core.memory.chats.excerpt': MEMORY_CHAT_READ_SCHEMA_REVISION,
  'core.memory.entry.get': MEMORY_READ_SCHEMA_REVISION,
  'core.approval.request.list': CORE_APPROVAL_REQUEST_LIST_DEFERRED_REVISION,
  'core.archive.container.list': CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
  'core.artifact.list': CORE_ARTIFACT_LIST_ORIGIN_REVISION,
  'core.catalog.snapshot.get':
    CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
  'core.catalog.marketplace.sync':
    CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION,
  'core.chat.create': CORE_CHAT_CREATE_SCHEMA_REVISION,
  'core.chat.events': CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION,
  'core.chat.delete': CORE_CHAT_DELETE_TAB_SCOPE_REVISION,
  'core.chat.fork': CORE_CHAT_FORK_SCHEMA_REVISION,
  'core.chat.live.events': CORE_CHAT_LIVE_EVENTS_SCHEMA_REVISION,
  'core.chat.message.send': CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION,
  'core.chat.queue.entry.force': CORE_CHAT_QUEUE_ENTRY_FORCE_SEND_NOW_REVISION,
  'core.chat.snapshot.get': CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
  'core.chat.transcript.page': CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
  'core.chat.update': CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION,
  'core.pipeline.schedule.create': PIPELINE_SCHEDULE_FIRED_THROUGH_REVISION,
  'core.pipeline.schedule.delete': PIPELINE_SCHEDULE_FIRED_THROUGH_REVISION,
  'core.pipeline.schedule.get': PIPELINE_SCHEDULE_FIRED_THROUGH_REVISION,
  'core.pullRequest.refresh': CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION,
  'core.sharing.chats.sharedWithMe.list': SHARED_WITH_ME_TASK_REVISION,
  'core.workspace.create': CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
  'core.workspace.cowork.update': CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION,
  'core.workspace.get': CORE_WORKSPACE_GET_SCHEMA_REVISION,
  'core.workspace.instructions.update':
    CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION,
  'worker.git.commit': WORKER_GIT_COMMIT_SCHEMA_REVISION,
  'worker.git.diff.get': WORKER_GIT_DIFF_SCHEMA_REVISION,
};

const WEB_CORE_SERVED_DETAILS: Readonly<Record<string, readonly string[]>> = {
  'core.cost.chat.get': WEB_CORE_COST_CHAT_DETAILS,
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
