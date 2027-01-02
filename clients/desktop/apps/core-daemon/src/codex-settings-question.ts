import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { onOneLine } from '@canopy/core-runtime/node/agent/agent-settings';
import {
  codexSettingsQuestionId,
  unsentPromptErrorId,
} from '@canopy/core-runtime/node/chat/state/services/chat-unaccepted-turn-ends';

export type CheckCodexSettings = (
  folder: string,
) => Promise<readonly string[] | null>;

export interface CodexSettingsChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface CodexSettingsPeople {
  readonly isAppOpen: () => boolean;
  readonly startedByPerson: (
    chat: CodexSettingsChat,
    messageId: string,
  ) => Promise<boolean>;
  readonly tellInChat: (
    chat: CodexSettingsChat,
    notice: { readonly id: string; readonly text: string },
  ) => void;
}

export interface CodexSettingsAsking {
  readonly chat: CodexSettingsChat;
  readonly messageId: string;
}

export interface CodexSettingsWait extends CodexSettingsAsking {
  readonly waitId: string;
}

export interface CodexSettingsQuestion {
  readonly check: CheckCodexSettings;
  readonly look: (
    folder: string,
    asking?: CodexSettingsWait & { readonly wasAsked: boolean },
  ) => Promise<{
    readonly files: readonly string[] | null;
    readonly isAsked: boolean;
  }>;
  readonly waitUntilAgreed: (
    turn: CodexSettingsAsking & {
      readonly folder: string;
      readonly files: readonly string[];
      readonly signal: AbortSignal;
      readonly onWait?: () => void;
    },
  ) => Promise<boolean>;
  readonly notSent: (asking: CodexSettingsAsking) => void;
  readonly waitingMessage: (chat: CodexSettingsChat) => string | undefined;
}

export const CODEX_SETTINGS_WAIT_MS = 10 * 60_000;
export const CODEX_MESSAGE_NOT_SENT =
  "This message wasn't sent to Codex, and it won't be sent by itself. Send it again if you still want it.";
const LOOK_AGAIN_MS = 1_000;
const STILL_WAITS_MS = 60_000;
const MAX_FILES = 20;
const MAX_ENDED = 1_000;

const keyOf = ({ projectId, worktreeId, chatId }: CodexSettingsChat): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

export function codexSettingsQuestionText(files: readonly string[]): string {
  const more = files.length - MAX_FILES;
  return [
    "Your message waits. This project's Codex settings changed, and nobody has agreed to the change yet. We can't tell who changed them.",
    ...files.slice(0, MAX_FILES).map((file) => `- ${onOneLine(file)}`),
    ...(more > 0 ? [`- and ${String(more)} more`] : []),
    'On the computer where the project is, open this chat in the app, look at the files, and allow them above the message box. Your message is sent once after that. To take it back, stop this turn.',
  ].join('\n');
}

interface WaitingMessage extends CodexSettingsWait {
  readonly since: number;
  readonly files: readonly string[];
  readonly told: string;
  readonly timer: NodeJS.Timeout;
}

export function createCodexSettingsQuestion(
  check: CheckCodexSettings,
  readPeople: () => CodexSettingsPeople | undefined = (): undefined =>
    undefined,
  {
    waitMs = CODEX_SETTINGS_WAIT_MS,
    lookAgainMs = LOOK_AGAIN_MS,
    stillWaitsMs = STILL_WAITS_MS,
  } = {},
): CodexSettingsQuestion {
  const waiting = new Map<string, WaitingMessage>();
  const ended = new Map<string, readonly string[] | 'agreed'>();
  const waitingFor = ({
    chat,
    waitId,
  }: CodexSettingsWait): WaitingMessage | undefined => {
    const found = waiting.get(keyOf(chat));
    return found?.waitId === waitId ? found : undefined;
  };
  const refusedFiles = ({
    waitId,
  }: CodexSettingsWait): readonly string[] | undefined => {
    const end = ended.get(waitId);
    return end === 'agreed' ? undefined : end;
  };
  const stopWaiting = (wait: CodexSettingsWait): void => {
    const found = waitingFor(wait);
    if (!found) return;
    clearTimeout(found.timer);
    waiting.delete(keyOf(wait.chat));
  };
  const endWait = (
    wait: CodexSettingsWait,
    end: readonly string[] | 'agreed',
  ): void => {
    stopWaiting(wait);
    ended.set(wait.waitId, end);
    const [oldest] = ended.keys();
    if (ended.size > MAX_ENDED && oldest !== undefined) ended.delete(oldest);
  };
  const notSent: CodexSettingsQuestion['notSent'] = ({ chat, messageId }) => {
    readPeople()?.tellInChat(chat, {
      id: unsentPromptErrorId(messageId),
      text: CODEX_MESSAGE_NOT_SENT,
    });
  };
  const giveUp = (
    wait: CodexSettingsWait,
    files: readonly string[],
  ): readonly string[] => {
    endWait(wait, files);
    notSent(wait);
    return files;
  };
  const ask = async (
    wait: CodexSettingsWait,
    found: readonly string[],
  ): Promise<boolean> => {
    const { chat, messageId, waitId } = wait;
    const people = readPeople();
    const isStarted =
      waitingFor(wait) !== undefined ||
      (found.length > 0 &&
        (await people?.startedByPerson(chat, messageId)) === true);
    if (refusedFiles(wait)) return false;
    const before = waitingFor(wait);
    const since = before?.since ?? Date.now();
    if (
      !isStarted ||
      !people?.isAppOpen() ||
      (before && Date.now() - since >= waitMs)
    )
      return false;
    const files = found.length > 0 ? found : (before?.files ?? found);
    const text = codexSettingsQuestionText(files);
    const earlier = waiting.get(keyOf(chat));
    if (earlier && earlier !== before)
      if (earlier.messageId === messageId) endWait(earlier, earlier.files);
      else giveUp(earlier, earlier.files);
    clearTimeout(before?.timer);
    const timer = setTimeout(() => giveUp(wait, files), stillWaitsMs);
    timer.unref();
    waiting.set(keyOf(chat), {
      chat,
      messageId,
      waitId,
      since,
      files,
      told: text,
      timer,
    });
    if (before?.told !== text)
      people.tellInChat(chat, { id: codexSettingsQuestionId(messageId), text });
    return true;
  };
  return {
    check,
    look: async (folder, asking) => {
      const files = await check(folder);
      if (!asking) return { files, isAsked: false };
      const refused = refusedFiles(asking);
      if (refused) return { files: refused, isAsked: false };
      if (asking.wasAsked && !waitingFor(asking) && !ended.has(asking.waitId))
        return { files: giveUp(asking, files ?? []), isAsked: false };
      if (files === null) {
        endWait(asking, 'agreed');
        return { files, isAsked: false };
      }
      if (await ask(asking, files)) return { files, isAsked: true };
      const before = waitingFor(asking);
      return {
        files: before
          ? giveUp(asking, before.files)
          : (refusedFiles(asking) ?? files),
        isAsked: false,
      };
    },
    waitUntilAgreed: async ({ folder, files, signal, onWait, ...asking }) => {
      const wait = { ...asking, waitId: randomUUID() };
      let changed = files;
      try {
        while (await ask(wait, changed)) {
          onWait?.();
          await delay(lookAgainMs, undefined, { signal });
          const found = await check(folder);
          if (!found) return !refusedFiles(wait);
          changed = found;
        }
        return false;
      } finally {
        stopWaiting(wait);
        ended.delete(wait.waitId);
      }
    },
    notSent,
    waitingMessage: (chat) => waiting.get(keyOf(chat))?.messageId,
  };
}
