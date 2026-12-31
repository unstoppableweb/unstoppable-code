import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type { BadgeTone } from '@canopy/ui-shared';

function titleCaseEnum(value: string): string {
  return value
    .split(/[_\s]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

const EVENT_TYPE_LABELS: Readonly<Record<string, string>> = {
  WORKTREE_CHAT: 'Worktree chat',
  STANDALONE_CHAT: 'Standalone chat',
  APP_ADVISOR: ORCHESTRATOR_LABEL,
  PIPELINE_EDITOR: 'Workflow editor',
  PIPELINE_AGENT_TURN: 'Workflow',
  PIPELINE_ADVISOR: 'Workflow Advisor',
  PR_GENERATION: 'PR generation',
  COMMIT_MESSAGE_GENERATION: 'Commit message',
  BRANCH_NAMING: 'Branch naming',
  CRON_GENERATION: 'Cron generation',
  AUTOMATION_IF_COMMAND_GENERATION: 'Schedule command',
  WORKTREE_SUMMARY: 'Worktree summary',
  CHAT_SUMMARY: 'Chat summary',
  ARCHIVE_SUMMARY: 'Archive summary',
  WORKTREE_PLAN_CHAT: 'Plan chat',
  WORKTREE_PLAN_DIAGRAM: 'Plan diagram',
};

export function formatEventTypeLabel(eventType: string): string {
  return EVENT_TYPE_LABELS[eventType] ?? titleCaseEnum(eventType);
}

const TURN_STATUS_LABELS: Readonly<Record<string, string>> = {
  RUNNING: 'Running',
  SUCCESS: 'Success',
  FAILURE: 'Failure',
  CANCELLED: 'Cancelled',
  INTERRUPTED: 'Interrupted',
};

export function formatTurnStatusLabel(status: string): string {
  return TURN_STATUS_LABELS[status] ?? titleCaseEnum(status);
}

export function turnStatusBadgeTone(status: string): BadgeTone {
  switch (status) {
    case 'SUCCESS':
      return 'success';
    case 'FAILURE':
      return 'danger';
    case 'CANCELLED':
    case 'INTERRUPTED':
      return 'warning';
    case 'RUNNING':
      return 'info';
    default:
      return 'neutral';
  }
}

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  ollama: 'Ollama',
};

export function formatProviderLabel(provider: string): string {
  const known = PROVIDER_LABELS[provider.toLowerCase()];
  if (known) {
    return known;
  }
  if (provider.length === 0) {
    return provider;
  }
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}
