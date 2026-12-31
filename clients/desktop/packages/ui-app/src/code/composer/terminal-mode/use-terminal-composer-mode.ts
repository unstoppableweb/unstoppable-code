'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { isTerminalDraft, terminalDraftCommand } from './terminal-command';

export const TERMINAL_SEND_FAILED_MESSAGE = "Couldn't send to terminal";

export class TerminalComposerBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalComposerBlockedError';
  }
}

export interface UseTerminalComposerModeOptions {
  readonly draftText: string;
  readonly enabled: boolean;
  readonly runInTerminal: (command: string) => Promise<void>;
  readonly onSent: () => void;
}

export interface TerminalComposerMode {
  readonly active: boolean;
  readonly command: string;
  readonly error: string | null;
  readonly send: () => Promise<boolean>;
}

export function useTerminalComposerMode({
  draftText,
  enabled,
  runInTerminal,
  onSent,
}: UseTerminalComposerModeOptions): TerminalComposerMode {
  const active = enabled && isTerminalDraft(draftText);
  const command = active ? terminalDraftCommand(draftText) : '';
  const [failure, setFailure] = useState<{
    readonly message: string;
    readonly draftText: string;
  } | null>(null);
  const sendingRef = useRef(false);
  const runRef = useRef(runInTerminal);
  runRef.current = runInTerminal;
  const sentRef = useRef(onSent);
  sentRef.current = onSent;

  useEffect(() => {
    if (failure !== null && (!active || failure.draftText !== draftText)) {
      setFailure(null);
    }
  }, [active, draftText, failure]);

  const send = useCallback(async (): Promise<boolean> => {
    if (!active || !command || sendingRef.current) return false;
    sendingRef.current = true;
    try {
      await runRef.current(command);
    } catch (error) {
      setFailure({
        message:
          error instanceof TerminalComposerBlockedError
            ? error.message
            : TERMINAL_SEND_FAILED_MESSAGE,
        draftText,
      });
      return false;
    } finally {
      sendingRef.current = false;
    }
    setFailure(null);
    sentRef.current();
    return true;
  }, [active, command, draftText]);

  return {
    active,
    command,
    error:
      active && failure !== null && failure.draftText === draftText
        ? failure.message
        : null,
    send,
  };
}
