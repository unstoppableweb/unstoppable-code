import {
  type ClaudeFolderSettings,
  type ClaudeSettingsGate,
  type ClaudeStartOptions,
  onOneLine,
  type WithheldAgentSettings,
} from './claude-start';
import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';
import { UNREAD } from './read-settings';

const MAX_FILES = 20;

export const CLAUDE_CONTINUES_WITHOUT_SETTINGS =
  'The agent settings of this project changed while you were working, so you now work without them. A tool call may have been refused because of that. Continue with the task from where you stopped. Do not repeat tool calls that finished.';
export const CLAUDE_CANNOT_CONTINUE =
  "The agent settings of this project changed, and Claude couldn't continue without them. Send your message again.";

export type AgentSettingsNotice = Omit<
  Extract<
    CanopyInstructionParams<'core.chat.update'>['action'],
    { type: 'chat.record_withheld_settings' }
  >,
  'type' | 'tabId'
>;

export function agentSettingsNotice(
  { changes, unsearched }: WithheldAgentSettings,
  endedBackgroundWork: boolean,
): AgentSettingsNotice {
  return {
    files: changes.map(({ path, kind, fingerprint }) => ({
      path,
      kind,
      readable: fingerprint !== UNREAD,
    })),
    unsearched,
    endedBackgroundWork,
  };
}

export function withheldSettingsText(
  withheld: WithheldAgentSettings,
  endedBackgroundWork: boolean,
  isListedInChat = true,
): string {
  return agentSettingsNoticeText(
    agentSettingsNotice(withheld, endedBackgroundWork),
    isListedInChat,
  );
}

export function agentSettingsNoticeText(
  { files: changes, unsearched, endedBackgroundWork }: AgentSettingsNotice,
  isListedInChat = true,
): string {
  const files = changes.map(
    ({ path, kind }) => `- ${onOneLine(path)} (${kind})`,
  );
  const more = files.length - MAX_FILES;
  const canAllow = isListedInChat && changes.some(({ readable }) => readable);
  return [
    changes.length === 0
      ? "Claude runs without this project's agent settings here, because we couldn't check whether they changed."
      : "Claude runs without this project's agent settings here, because they changed and nobody has agreed to the change yet. We can't tell who changed them.",
    ...files.slice(0, MAX_FILES),
    ...(more > 0 ? [`- and ${String(more)} more`] : []),
    ...(unsearched && changes.length > 0
      ? ["- Some folders of this project couldn't be checked."]
      : []),
    ...(canAllow
      ? [
          'To allow the change, open this chat in the app on the computer where the project is, look at the files, and allow them above the message box.',
        ]
      : []),
    ...(endedBackgroundWork
      ? ['Background work in this chat was stopped.']
      : []),
  ].join('\n');
}

export interface ClaudeSessionSettings {
  readonly start: () => Promise<void>;
  readonly apply: <T extends ClaudeStartOptions>(
    options: T,
    onChange: () => void,
  ) => T;
  readonly beforePrompt: (claude: {
    readonly ready: () => Promise<unknown>;
    readonly restart: () => void;
    readonly hasBackgroundWork: () => boolean;
  }) => Promise<void>;
  readonly noteChange: (endsBackgroundWork: boolean) => void;
  readonly leavesOutProject: () => boolean;
  readonly onIdleChange?: () => void;
  readonly hasBackgroundWork?: () => boolean;
  readonly close: () => void;
}

export function createClaudeSessionSettings({
  gate,
  folder,
  tell,
  onIdleChange,
  hasBackgroundWork,
}: {
  readonly gate: ClaudeSettingsGate;
  readonly folder: string;
  readonly tell: (notice: AgentSettingsNotice) => void;
  readonly onIdleChange?: () => void;
  readonly hasBackgroundWork?: () => boolean;
}): ClaudeSessionSettings {
  let current: ClaudeFolderSettings | undefined;
  let isClosed = false;
  const noteChange = (endsBackgroundWork: boolean): void => {
    const withheld = current?.withheld();
    if (withheld) tell(agentSettingsNotice(withheld, endsBackgroundWork));
  };
  return {
    start: async () => {
      if (current) return;
      const opened = await gate.open(folder);
      current = opened;
      if (isClosed) opened.close();
      noteChange(false);
    },
    apply: (options, onChange) => {
      if (!current)
        throw new Error('The agent settings of this folder were not checked.');
      return current.apply(options, onChange);
    },
    beforePrompt: async ({ ready, restart, hasBackgroundWork: works }) => {
      if (!current) return;
      if (current.withheld()) {
        if (works()) return;
        const now = await gate.open(folder);
        now.close();
        if (now.withheld()) return;
        current.close();
        current = undefined;
        restart();
        return;
      }
      if (!(await current.isWatched())) return;
      await ready();
      if (await current.check()) return;
      noteChange(false);
      restart();
    },
    noteChange,
    leavesOutProject: () => current?.withheld() !== undefined,
    ...(onIdleChange && { onIdleChange }),
    ...(hasBackgroundWork && { hasBackgroundWork }),
    close: () => {
      isClosed = true;
      current?.close();
    },
  };
}
