import { createHash } from 'node:crypto';
import {
  type AgentSettingsNotice,
  agentSettingsNoticeText,
} from '@canopy/core-runtime/node/agent/agent-settings';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';

interface ClaudePartsLeftOut {
  readonly plugins: readonly string[];
  readonly variables: readonly string[];
}

const MAX_CHATS = 500;
const MAX_NAMES = 20;

const toldIn = new Map<string, Set<string>>();

function notYetTold(chat: string, text: string): boolean {
  const told = toldIn.get(chat) ?? new Set<string>();
  toldIn.delete(chat);
  toldIn.set(chat, told);
  const [oldest] = toldIn.keys();
  if (toldIn.size > MAX_CHATS && oldest !== undefined) toldIn.delete(oldest);
  if (told.has(text)) return false;
  told.add(text);
  return true;
}

function listed(names: readonly string[]): string {
  const more = names.length - MAX_NAMES;
  return (
    names.slice(0, MAX_NAMES).join(', ') +
    (more > 0 ? ` and ${String(more)} more` : '')
  );
}

export function claudePartsLeftOutText({
  plugins,
  variables,
}: ClaudePartsLeftOut): string | undefined {
  const lines = [
    ...(plugins.length > 0
      ? [`- Plugins that were not loaded: ${listed(plugins)}`]
      : []),
    ...(variables.length > 0
      ? [`- Shell variables that MCP servers did not get: ${listed(variables)}`]
      : []),
  ];
  return lines.length > 0
    ? `No person sent this message, so it ran without:\n${lines.join('\n')}`
    : undefined;
}

export function pluginsLeftOutText({
  plugins,
}: Pick<ClaudePartsLeftOut, 'plugins'>): string | undefined {
  if (plugins.length === 0) return undefined;
  const [what, them] =
    plugins.length === 1
      ? ["a Claude Code plugin that couldn't be loaded", 'it']
      : ["Claude Code plugins that couldn't be loaded", 'them'];
  return `This message ran without ${what}: ${listed(plugins)}.\n\nTurn ${them} off in Claude Code to stop this notice.`;
}

export const claudeSkillCommandsLeftOutText = (skill: string): string =>
  `No person sent this message, so the shell commands inside "${skill}" did not run.`;

export const SCHEDULE_RAN_WITHOUT_SERVERS =
  "This chat's MCP servers were left out of this turn, because this scheduled message can't use them with Codex.";

export function createClaudeSettingsNotice(
  { workspaceId, worktreeId, chatId }: NoticeChat,
  turnRunId: string,
  save: SaveClaudeLeftOutNotice | undefined,
): (notice: AgentSettingsNotice) => void {
  const chat = JSON.stringify([workspaceId, worktreeId, chatId]);
  let shown = 0;
  return (notice) => {
    const text = agentSettingsNoticeText(notice);
    if (!save || !notYetTold(chat, text)) return;
    shown += 1;
    const id = `${turnRunId}:agent-settings-${String(shown)}`;
    void save({ workspaceId, worktreeId, chatId }, { id, text })
      .catch(() => false)
      .then((saved) => {
        if (!saved) toldIn.get(chat)?.delete(text);
      });
  };
}

export interface ClaudeLeftOutNotices {
  readonly parts: (parts: ClaudePartsLeftOut) => void;
  readonly skillCommands: (skill: string) => void;
  readonly servers: () => void;
  readonly accepted: () => void;
  readonly close: () => void;
}

interface NoticeChat {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type SaveClaudeLeftOutNotice = (
  chat: NoticeChat,
  notice: { readonly id: string; readonly text: string },
) => Promise<boolean>;

export function createClaudeLeftOutNotices(
  { workspaceId, worktreeId, chatId }: NoticeChat,
  turnRunId: string,
  save: SaveClaudeLeftOutNotice,
  onlyPlugins = false,
): ClaudeLeftOutNotices {
  const chat = JSON.stringify([workspaceId, worktreeId, chatId]);
  let waiting: string[] | undefined = [];
  let open = true;
  let shown = 0;
  const tell = (text: string | undefined): void => {
    if (text === undefined || !open) return;
    if (waiting) {
      waiting.push(text);
      return;
    }
    if (!notYetTold(chat, text)) return;
    shown += 1;
    const id = onlyPlugins
      ? `plugins-left-out-${createHash('sha256').update(text).digest('hex')}`
      : `${turnRunId}:left-out-${String(shown)}`;
    void save({ workspaceId, worktreeId, chatId }, { id, text })
      .catch(() => false)
      .then((saved) => {
        if (!saved) toldIn.get(chat)?.delete(text);
      });
  };
  return {
    parts: (parts) =>
      tell(
        onlyPlugins ? pluginsLeftOutText(parts) : claudePartsLeftOutText(parts),
      ),
    skillCommands: (skill) => {
      if (!onlyPlugins) tell(claudeSkillCommandsLeftOutText(skill));
    },
    servers: () => tell(SCHEDULE_RAN_WITHOUT_SERVERS),
    accepted: () => {
      const texts = waiting ?? [];
      waiting = undefined;
      for (const text of texts) tell(text);
    },
    close: () => {
      open = false;
    },
  };
}

export function createClaudeLeftOutNoticeSaver(
  getRepository: () => Pick<ChatStateV2Repository, 'transactWith'> | undefined,
  onFailed: (error: unknown) => void,
): SaveClaudeLeftOutNotice {
  return async ({ workspaceId: projectId, worktreeId, chatId }, notice) => {
    try {
      const repository = getRepository();
      if (!repository) throw new Error('The chat host is not composed.');
      let saved = false;
      await runWorkflowScopeHostWork([{ projectId, worktreeId }], () =>
        repository.transactWith(
          { projectId, worktreeId },
          ({ tabsFile }) => {
            saved = tabsFile.tabs.some(({ id }) => id === chatId);
            return saved
              ? [
                  {
                    type: 'message.upserted',
                    chatId,
                    message: {
                      id: notice.id,
                      role: 'system',
                      timestamp: Date.now(),
                      blocks: [{ type: 'text', text: notice.text }],
                    },
                  },
                ]
              : [];
          },
          { source: 'provider', chatIds: [chatId] },
        ),
      );
      return saved;
    } catch (error) {
      onFailed(error);
      return false;
    }
  };
}
