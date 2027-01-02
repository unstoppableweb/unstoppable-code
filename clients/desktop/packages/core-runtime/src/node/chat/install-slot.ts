export interface ChatInstallSlot<T> {
  installed: T | undefined;
  installation: object | undefined;
  holders: number;
}

export function emptyChatInstallSlot<T>(): ChatInstallSlot<T> {
  return { installed: undefined, installation: undefined, holders: 0 };
}

export interface ChatInstallOptions<T> {
  readonly conflict: () => Error;
  readonly same?: (installed: T, next: T) => boolean;
}

export function installIntoChatSlot<T>(
  slot: ChatInstallSlot<T>,
  value: T,
  options: ChatInstallOptions<T>,
): () => void {
  const same = options.same ?? Object.is;
  if (slot.installed === undefined || slot.installation === undefined) {
    slot.installed = value;
    slot.installation = {};
    slot.holders = 0;
  } else if (!same(slot.installed, value)) {
    throw options.conflict();
  }
  const installation = slot.installation;
  slot.holders += 1;
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    if (slot.installation !== installation) return;
    slot.holders -= 1;
    if (slot.holders > 0) return;
    clearChatInstallSlot(slot);
  };
}

export function clearChatInstallSlot<T>(slot: ChatInstallSlot<T>): void {
  slot.installed = undefined;
  slot.installation = undefined;
  slot.holders = 0;
}
