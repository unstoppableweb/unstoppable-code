/**
 * The 111-tool catalog of the hosted MCP servers: identity, server
 * membership, group, access tier, default-off and disclosure markers, and the
 * user-facing title. Generated from
 * docs/planning/2026-10-12-web-mcp-server/contracts/scopes-and-errors.md
 * (exact scope-to-tool mapping) and 02-tool-catalog.md (markers). It drives
 * consent presets, the 80-tool ceiling and policy validation; a tool is only
 * callable once its phase adds it to `MCP_TOOL_REGISTRY`.
 */
import type {
  CatalogHostSupport,
  HostedMcpServer,
  PolicyToolCatalog,
  ToolAccess,
  ToolGroup,
} from '@/lib/oauth-server/contract';
import type { BackingStatus, ToolMarkers } from './types';

export type McpCatalogEntry = {
  name: string;
  title: string;
  servers: readonly HostedMcpServer[];
  group: ToolGroup;
  access: ToolAccess;
  backingStatus: BackingStatus;
  markers: ToolMarkers;
  hostSupport: CatalogHostSupport | null;
};

type Row = readonly [
  name: string,
  title: string,
  group: ToolGroup,
  access: ToolAccess,
  backingStatus: BackingStatus,
  markers: string,
];

// markers: d = default off, c = spends credits, e = sends email,
// p = public effect, r = acts on a remote desktop, m = runs on the managed
// host, h = runs on connected hosts.
// prettier-ignore
const ROWS: readonly Row[] = [
  ['connection_get', "See this connection's access", 'account', 'read', 'new', ''],
  ['account_get', 'See your account and organizations', 'account', 'read', 'partial', ''],
  ['account_notification_settings_get', 'See your notification settings', 'account', 'read', 'existing', ''],
  ['account_public_profile_get', 'See your public profile settings', 'account', 'read', 'existing', ''],
  ['account_public_artifacts_list', 'List items you can publish on your profile', 'account', 'read', 'partial', ''],
  ['public_profile_get', "See anyone's public profile", 'account', 'read', 'existing', ''],
  ['account_profile_update', 'Change your display name', 'account', 'write', 'existing', ''],
  ['account_notification_settings_update', 'Change your notification settings', 'account', 'write', 'existing', ''],
  ['account_public_profile_update', 'Change your public profile', 'account', 'write', 'existing', 'dp'],
  ['account_public_artifact_set', 'Publish or withdraw an item on your profile', 'account', 'write', 'existing', 'dp'],
  ['digests_list', 'List digests', 'digests', 'read', 'partial', ''],
  ['digests_get', 'Read a digest', 'digests', 'read', 'existing', ''],
  ['digests_settings_get', 'See digest settings', 'digests', 'read', 'existing', ''],
  ['digests_settings_update', 'Change digest settings', 'digests', 'write', 'existing', ''],
  ['digests_request', 'Request a digest', 'digests', 'write', 'partial', 'c'],
  ['digests_sharing_set', 'Share or unshare a digest', 'digests', 'write', 'existing', 'dp'],
  ['usage_get', 'See usage and cost', 'usage', 'read', 'existing', ''],
  ['usage_credits_get', 'See your AI credit balance', 'usage', 'read', 'existing', ''],
  ['usage_credits_ledger_list', 'List AI credit activity', 'usage', 'read', 'existing', ''],
  ['usage_entitlements_get', 'See what your plan includes', 'usage', 'read', 'existing', ''],
  ['billing_get', 'See your plan and subscription', 'billing', 'read', 'existing', ''],
  ['billing_invoices_list', 'List invoices and payments', 'billing', 'read', 'existing', ''],
  ['org_list', 'List your organizations', 'org', 'read', 'partial', ''],
  ['org_get', 'See an organization', 'org', 'read', 'existing', ''],
  ['org_member_get', "See a member's shared work", 'org', 'read', 'partial', ''],
  ['org_activity_list', 'List organization activity', 'org', 'read', 'existing', ''],
  ['org_activity_item_get', 'Read an activity item', 'org', 'read', 'existing', ''],
  ['org_invitations_list', 'List open invitations', 'org', 'read', 'new', ''],
  ['org_projects_list', 'List organization projects', 'org', 'read', 'existing', ''],
  ['org_project_get', 'See an organization project', 'org', 'read', 'partial', ''],
  ['org_repositories_list', 'List repositories', 'org', 'read', 'existing', ''],
  ['org_update', 'Rename an organization', 'org', 'write', 'existing', ''],
  ['org_settings_update', 'Change organization settings', 'org', 'write', 'existing', ''],
  ['org_member_role_set', "Change a member's role", 'org', 'write', 'partial', ''],
  ['org_member_update', "Change a member's details", 'org', 'write', 'existing', ''],
  ['org_invitation_create', 'Invite someone', 'org', 'write', 'partial', 'e'],
  ['org_invitation_revoke', 'Revoke an invitation', 'org', 'write', 'new', ''],
  ['org_team_create', 'Create a team', 'org', 'write', 'existing', ''],
  ['org_team_update', 'Rename a team', 'org', 'write', 'existing', ''],
  ['org_team_members_set', "Change a team's members", 'org', 'write', 'existing', ''],
  ['org_project_create', 'Create an organization project', 'org', 'write', 'existing', ''],
  ['org_project_update', 'Change an organization project', 'org', 'write', 'existing', ''],
  ['org_project_access_set', 'Change who can see a project', 'org', 'write', 'existing', ''],
  ['org_project_lifecycle_set', 'Archive or restore a project', 'org', 'write', 'partial', ''],
  ['org_repository_update', 'Change a repository', 'org', 'write', 'existing', ''],
  ['org_member_remove', 'Remove a member', 'org', 'destructive', 'existing', ''],
  ['org_team_remove', 'Delete a team', 'org', 'destructive', 'existing', ''],
  ['library_list', 'List library items', 'library', 'read', 'existing', ''],
  ['library_get', 'Read a library item', 'library', 'read', 'existing', ''],
  ['library_catalog_search', 'Search the catalog', 'library', 'read', 'new', ''],
  ['library_item_create', 'Create a library item', 'library', 'write', 'existing', ''],
  ['library_item_update', 'Change a library item', 'library', 'write', 'existing', ''],
  ['library_share_set', 'Share or unshare a library item', 'library', 'write', 'existing', 'dp'],
  ['library_item_remove', 'Delete a library item', 'library', 'destructive', 'existing', ''],
  ['work_feed_search', 'Search the Feed', 'work', 'read', 'existing', ''],
  ['work_feed_entry_get', 'Read a Feed entry', 'work', 'read', 'existing', ''],
  ['work_plans_list', 'List shared plans', 'work', 'read', 'new', ''],
  ['work_plan_get', 'Read a shared plan', 'work', 'read', 'existing', ''],
  ['work_run_get', 'Read a shared run', 'work', 'read', 'existing', ''],
  ['work_comments_list', 'List review comments', 'work', 'read', 'existing', ''],
  ['work_shared_containers_list', 'List shared containers', 'work', 'read', 'existing', ''],
  ['work_shared_container_get', 'See a shared container', 'work', 'read', 'existing', ''],
  ['work_comment_create', 'Add a review comment', 'work', 'write', 'existing', ''],
  ['work_comment_resolve', 'Resolve a review comment', 'work', 'write', 'existing', ''],
  ['memory_search', 'Search organization memory', 'memory', 'read', 'partial', ''],
  ['memory_facts_list', 'List memory facts', 'memory', 'read', 'partial', ''],
  ['memory_fact_get', 'Read a memory fact', 'memory', 'read', 'partial', ''],
  ['memory_feedback_create', 'Give feedback on memory', 'memory', 'write', 'partial', ''],
  ['host_list', 'List available hosts', 'tasks', 'read', 'existing', ''],
  ['host_get', 'Read host details', 'tasks', 'read', 'existing', 'mhr'],
  ['host_inventory_get', 'See what a host has installed', 'tasks', 'read', 'existing', 'hr'],
  ['project_list', 'List projects', 'tasks', 'read', 'existing', 'mhr'],
  ['project_get', 'Read a project', 'tasks', 'read', 'existing', 'mhr'],
  ['project_group_list', 'List project groups', 'tasks', 'read', 'partial', 'mhr'],
  ['project_create', 'Create a project', 'tasks', 'write', 'partial', 'm'],
  ['project_update', 'Update a project', 'tasks', 'write', 'existing', 'm'],
  ['model_list', 'List available models', 'tasks', 'read', 'partial', 'mhr'],
  ['usage_limits_get', 'Get usage limits', 'tasks', 'read', 'new', 'hr'],
  ['repository_list', 'List available repositories', 'tasks', 'read', 'existing', 'm'],
  ['plan_list', 'List plans', 'tasks', 'read', 'partial', 'hr'],
  ['plan_get', 'Read a plan', 'tasks', 'read', 'existing', 'hr'],
  ['pipeline_list', 'List pipelines', 'tasks', 'read', 'partial', 'mhr'],
  ['pipeline_run_get', 'Read a pipeline run', 'tasks', 'read', 'partial', 'mhr'],
  ['file_list', 'List files', 'tasks', 'read', 'existing', 'mhrd'],
  ['file_read', 'Read a file', 'tasks', 'read', 'existing', 'mhrd'],
  ['pipeline_run', 'Run a pipeline', 'tasks', 'write', 'partial', 'mc'],
  ['pipeline_run_cancel', 'Stop a pipeline run', 'tasks', 'write', 'partial', 'm'],
  ['task_list', 'List tasks', 'tasks', 'read', 'partial', 'mhr'],
  ['task_get', 'Get a task', 'tasks', 'read', 'partial', 'mhr'],
  ['task_hook_list', 'List task hooks', 'tasks', 'read', 'partial', 'mhr'],
  ['task_hook_pause_set', 'Pause or resume task hooks', 'tasks', 'write', 'partial', 'hr'],
  ['task_wait', 'Wait for task updates', 'tasks', 'read', 'partial', 'mhr'],
  ['task_create', 'Create a task', 'tasks', 'write', 'partial', 'mhrc'],
  ['task_create_ref_list', 'List task creation references', 'tasks', 'read', 'partial', 'mhr'],
  ['task_update', 'Update a task', 'tasks', 'write', 'partial', 'mhr'],
  ['task_delete', 'Archive or delete a task', 'tasks', 'write', 'partial', 'mhr'],
  ['task_diff_get', 'Read task changes', 'tasks', 'read', 'existing', 'hr'],
  ['task_pull_request_get', 'Read task pull request', 'tasks', 'read', 'existing', 'hr'],
  ['task_chat_list', 'List chats', 'tasks', 'read', 'partial', 'mhr'],
  ['task_chat_get', 'Get a chat', 'tasks', 'read', 'partial', 'mhr'],
  ['task_chat_create', 'Create a chat', 'tasks', 'write', 'partial', 'mhrc'],
  ['task_chat_send', 'Send a chat message', 'tasks', 'write', 'partial', 'mhrc'],
  ['task_chat_update', 'Update chat settings', 'tasks', 'write', 'partial', 'mhr'],
  ['task_chat_plugins_list', 'List chat capabilities', 'tasks', 'read', 'partial', 'mhr'],
  ['task_chat_queue_update', 'Update a queued chat message', 'tasks', 'write', 'partial', 'mhr'],
  ['task_chat_messages', 'List chat messages', 'tasks', 'read', 'partial', 'mhr'],
  ['task_chat_wait', 'Wait for chat updates', 'tasks', 'read', 'partial', 'mhr'],
  ['task_chat_cancel', 'Stop a chat turn', 'tasks', 'write', 'partial', 'mhr'],
  ['task_chat_respond', 'Answer a chat question', 'tasks', 'write', 'partial', 'mhr'],
  ['task_chat_archive', 'Archive a chat', 'tasks', 'write', 'partial', 'mhr'],
  ['task_chat_deliverable_list', 'List chat deliverables', 'tasks', 'read', 'existing', 'm'],
  ['task_chat_deliverable_get', 'Read a chat deliverable', 'tasks', 'read', 'existing', 'm'],
];

