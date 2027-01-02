import { AsyncLocalStorage } from 'node:async_hooks';
import { realpath } from 'node:fs/promises';
import { createSettingsSecrets } from '@canopy/core-runtime/node/agent/secrets';
import { chatSecretHiding } from '@canopy/desktop-shared/node/agent-secrets/storage-redaction';
import type {
  McpQuestion,
  McpQuestionAnswer,
} from '@canopy/desktop-shared/types';
import { getChatSecretStore } from '../agent-secrets/chat-secret-store';
import { chatSecretValues } from '../agent-secrets/storage-redaction';
import { readGitHubPatForExecution } from '../lib/github-pat-env';
import { resolveRuntimeEnvironmentSecrets } from '../lib/user-environment-runtime';
import {
  hasStatedDaemonTurn,
  type StatedTurnChat,
} from './stated-daemon-turns';

export const DAEMON_TURN_REQUEST_UNHIDDEN =
  "Saved secrets couldn't be hidden in a request to the person, so it wasn't shown and nothing it asked for was done. Try again.";

export class DaemonTurnRequestUnhiddenError extends Error {
  constructor() {
    super(DAEMON_TURN_REQUEST_UNHIDDEN);
    this.name = 'DaemonTurnRequestUnhiddenError';
  }
}

interface DaemonTurnCall {
  readonly chat: StatedTurnChat;
  readonly cwd?: string;
  unhidden: boolean;
}

const calls = new AsyncLocalStorage<DaemonTurnCall>();

export async function runForDaemonTurn<T>(
  chat: StatedTurnChat,
  run: () => Promise<T>,
  cwd?: string,
): Promise<{ readonly result: T; readonly unhidden: boolean }> {
  const call: DaemonTurnCall = {
    chat,
    ...(cwd !== undefined && { cwd }),
    unhidden: false,
  };
  try {
    const result = await calls.run(call, run);
    return { result, unhidden: call.unhidden };
  } catch (error) {
    throw call.unhidden ? new DaemonTurnRequestUnhiddenError() : error;
  }
}

function sameShape<T>(shown: unknown, asked: T): shown is T {
  if (typeof asked !== 'object' || asked === null)
    return typeof asked === 'string'
      ? typeof shown === 'string'
      : shown === asked;
  if (typeof shown !== 'object' || shown === null) return false;
  const keys = Object.keys(asked);
  return (
    Array.isArray(shown) === Array.isArray(asked) &&
    Object.keys(shown).length === keys.length &&
    Reflect.get(shown, 'kind') === Reflect.get(asked, 'kind') &&
    keys.every(
      (key) =>
        key in shown &&
        sameShape(Reflect.get(shown, key), Reflect.get(asked, key)),
    )
  );
}

function refuse(): never {
  const call = calls.getStore();
  if (call) call.unhidden = true;
  throw new DaemonTurnRequestUnhiddenError();
}

function callIn(chat: StatedTurnChat): DaemonTurnCall | undefined {
  const call = calls.getStore();
  return call?.chat.projectId === chat.projectId &&
    call.chat.worktreeId === chat.worktreeId &&
    call.chat.chatId === chat.chatId
    ? call
    : undefined;
}

export function asksForDaemonTurn(chat: StatedTurnChat): boolean {
  return callIn(chat) !== undefined || hasStatedDaemonTurn(chat);
}

const settingsSecrets = createSettingsSecrets();

function settingsValues(
  workspaceId: string,
): ReturnType<typeof settingsSecrets.values> {
  try {
    settingsSecrets.keep(
      resolveRuntimeEnvironmentSecrets({ runtime: 'agent', workspaceId }),
    );
    const token = readGitHubPatForExecution();
    if (token !== null) settingsSecrets.keep({ GH_TOKEN: token });
    return settingsSecrets.values();
  } catch {
    return refuse();
  }
}

export async function hideForDaemonTurn<T>(
  chat: StatedTurnChat,
  asked: T,
): Promise<T> {
  if (!asksForDaemonTurn(chat)) return asked;
  const cwd = callIn(chat)?.cwd;
  const root = cwd && (await realpath(cwd).catch(() => cwd));
  const store = getChatSecretStore();
  if (!store.isLoaded()) await store.ensureLoaded().catch(() => undefined);
  const { projectId, worktreeId, chatId } = chat;
  const hidden = chatSecretHiding(
    chatSecretValues,
    { projectId, worktreeId, chatId },
    root,
  )(asked, { mayBeCut: true, also: settingsValues(projectId) });
  if (hidden && sameShape(hidden.value, asked)) return hidden.value;
  return refuse();
}

const SHORTEST_CUT_NAME = 110;

export async function storedNameInRequest(name: string): Promise<string> {
  const chat = calls.getStore()?.chat;
  const dots = name.endsWith('...') ? '...' : '';
  if (!chat || (!dots && name.length < SHORTEST_CUT_NAME)) return name;
  const { text } = await hideForDaemonTurn(chat, {
    text: name.slice(0, name.length - dots.length),
    truncated: true,
  });
  return `${text}${dots}`;
}

export async function hideQuestionsForDaemonTurn<Q extends McpQuestion>(
  chat: StatedTurnChat,
  asked: Q[],
): Promise<{
  readonly questions: Q[];
  readonly answered: (answers: McpQuestionAnswer[]) => McpQuestionAnswer[];
}> {
  const questions = await hideForDaemonTurn(chat, asked);
  if (questions === asked) return { questions, answered: (answers) => answers };
  const names = (list: Q[]): string =>
    JSON.stringify(
      list.map(({ secretRequest }) =>
        secretRequest?.secrets.map(({ name }) => name),
      ),
    );
  if (
    names(questions) !== names(asked) ||
    questions.some(
      ({ options }, index) =>
        new Set(options).size < new Set(asked[index]?.options).size,
    )
  )
    return refuse();
  return {
    questions,
    answered: (answers) =>
      answers.map((answer, index) => {
        const shown = questions[index]?.options ?? [];
        const real = asked[index]?.options ?? [];
        return {
          ...answer,
          selectedOptions: answer.selectedOptions.map(
            (option) => real[shown.indexOf(option)] ?? option,
          ),
        };
      }),
  };
}
