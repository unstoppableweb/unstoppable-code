import { mkdir, readFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  endUnstartedSend,
  type UnstartedSendEnd,
} from '../canopy-runtime/unstarted-send';
import { writeFileAtomically } from '../lib/atomic-file';
import { isMissingFileError } from '../lib/fs-utils';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getUnconfirmedAgentSendsFilePath } from '../lib/paths';

const FILE_VERSION = 1;
const RETRY_AFTER_MS = [5_000, 15_000, 60_000, 300_000] as const;
const GIVE_UP_AFTER_MS = 7 * 24 * 60 * 60_000;

const id = z.string().min(1).max(512);
const sendSchema = z.object({
  projectId: id,
  worktreeId: id,
  chatId: id,
  userMessageId: id,
  commandId: id,
  notedAt: z.string().min(1).max(64),
});
const fileSchema = z.object({
  version: z.literal(FILE_VERSION),
  sends: z.array(sendSchema),
});
const versionSchema = z.object({ version: z.number() });

export type UnconfirmedAgentSend = Omit<z.output<typeof sendSchema>, 'notedAt'>;
type NotedSend = z.output<typeof sendSchema>;

const running = new Set<string>();
let lane: Promise<unknown> = Promise.resolve();
let firstPass: Promise<void> | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let retries = 0;

function inOrder<Result>(work: () => Promise<Result>): Promise<Result> {
  const done = lane.then(work, work);
  lane = done.catch(() => undefined);
  return done;
}

async function setAside(path: string, error: unknown): Promise<void> {
  const aside = `${path}.corrupt-${Date.now()}`;
  await rename(path, aside);
  logMainProcessWarn(
    `[agent-send] The list of unconfirmed agent messages could not be read. It was kept as ${aside}`,
    error,
  );
}

async function readNotes(): Promise<NotedSend[]> {
  const path = getUnconfirmedAgentSendsFilePath();
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }
  let stored: unknown;
  try {
    stored = JSON.parse(text);
    const { version } = versionSchema.parse(stored);
    if (version <= FILE_VERSION) return fileSchema.parse(stored).sends;
  } catch (error) {
    await setAside(path, error);
    return [];
  }
  throw new Error(
    'The list of unconfirmed agent messages was written by a newer version.',
  );
}

async function writeNotes(sends: readonly NotedSend[]): Promise<void> {
  const path = getUnconfirmedAgentSendsFilePath();
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomically(
    path,
    `${JSON.stringify({ version: FILE_VERSION, sends }, null, 2)}\n`,
    { mode: 0o600, durable: true },
  );
}

export async function noteAgentSend(send: UnconfirmedAgentSend): Promise<void> {
  const { projectId, worktreeId, chatId, userMessageId, commandId } = send;
  await inOrder(async () => {
    const others = (await readNotes()).filter(
      (each) => each.commandId !== commandId,
    );
    await writeNotes([
      ...others,
      {
        projectId,
        worktreeId,
        chatId,
        userMessageId,
        commandId,
        notedAt: new Date().toISOString(),
      },
    ]);
    running.add(commandId);
  });
}

export async function forgetAgentSend(commandId: string): Promise<void> {
  running.delete(commandId);
  try {
    await inOrder(async () => {
      const notes = await readNotes();
      const left = notes.filter((each) => each.commandId !== commandId);
      if (left.length !== notes.length) await writeNotes(left);
    });
  } catch (error) {
    logMainProcessWarn(
      `[agent-send] The note of message command ${commandId} stays until the next start`,
      error,
    );
  }
}

export function leaveAgentSendForLater(commandId: string): void {
  if (running.delete(commandId)) retryLater();
}

export function settlesAgentSend(end: UnstartedSendEnd | undefined): boolean {
  return end !== undefined && end !== 'unsupported';
}

export async function endAgentSend(
  send: UnconfirmedAgentSend,
): Promise<UnstartedSendEnd | undefined> {
  const { projectId, worktreeId, chatId, userMessageId, commandId } = send;
  try {
    const end = await endUnstartedSend({
      projectId,
      worktreeId,
      chatId,
      userMessageId,
      commandId,
    });
    if (end === 'other_command')
      logMainProcessWarn(
        `[agent-send] Message ${userMessageId} of chat ${chatId} was saved under another command`,
      );
    return end;
  } catch (error) {
    logMainProcessWarn(
      `[agent-send] Could not settle message ${userMessageId} of chat ${chatId}`,
      error,
    );
    return undefined;
  }
}

function isGivenUp({ notedAt, userMessageId, chatId }: NotedSend): boolean {
  const ageMs = Date.now() - Date.parse(notedAt);
  if (retries < RETRY_AFTER_MS.length || ageMs < GIVE_UP_AFTER_MS) return false;
  logMainProcessWarn(
    `[agent-send] Stopped trying to settle message ${userMessageId} of chat ${chatId}, noted at ${notedAt}`,
  );
  return true;
}

async function settlePass(): Promise<void> {
  let left = false;
  try {
    const notes = await inOrder(readNotes);
    for (const note of notes) {
      if (running.has(note.commandId)) continue;
      if (settlesAgentSend(await endAgentSend(note)) || isGivenUp(note))
        await forgetAgentSend(note.commandId);
      else left = true;
    }
  } catch (error) {
    left = true;
    logMainProcessWarn(
      '[agent-send] Could not settle the messages an earlier run left',
      error,
    );
  }
  if (left) retryLater();
  else retries = 0;
}

function retryLater(): void {
  if (retry) return;
  const waitMs =
    RETRY_AFTER_MS[Math.min(retries, RETRY_AFTER_MS.length - 1)] ?? 300_000;
  retries += 1;
  retry = setTimeout(() => {
    retry = undefined;
    void settlePass();
  }, waitMs);
  retry.unref();
}

export function settleLeftAgentSends(): Promise<void> {
  firstPass ??= settlePass();
  return firstPass;
}

export function resetUnconfirmedAgentSendsForTests(): void {
  running.clear();
  clearTimeout(retry);
  retry = undefined;
  retries = 0;
  firstPass = undefined;
}