function serversFor(
  group: ToolGroup,
  name: string,
): readonly HostedMcpServer[] {
  if (name === 'connection_get') return ['account', 'tasks'];
  return group === 'tasks' ? ['tasks'] : ['account'];
}

export const MCP_TOOL_CATALOG: readonly McpCatalogEntry[] = ROWS.map(
  ([name, title, group, access, backingStatus, markers]) => ({
    name,
    title,
    servers: serversFor(group, name),
    group,
    access,
    backingStatus,
    markers: {
      defaultOff: markers.includes('d'),
      spendsCredits: markers.includes('c'),
      sendsEmail: markers.includes('e'),
      publicEffect: markers.includes('p'),
      actsOnRemote: markers.includes('r'),
    },
    hostSupport:
      markers.includes('m') || markers.includes('h')
        ? { managed: markers.includes('m'), connected: markers.includes('h') }
        : null,
  }),
);

/** The catalog in the shape connection-policy validation reads. */
export const MCP_POLICY_CATALOG: PolicyToolCatalog = MCP_TOOL_CATALOG.map(
  (entry) => ({
    name: entry.name,
    servers: entry.servers,
    group: entry.group,
    access: entry.access,
    defaultOff: entry.markers.defaultOff,
    hostSupport: entry.hostSupport,
  }),
);

/** This server's catalog entries, in catalog order. */
export function catalogForServer(server: HostedMcpServer): McpCatalogEntry[] {
  return MCP_TOOL_CATALOG.filter((entry) => entry.servers.includes(server));
}
