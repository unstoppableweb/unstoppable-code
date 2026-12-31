export { scriptPreferencesActionCatalog } from '@canopy/agent-actions/families/settings/script-preferences';
export { SHARED_ARTIFACT_SITE_GUIDANCE } from '@canopy/protocol/shared-artifacts';
export {
  CHAT_CREATION_ACTION_TYPES,
  PROJECT_MESSAGE_CONTROL_ACTION_TYPES,
  CHAT_SEND_ACTION_TYPES,
} from './chat-send-actions';
export { PROJECT_READ_ACTION_TYPES } from './project-reads';
export { PROJECT_DISCOVERY_ACTION_TYPES } from './project-discovery';
export { BOT_ACTION_TYPES, BOT_MONITOR_TYPES } from './bot-discovery';
export { PROJECT_ACTION_CATALOG } from '@canopy/agent-actions/families/projects/catalog';
export { BOT_ACTION_CATALOG } from '@canopy/agent-actions/families/bots/catalog';
export { BROWSER_ACTION_CATALOG } from '@canopy/agent-actions/families/browser/catalog';
export {
  PIPELINE_EXECUTION_ACTION_CATALOG,
  PIPELINE_EXECUTION_CHAIN_ACTION_CATALOG,
} from '@canopy/agent-actions/families/pipeline-executions/catalog';
export { editorSetupActionCatalog } from '@canopy/agent-actions/families/editor-setup/catalog';
export { cloudChatActionCatalog } from '@canopy/agent-actions/families/cloud-chats/catalog';
export { CODE_GRAPH_QUERY_MODES } from '../types/code-graph-tools';
export { searchAgentActionCatalog } from '@canopy/agent-actions/catalog/search';
export { BRAND } from '@canopy/brand/current';
export {
  CHAT_UNIT_LABEL,
  CHAT_UNIT_LABEL_PLURAL,
  CUSTOMIZE_LABEL,
  REMOTE_CONTROL_LABEL,
  WORKTREE_LABEL,
} from '@canopy/protocol';
export { PROFILE_ROLES } from '@canopy/protocol/plugin-catalog';
export { SIDEBAR_ITEM_GROUP_NAME_LIMIT } from '@canopy/protocol/sidebar';
export { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
export {
  MEMBER_ORG_PROJECT_LIMIT,
  ORG_PROJECT_LIMITS,
} from '@canopy/protocol/org-projects';
export { MAX_MANAGED_DELEGATION_DEPTH } from '@canopy/protocol/delegation/discovery';
export { NAVIGATION_PAGE_MAP, PLUGINS_MANAGEMENT_SECTIONS } from '../types';
export { HOOK_TRIGGER_CATALOG, rankHookTriggers } from './app-advisor-watchers';
export { PIPELINE_EDITOR_REQUIRED_SKILL_REF } from './pipeline-editor-tools';
export { MAX_ARCHIVE_RETENTION_DAYS } from './archive-retention';

export const AGENT_WORKTREE_TITLE_MAX_LENGTH = 120;
