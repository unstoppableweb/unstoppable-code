import { sentHere, turnKey } from '../canopy-runtime/main-hosted-prompts';
import { MessageRefusedBeforeSaveError } from './message-refusal';

interface Chat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}
const WAITED_IN_VAIN: unique symbol = Symbol('canopy.instructionSaveLate');
type Message = Chat & {
  readonly userMessageId?: string;
  readonly [WAITED_IN_VAIN]?: true;
};

export const INSTRUCTION_SAVE_WAIT = { ms: 5_000 };
const saving = new Map<string, Promise<unknown>>();

const keyOf = ({ projectId, worktreeId, chatId }: Chat): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

export function noteInstructionSave(chat: Chat, save: Promise<unknown>): void {
  const key = keyOf(chat);
  const all = Promise.allSettled([saving.get(key), save]);
  saving.set(key, all);
  void all.then(() => {
    if (saving.get(key) === all) saving.delete(key);
  });
}

export async function instructionSavesSettled<T extends Message>(
  message: T,
): Promise<T> {
  const saves = saving.get(keyOf(message));
  if (!saves || message[WAITED_IN_VAIN]) return message;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), INSTRUCTION_SAVE_WAIT.ms);
  });
  const isLate = await Promise.race([saves.then(() => false), late]);
  clearTimeout(timer);
  return isLate ? { ...message, [WAITED_IN_VAIN]: true } : message;
}

export function assertInstructionsSaved(message: Message): void {
  const { userMessageId } = message;
  if (
    message[WAITED_IN_VAIN] &&
    !(
      userMessageId !== undefined &&
      sentHere.has(turnKey(message, userMessageId))
    )
  )
    throw new MessageRefusedBeforeSaveError(
      "This chat is still saving an instruction this message needs, so the message wasn't sent. Send it again in a moment.",
    );
}
