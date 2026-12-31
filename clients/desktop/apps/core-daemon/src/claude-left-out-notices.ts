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

export const claudeSkillCommandsLeftOutText = (skill: string): string =>
  `No person sent this message, so the shell commands inside "${skill}" did not run.`;

export interface ClaudeLeftOutNotices {
  readonly parts: (parts: ClaudePartsLeftOut) => void;
  readonly skillCommands: (skill: string) => void;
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
    const id = `${turnRunId}:left-out-${String(shown)}`;
    void save({ workspaceId, worktreeId, chatId }, { id, text })
      .catch(() => false)
      .then((saved) => {
        if (!saved) toldIn.get(chat)?.delete(text);
      });
  };
  return {
    parts: (parts) => tell(claudePartsLeftOutText(parts)),
    skillCommands: (skill) => tell(claudeSkillCommandsLeftOutText(skill)),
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
