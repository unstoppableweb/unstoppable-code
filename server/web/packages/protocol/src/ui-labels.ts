import { APP_ADVISOR_BOT_ID } from './chat-targets';
import type { WorkspaceContext } from './workspace-context';

export const CUSTOMIZE_LABEL = 'Customize';
export const WORKTREE_LABEL = 'Code';
export const WORKTREE_LABEL_PLURAL = 'Code';
export const CHAT_LABEL = 'Cowork';
export const CHAT_UNIT_LABEL = 'Chat';
export const CHAT_UNIT_LABEL_PLURAL = 'Chats';
export const WORKTREE_UNIT_LABEL = 'Worktree';
export const WORKTREE_UNIT_LABEL_PLURAL = 'Worktrees';
export const WORKSPACE_LABEL = 'Project';
export const WORKSPACE_LABEL_PLURAL = 'Projects';
export const REMOTE_CONTROL_LABEL = 'Remote control';
export const COMPUTER_NAME_LABEL = "This computer's name";
export const ORCHESTRATOR_LABEL = 'Orchestrator';
export const ORCHESTRATOR_FORMER_LABEL = 'App Advisor';
export const ORCHESTRATOR_AGENT_NAME = `${ORCHESTRATOR_LABEL} (formerly ${ORCHESTRATOR_FORMER_LABEL})`;

export const UNNAMED_BOT_LABEL = 'a Bot';

export function botTargetName(
  botId: string | null | undefined,
  nameOf: (botId: string) => string | null | undefined,
): string {
  if (botId === null || botId === undefined || botId === '') {
    return ORCHESTRATOR_LABEL;
  }
  if (botId === APP_ADVISOR_BOT_ID)
    return orchestratorDisplayName(nameOf(APP_ADVISOR_BOT_ID));
  return nameOf(botId) ?? UNNAMED_BOT_LABEL;
}

export function orchestratorDisplayName(
  storedName: string | null | undefined,
): string {
  const name = storedName?.trim() ?? '';
  return name === '' || isOrchestratorLabel(name) ? ORCHESTRATOR_LABEL : name;
}

export function botNameKey(name: string): string {
  return name.trim().replace(/\s+/gu, ' ').toLowerCase();
}

export function botNamesFor(bot: {
  readonly botId: string;
  readonly name: string;
}): readonly string[] {
  if (bot.botId !== APP_ADVISOR_BOT_ID) return [bot.name];
  const display = orchestratorDisplayName(bot.name);
  return display === ORCHESTRATOR_LABEL
    ? [ORCHESTRATOR_LABEL]
    : [display, ORCHESTRATOR_LABEL];
}

export function botNameTaken(
  name: string,
  botId: string | undefined,
  bots: readonly {
    readonly botId: string;
    readonly name: string;
    readonly deletedAt?: string | null;
  }[],
): boolean {
  const key = botNameKey(name);
  const self = bots.find((bot) => bot.botId === botId);
  if (
    self !== undefined &&
    botNamesFor(self).some((n) => botNameKey(n) === key)
  )
    return false;
  if (
    botId !== APP_ADVISOR_BOT_ID &&
    key === botNameKey(ORCHESTRATOR_FORMER_LABEL)
  )
    return true;
  return bots.some(
    (bot) =>
      bot.botId !== botId &&
      (bot.deletedAt ?? null) === null &&
      botNamesFor(bot).some((n) => botNameKey(n) === key),
  );
}

export function isOrchestratorLabel(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === ORCHESTRATOR_LABEL.toLowerCase() ||
    normalized === ORCHESTRATOR_FORMER_LABEL.toLowerCase()
  );
}
export const CLOUD_BACKEND_LABEL = 'Cloud';
export const CLOUD_FIRST_WORKSPACE_NAME = 'My project';
export const DEFAULT_COWORK_WORKSPACE_ID = 'cowork-default';
export const DEFAULT_COWORK_WORKSPACE_NAME = CHAT_UNIT_LABEL_PLURAL;

export const ORG_DEFAULT_COWORK_WORKSPACE_ID_PREFIX = 'cowork-org-';
export const ORG_COWORK_PROJECT_WORKSPACE_ID_PREFIX = 'cowork-project-';

const ORG_DEFAULT_COWORK_WORKSPACE_ID_PATTERN =
  /^cowork-org-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function orgDefaultCoworkWorkspaceId(organizationId: string): string {
  return `${ORG_DEFAULT_COWORK_WORKSPACE_ID_PREFIX}${organizationId.trim().toLowerCase()}`;
}

export function orgCoworkProjectWorkspaceId(projectId: string): string {
  return `${ORG_COWORK_PROJECT_WORKSPACE_ID_PREFIX}${projectId.trim().toLowerCase()}`;
}

export function isOrgDefaultCoworkWorkspaceId(id: string): boolean {
  return ORG_DEFAULT_COWORK_WORKSPACE_ID_PATTERN.test(id);
}

export function isDefaultCoworkWorkspaceId(id: string): boolean {
  return (
    id === DEFAULT_COWORK_WORKSPACE_ID || isOrgDefaultCoworkWorkspaceId(id)
  );
}

export function defaultCoworkWorkspaceIdForContext(
  context: WorkspaceContext | undefined,
): string {
  return context?.kind === 'organization'
    ? orgDefaultCoworkWorkspaceId(context.organizationId)
    : DEFAULT_COWORK_WORKSPACE_ID;
}

export const LEGACY_DEFAULT_COWORK_WORKSPACE_NAMES: readonly string[] = [
  'Personal',
  'Default',
];

const DEFAULT_COWORK_WORKSPACE_NAMES: readonly string[] = [
  DEFAULT_COWORK_WORKSPACE_NAME,
  ...LEGACY_DEFAULT_COWORK_WORKSPACE_NAMES,
];

export function isDefaultCoworkWorkspaceName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed === '' || DEFAULT_COWORK_WORKSPACE_NAMES.includes(trimmed);
}

export const WORKSPACE_ROOT_REPO_ID = '__workspace_root__';
export const WORKSPACE_ROOT_REPO_NAME = 'Project root';

export const COWORK_WORKSPACE_FILE_ROOT_ID = 'workspace';
