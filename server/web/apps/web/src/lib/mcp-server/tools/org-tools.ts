import type { ToolDefinition } from '../types';
import { orgList } from './org/org-list';
import { orgGet } from './org/org-get';
import { orgMemberGet } from './org/org-member-get';
import { orgActivityList } from './org/org-activity-list';
import { orgActivityItemGet } from './org/org-activity-item-get';
import { orgInvitationsList } from './org/org-invitations-list';
import { orgProjectsList } from './org/org-projects-list';
import { orgProjectGet } from './org/org-project-get';
import { orgRepositoriesList } from './org/org-repositories-list';
import { orgUpdate } from './org/org-update';
import { orgSettingsUpdate } from './org/org-settings-update';
import { orgMemberRoleSet } from './org/org-member-role-set';
import { orgMemberUpdate } from './org/org-member-update';
import { orgInvitationCreate } from './org/org-invitation-create';
import { orgInvitationRevoke } from './org/org-invitation-revoke';
import { orgTeamCreate } from './org/org-team-create';
import { orgTeamUpdate } from './org/org-team-update';
import { orgTeamMembersSet } from './org/org-team-members-set';
import { orgProjectCreate } from './org/org-project-create';
import { orgProjectUpdate } from './org/org-project-update';
import { orgProjectAccessSet } from './org/org-project-access-set';
import { orgProjectLifecycleSet } from './org/org-project-lifecycle-set';
import { orgRepositoryUpdate } from './org/org-repository-update';
import { orgMemberRemove } from './org/org-member-remove';
import { orgTeamRemove } from './org/org-team-remove';

// Organization reads; each names its organization explicitly except org_list.
export const ORG_READ_TOOLS: readonly ToolDefinition[] = [
  orgList,
  orgGet,
  orgMemberGet,
  orgActivityList,
  orgActivityItemGet,
  orgInvitationsList,
  orgProjectsList,
  orgProjectGet,
  orgRepositoriesList,
];

// Organization writes; never an owner change.
export const ORG_WRITE_TOOLS: readonly ToolDefinition[] = [
  orgUpdate,
  orgSettingsUpdate,
  orgMemberRoleSet,
  orgMemberUpdate,
  orgInvitationCreate,
  orgInvitationRevoke,
  orgTeamCreate,
  orgTeamUpdate,
  orgTeamMembersSet,
  orgProjectCreate,
  orgProjectUpdate,
  orgProjectAccessSet,
  orgProjectLifecycleSet,
  orgRepositoryUpdate,
];

// Organization removals; each needs the destructive scope and a browser confirmation.
export const ORG_DESTRUCTIVE_TOOLS: readonly ToolDefinition[] = [
  orgMemberRemove,
  orgTeamRemove,
];
