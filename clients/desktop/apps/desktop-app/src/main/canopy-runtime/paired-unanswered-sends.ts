import { join } from 'node:path';
import { app } from 'electron';
import { z } from 'zod';
import { writeFileAtomically } from '../lib/atomic-file';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isErrnoException } from '../lib/type-guards';
import { readPatiently, setAside } from './daemon-chat-owed-cancels';

const unansweredSends = z.strictObject({
  version: z.literal(1),
  sends: z.array(z.string().min(1).max(4096)),
});
const MAX_SENDS = 512;

interface PairedMessage {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId: string;
}
const keyOf = (message: PairedMessage): string =>
  JSON.stringify([
    message.projectId,
    message.worktreeId,
    message.chatId,
    message.userMessageId,
  ]);

let fileForTests: string | undefined;
const filePath = (): string =>
  fileForTests ??
  join(app.getPath('userData'), 'canopy-unanswered-paired-sends.json');

let loaded: Promise<Set<string>> | undefined;
const lostHere = new Set<string>();
let writing: Promise<void> = Promise.resolve();

async function read(): Promise<Set<string>> {
  try {
    const raw: unknown = JSON.parse(await readPatiently(filePath()));
    return new Set(unansweredSends.parse(raw).sends);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return new Set();
    logMainProcessWarn('[paired-send] Unanswered sends could not be read', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    try {
      await setAside(filePath());
    } catch {}
    return new Set();
  }
}

const load = (): Promise<Set<string>> => (loaded ??= read());

function save(sends: ReadonlySet<string>): Promise<void> {
  writing = writing.then(async () => {
    try {
      await writeFileAtomically(
        filePath(),
        JSON.stringify({ version: 1, sends: [...sends] }),
        { mode: 0o600, durable: true },
      );
    } catch (error) {
      logMainProcessWarn('[paired-send] An unanswered send was not saved', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  });
  return writing;
}

export async function wasPairedSendUnanswered(
  message: PairedMessage,
): Promise<boolean> {
  return (await load()).has(keyOf(message));
}

export async function notePairedSendLeft(
  message: PairedMessage,
): Promise<void> {
  await note(message, false);
}

export async function notePairedSendLost(
  message: PairedMessage,
): Promise<void> {
  await note(message, true);
}

async function note(message: PairedMessage, lost: boolean): Promise<void> {
  const sends = await load();
  const key = keyOf(message);
  if (lost) lostHere.add(key);
  if (sends.has(key)) return;
  sends.add(key);
  const [oldest] = sends;
  if (sends.size > MAX_SENDS && oldest !== undefined) {
    sends.delete(oldest);
    lostHere.delete(oldest);
  }
  await save(sends);
}

export async function forgetPairedSend(message: PairedMessage): Promise<void> {
  const sends = await load();
  const key = keyOf(message);
  lostHere.delete(key);
  if (sends.delete(key)) await save(sends);
}

export async function forgetRefusedPairedSend(
  message: PairedMessage,
): Promise<void> {
  const sends = await load();
  const key = keyOf(message);
  if (!lostHere.has(key) && sends.delete(key)) await save(sends);
}

export async function restartUnansweredSendsForTests(
  file: string,
): Promise<void> {
  await writing;
  loaded = undefined;
  lostHere.clear();
  fileForTests = file;
}
